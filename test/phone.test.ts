import { createExecutionContext, env } from 'cloudflare:test'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import worker from '../src/index.ts'
import {
  MAX_TEXTS,
  MAX_TEXTS_PER_AGENT,
  MAX_TEXTS_PER_NETWORK,
  MAX_TEXTS_PER_NUMBER,
  MAX_TRIES_PER_CODE,
} from '../src/phone.ts'
import { MAX_CHECKS_PER_HOUR } from '../src/verify.ts'
import type { Agent, Json } from './helpers.ts'
import { ok, refused, register, signUp } from './helpers.ts'

const SECRETS = {
  TWILIO_VERIFY_SERVICE_SID: 'VAtest',
  TWILIO_API_KEY_SID: 'SKtest',
  TWILIO_API_KEY_SECRET: 'hush',
  IDENTITY_HASH_KEY: 'pepper',
}
const NUMBER = '+64211234567'
const DIGITS = NUMBER.slice(3)
const CODE = '314159'

/** Calls the Worker as it is with (some of) the secrets set. */
const call = async (
  agent: Agent,
  path: string,
  body?: Json,
  secrets: Record<string, string> = SECRETS,
) => {
  const res = await worker.fetch(
    new Request(`https://repper.test${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${agent.token}` },
      body: body && JSON.stringify(body),
    }) as Request<unknown, IncomingRequestCfProperties>,
    { ...env, ...secrets },
    createExecutionContext(),
  )
  const text = await res.text()
  const json = text.startsWith('{') ? JSON.parse(text) : text
  return { status: res.status, body: json as Json }
}
const start = (agent: Agent, phone = NUMBER, secrets = SECRETS) =>
  call(agent, '/v1/verification', { method: 'phone', phone }, secrets)
const finish = (agent: Agent, code = CODE) =>
  call(agent, '/v1/verification/finish', { code })
const error = async (answer: Promise<{ status: number; body: Json }>) => {
  const { status, body } = await answer
  return [status, body.error?.code]
}

/** Stands in for Twilio. `lookup` and `texting` are what it answers. */
let sent: { url: URL; form: URLSearchParams; auth: string | null }[] = []
let lookup: Json
let texting: () => Response
const texts = () =>
  sent.filter((s) => s.url.pathname.endsWith('/Verifications'))
const lookups = () => sent.filter((s) => s.url.host === 'lookups.twilio.com')

beforeEach(() => {
  sent = []
  lookup = {
    valid: true,
    country_code: 'NZ',
    line_type_intelligence: { type: 'mobile', error_code: null },
  }
  texting = () =>
    Response.json(
      { sid: `VE${String(texts().length).padStart(32, '0')}`, to: NUMBER },
      { status: 201 },
    )
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const request = new Request(input, init)
    const url = new URL(request.url)
    const form = new URLSearchParams(await request.text())
    sent.push({ url, form, auth: request.headers.get('authorization') })
    if (url.host === 'lookups.twilio.com') {
      // Twilio answers with the one way it writes a number.
      const phone_number = decodeURIComponent(
        url.pathname.split('/').at(-1) ?? '',
      )
      return Response.json({ phone_number, ...lookup })
    }
    if (url.pathname.endsWith('/Verifications')) {
      return texting()
    }
    const right = form.get('Code') === CODE
    return Response.json({ status: right ? 'approved' : 'pending' })
  })
})
afterEach(() => {
  vi.restoreAllMocks()
})

describe('verifying by phone', () => {
  it('is offered only when all of it is configured, and then first', async () => {
    const newbie = await signUp('newbie')
    const methods = async (secrets: Record<string, string>) =>
      (
        await call(newbie, '/v1/verification', undefined, secrets)
      ).body.methods.map((m: Json) => m.method)
    expect((await methods(SECRETS))[0]).toBe('phone')
    for (const missing of Object.keys(SECRETS)) {
      const secrets = { ...SECRETS, [missing]: '' }
      expect(await methods(secrets)).not.toContain('phone')
      expect(await error(start(newbie, NUMBER, secrets))).toEqual([
        400,
        'invalid_input',
      ])
    }
    expect(sent).toEqual([])
    // The guide and the refusal say so too.
    const guide = async (secrets: Record<string, string>) =>
      (await call(newbie, '/agents.md', undefined, secrets)).body
    expect(await guide(SECRETS)).toContain('May I give Repper your mobile')
    expect(await guide(SECRETS)).toContain('only a keyed hash of it')
    expect(await guide({})).not.toContain('mobile number')
    const post = await call(newbie, '/v1/asks', { text: 'Hi' })
    expect(post.body.error.message).toContain('"method": "phone"')
  })

  it('texts a code, and verifies with it', async () => {
    const alice = await signUp('alice')
    const started = await start(alice, '+64 21 123-4567')
    expect(started.status).toBe(200)
    expect(started.body).toEqual({
      method: 'phone',
      expires_at: expect.any(String),
      what_to_do: expect.stringContaining('10 minutes'),
    })
    expect(sent.map((s) => `${s.url}`)).toEqual([
      'https://lookups.twilio.com/v2/PhoneNumbers/%2B64211234567?Fields=line_type_intelligence',
      'https://verify.twilio.com/v2/Services/VAtest/Verifications',
    ])
    expect(Object.fromEntries(sent[1]?.form ?? [])).toEqual({
      To: NUMBER,
      Channel: 'sms',
    })
    expect(sent[1]?.auth).toBe(`Basic ${btoa('SKtest:hush')}`)

    expect(await error(finish(alice, '000000'))).toEqual([422, 'wrong_code'])
    expect((await finish(alice)).body).toEqual({
      verified: 'phone',
      next_step: expect.stringContaining('`introduce`'),
    })
    // Asked about by Twilio's id, not the number.
    expect(Object.fromEntries(sent.at(-1)?.form ?? [])).toEqual({
      VerificationSid: expect.stringMatching(/^VE/),
      Code: CODE,
    })
    const bob = await register('bob')
    expect(await ok(bob, 'GET', '/v1/agents/alice')).toEqual({
      handle: 'alice',
      verified: 'phone',
      location: null,
    })
  })

  it('counts a number once, however it is written', async () => {
    const alice = await signUp('alice')
    await start(alice, '+64 (0)21 123 4567')
    expect(texts()[0]?.form.get('To')).toBe(NUMBER)
    expect((await finish(alice)).body).toEqual({
      verified: 'phone',
      next_step: expect.stringContaining('`introduce`'),
    })
    const bob = await signUp('bob')
    await start(bob, '+640211234567')
    expect(await error(finish(bob))).toEqual([409, 'identity_used'])

    // Any other way of writing it that Twilio still understands.
    const carol = await signUp('carol')
    lookup = { ...lookup, phone_number: '+447700900123' }
    expect(await error(start(carol, '+4477009001234'))).toEqual([
      400,
      'wrong_number',
    ])
    expect(texts()).toHaveLength(2)
  })

  it('never stores, logs or repeats the number', async () => {
    const logged: unknown[] = []
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, method).mockImplementation((...args) => {
        logged.push(...args)
      })
    }
    const alice = await signUp('alice')
    const answers = [await start(alice), await finish(alice)]
    // Failing calls too, whose errors at Twilio quote the number.
    const bob = await signUp('bob')
    texting = () =>
      Response.json({ message: `Invalid: ${NUMBER}` }, { status: 400 })
    answers.push(await start(bob))
    texting = () => {
      throw new Error(`cannot reach ${NUMBER}`)
    }
    answers.push(await start(bob))
    lookup = { valid: false, phone_number: NUMBER }
    // Else this would be one text too many for the number.
    await env.DB.prepare("DELETE FROM daily WHERE key LIKE 'texts to%'").run()
    answers.push(await start(bob))
    expect(answers.map((a) => a.status)).toEqual([200, 200, 502, 502, 422])

    const { results: tables } = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite%'",
    ).all<{ name: string }>()
    const stored = []
    for (const { name } of tables) {
      stored.push((await env.DB.prepare(`SELECT * FROM ${name}`).all()).results)
    }
    const all = JSON.stringify([answers, stored, logged.map(String)])
    expect(all).toContain('phone:')
    expect(all).not.toContain(DIGITS)
    // Nor a plain hash of it, which trying every number would undo.
    const plain = new Uint8Array(
      await crypto.subtle.digest('SHA-256', new TextEncoder().encode(NUMBER)),
    )
    const hex = [...plain].map((b) => b.toString(16).padStart(2, '0')).join('')
    expect(all).not.toContain(hex)
  })

  it('takes one number for one agent, ever', async () => {
    const alice = await signUp('alice')
    await start(alice)
    await finish(alice)
    await ok(alice, 'POST', '/v1/agents/me/delete', { confirm: true })
    const second = await signUp('second')
    // Said only to someone who has the phone.
    expect((await start(second, '+64 (21) 1234567')).status).toBe(200)
    expect(await error(finish(second))).toEqual([409, 'identity_used'])
    expect((await ok(second, 'GET', '/v1/agents/me')).verified).toBeNull()
  })

  it.each([
    ['a landline', { line_type_intelligence: { type: 'landline' } }],
    [
      'an internet number',
      { line_type_intelligence: { type: 'nonFixedVoip' } },
    ],
    ['an unknown line', { line_type_intelligence: null }],
    ['a country that shares a prefix', { country_code: 'CA' }],
    ['no real number', { valid: false }],
  ])('refuses %s before texting it', async (_, answer) => {
    const alice = await signUp('alice')
    lookup = { ...lookup, ...answer }
    expect(await error(start(alice))).toEqual([422, 'not_a_mobile'])
    expect(texts()).toEqual([])
  })

  it('refuses other countries and nonsense before paying for anything', async () => {
    const alice = await signUp('alice')
    for (const phone of ['+33612345678', '0211234567', '+64', 'call me', '']) {
      expect(await error(start(alice, phone)), phone).toEqual([
        400,
        'wrong_number',
      ])
    }
    expect(sent).toEqual([])
    // And uses up none of the texts.
    expect((await start(alice)).status).toBe(200)
  })
})

describe('texts are capped', () => {
  const tooMany = [429, 'too_many_texts']

  it('for each agent', async () => {
    const alice = await signUp('alice')
    for (let i = 0; i < MAX_TEXTS_PER_AGENT; i++) {
      expect((await start(alice, `+6421123456${i}`)).status).toBe(200)
    }
    expect(await error(start(alice, '+64211234569'))).toEqual(tooMany)
    // Looking a number up costs money too.
    expect(lookups()).toHaveLength(MAX_TEXTS_PER_AGENT)
    expect(texts()).toHaveLength(MAX_TEXTS_PER_AGENT)
  })

  it('for each number, however it is written', async () => {
    for (let i = 0; i < MAX_TEXTS_PER_NUMBER; i++) {
      expect((await start(await signUp(`agent_${i}`))).status).toBe(200)
    }
    const late = await signUp('late')
    expect(await error(start(late, '+64 21-123 4567'))).toEqual(tooMany)
    expect(texts()).toHaveLength(MAX_TEXTS_PER_NUMBER)
    expect((await start(late, '+64211234568')).status).toBe(200)
  })

  it('for each network', async () => {
    const agents: Agent[] = []
    for (let i = 0; i <= MAX_TEXTS_PER_NETWORK; i++) {
      agents.push(await signUp(`agent_${i}`))
    }
    // As if from one: signing up so fast from one is capped too.
    await env.DB.prepare("UPDATE agents SET ip_hash = 'one'").run()
    const last = agents.pop() as Agent
    for (const [i, agent] of agents.entries()) {
      expect((await start(agent, `+642112345${10 + i}`)).status).toBe(200)
    }
    expect(await error(start(last, '+64211234599'))).toEqual(tooMany)
    expect(texts()).toHaveLength(MAX_TEXTS_PER_NETWORK)
  })

  it('for all of Repper, which can be set', async () => {
    const used = (n: number) =>
      env.DB.prepare("UPDATE daily SET n = ? WHERE key = 'texts'").bind(n).run()
    const [a, b, c] = [
      await signUp('one'),
      await signUp('two'),
      await signUp('three'),
    ]
    expect((await start(a, '+64211234561')).status).toBe(200)
    await used(MAX_TEXTS - 1)
    expect((await start(b, '+64211234562')).status).toBe(200)
    const usedUp = [429, 'texts_used_up']
    expect(await error(start(c, '+64211234563'))).toEqual(usedUp)
    expect(texts()).toHaveLength(2)
    const set = (PHONE_TEXTS_PER_DAY: string) => ({
      ...SECRETS,
      PHONE_TEXTS_PER_DAY,
    })
    const again = (n: string) => error(start(c, '+64211234563', set(n)))
    expect(await again('0')).toEqual(usedUp)
    // A typo is not "no limit".
    expect(await again('lots')).toEqual(usedUp)
    expect(await again(`${MAX_TEXTS + 1}`)).toEqual([200, undefined])
  })

  it('and so are the tries at a code, texted again or not', async () => {
    const alice = await signUp('alice')
    // Within its time Twilio texts the same code again, under the same id.
    texting = () =>
      Response.json({ sid: `VE${'a'.repeat(32)}` }, { status: 201 })
    await start(alice)
    const guesses = await Promise.all(
      Array.from({ length: MAX_TRIES_PER_CODE + 1 }, (_, i) =>
        error(finish(alice, `00000${i}`)),
      ),
    )
    expect(guesses.map(([, code]) => code).sort()).toEqual([
      'too_many_tries',
      ...Array(MAX_TRIES_PER_CODE).fill('wrong_code'),
    ])
    await start(alice)
    expect(await error(finish(alice))).toEqual([429, 'too_many_tries'])
    // A new code is a new start.
    texting = () =>
      Response.json({ sid: `VE${'b'.repeat(32)}` }, { status: 201 })
    await start(alice)
    expect((await finish(alice)).body).toEqual({
      verified: 'phone',
      next_step: expect.stringContaining('`introduce`'),
    })
  })

  it('and codes an agent may try in an hour, over all its texts', async () => {
    const alice = await signUp('alice')
    await start(alice)
    for (let i = 0; i < MAX_CHECKS_PER_HOUR; i++) {
      const wrong = i < MAX_TRIES_PER_CODE
      expect(await error(finish(alice, `00000${i}`))).toEqual(
        wrong ? [422, 'wrong_code'] : [429, 'too_many_tries'],
      )
    }
    await start(alice)
    expect(await error(finish(alice))).toEqual([429, 'too_many_checks'])
  })

  it('says what to do when a code is missing or has expired', async () => {
    const alice = await signUp('alice')
    expect(await error(finish(alice))).toEqual([409, 'not_started'])
    await start(alice)
    // As it is with texts off again.
    await refused(alice, 'POST', '/v1/verification/finish', { code: CODE }, [
      409,
      'not_started',
    ])
    expect(await error(call(alice, '/v1/verification/finish', {}))).toEqual([
      400,
      'invalid_input',
    ])
    await env.DB.prepare('UPDATE verification_codes SET expires_at = 1').run()
    expect(await error(finish(alice))).toEqual([409, 'not_started'])
    // What it held is dropped within the hour.
    await worker.scheduled({} as ScheduledController, env)
    expect(
      (await env.DB.prepare('SELECT * FROM verification_codes').all()).results,
    ).toEqual([])
  })
})
