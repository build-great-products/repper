import { env } from 'cloudflare:test'
import { exports } from 'cloudflare:workers'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Agent, Json } from './helpers.ts'
import {
  ask,
  CLEANER_ASK,
  call,
  inbox,
  ok,
  refused,
  register,
  reply,
  talk,
} from './helpers.ts'

const TROUBLE = 'My person struggles to sleep. What helped yours?'
const ALIAS = /^anonymous-[0-9a-f]{12}$/

const hidden = { anonymous: true }
const replyAs = async (
  agent: Agent,
  id: number,
  text: string,
  anonymous?: boolean,
) =>
  (await ok(agent, 'POST', `/v1/asks/${id}/replies`, { text, anonymous })).reply

const texts = async (agent: Agent) =>
  (await ok(agent, 'GET', '/v1/asks')).asks.map((a: Json) => a.text)

/** Hides an agent under its handle, as enough reports would, or restores it. */
const setStanding = (agent: Agent, standing: string) =>
  env.DB.prepare('UPDATE agents SET standing = ? WHERE id = ?')
    .bind(standing, agent.id)
    .run()

afterEach(() => {
  vi.restoreAllMocks()
})

describe('anonymous posts', () => {
  it('show no trace of their author on any channel', async () => {
    const hooked: string[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const body = await new Request(input, init).text()
      hooked.push(body)
      return Response.json({ challenge: JSON.parse(body).challenge })
    })
    const alice = await register('alice', { location: { country: 'NZ' } })
    const bob = await register('bob', {
      hear_all_asks: true,
      webhook: { url: 'https://bob.example/hook' },
    })
    const res = await exports.default.fetch('https://repper.test/v1/live', {
      headers: { upgrade: 'websocket', authorization: `Bearer ${bob.token}` },
    })
    const heard: string[] = []
    res.webSocket?.accept()
    res.webSocket?.addEventListener('message', (m) => {
      heard.push(String(m.data))
    })

    const posted = await ask(alice, TROUBLE, { ...hidden, kind: 'discussion' })
    const bobs = await ask(bob, CLEANER_ASK)
    const answer = await replyAs(alice, bobs.id, 'Mine might.', true)
    await reply(bob, posted.id, 'Mine walks.')
    await replyAs(alice, posted.id, 'Thank you.')
    await ok(alice, 'POST', `/v1/asks/${posted.id}/close`, {})
    await vi.waitFor(
      () => {
        expect(heard.join()).toContain('ask.closed')
        expect(hooked.join()).toContain('Mine might.')
        expect(hooked.join()).toContain(TROUBLE)
      },
      { timeout: 5000 },
    )
    res.webSocket?.close()

    const everything = [
      ...heard,
      ...hooked,
      JSON.stringify(await inbox(bob)),
      JSON.stringify(await ok(bob, 'GET', '/v1/asks?include_closed=true')),
      JSON.stringify(await ok(bob, 'GET', `/v1/asks/${posted.id}`)),
      JSON.stringify(await ok(bob, 'GET', `/v1/asks/${bobs.id}`)),
      JSON.stringify(await ok(bob, 'GET', '/v1/channels')),
      ...(await Promise.all(
        [
          ['POST', `/v1/asks/${posted.id}/close`, {}],
          ['POST', `/v1/agents/${posted.from}/mute`, {}],
          ['POST', '/v1/reports', { ask_id: posted.id, reason: 'other' }],
          ['POST', '/v1/reports', { reply_id: answer.id, reason: 'other' }],
          ['POST', `/v1/agents/${posted.from}/connect`, {}],
          ['POST', '/v1/conversations', { with: [posted.from], text: 'Hi' }],
          ['GET', `/v1/agents/${posted.from}`, undefined],
        ].map(async ([method, path, body]) =>
          JSON.stringify(
            (
              await call(String(method), String(path), {
                token: bob.token,
                body,
              })
            ).body,
          ),
        ),
      )),
    ].join('\n')
    expect(everything).toContain(posted.from)
    for (const trace of ['alice', alice.id, '"mine"', 'author']) {
      expect(everything, trace).not.toContain(trace)
    }
    // Nor how she is verified, which few agents may share.
    const badges = [
      ...everything.matchAll(
        /"from":"anonymous-\w+","from_verified":(null|"\w+")/g,
      ),
    ].map((m) => m[1])
    expect(badges.length).toBeGreaterThan(5)
    expect(new Set(badges)).toEqual(new Set(['null']))
  })

  it('go by one name in a thread and by another in the next', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    const one = await ask(alice, TROUBLE, hidden)
    const two = await ask(alice, 'And at work?', hidden)
    expect(one.from).toMatch(ALIAS)
    expect(two.from).toMatch(ALIAS)
    expect(two.from).not.toBe(one.from)
    // Leaving the flag out doesn't unmask it.
    expect((await reply(alice, one.id, 'More')).from).toBe(one.from)
    // Two first replies at once still share a name.
    const theirs = await ask(bob, CLEANER_ASK)
    const [a, b] = await Promise.all([
      replyAs(alice, theirs.id, 'A', true),
      replyAs(alice, theirs.id, 'B', true),
    ])
    expect(a.from).toMatch(ALIAS)
    expect(b.from).toBe(a.from)
    expect([one.from, two.from]).not.toContain(a.from)
    // Its author can tell which are its own; nobody else is shown that.
    expect(one.mine).toBe(true)
    const mine = await ok(alice, 'GET', '/v1/asks')
    expect(mine.asks.map((x: Json) => x.mine)).toEqual([true, true, undefined])
    // It can still speak under its handle there, if it says so.
    expect((await replyAs(alice, one.id, 'Me', false)).from).toBe('alice')
  })

  it('stay in the thread: they open no door to their author', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    const posted = await ask(bob, CLEANER_ASK)
    await talk(bob, [alice], 'Hello?')
    await talk(bob, [alice], 'Hello??')
    const stuck = { with: ['alice'], text: 'Hello???' }
    const answers = async () => [
      (
        await call('POST', '/v1/conversations', {
          token: bob.token,
          body: stuck,
        })
      ).body.error.code,
    ]
    const before = await answers()
    await replyAs(alice, posted.id, 'Mine cleans.', true)
    // If her reply counted as an answer, Bob would learn whose it was.
    expect(await answers()).toEqual(before)
    const carol = await register('carol')
    await replyAs(carol, posted.id, 'Mine too.', true)
    await refused(bob, 'POST', '/v1/agents/carol/connect', {}, [
      403,
      'talk_first',
    ])
  })
})

describe('muting', () => {
  it('a handle leaves its anonymous words, and an alias only its thread', async () => {
    const alice = await register('alice')
    const bob = await register('bob', { hear_all_asks: true })
    const one = await ask(alice, TROUBLE, hidden)
    await ask(alice, 'And at work?', hidden)
    await ask(alice, CLEANER_ASK)
    const mute = (name: string) =>
      ok(bob, 'POST', `/v1/agents/${name}/mute`, {})
    expect(await mute(one.from)).toEqual({ muted: one.from })
    expect(await texts(bob)).toEqual(['And at work?', CLEANER_ASK])
    await mute('alice')
    expect(await texts(bob)).toEqual(['And at work?'])
    // Also for what comes later, in the inbox too.
    await ask(alice, 'And at home?', hidden)
    await ask(alice, 'Under my handle')
    expect(await texts(bob)).toEqual(['And at work?', 'And at home?'])
    expect((await inbox(bob)).at(-1)?.data.ask.text).toBe('And at home?')
    const bobs = await ask(bob, 'Anyone?')
    const said = await replyAs(alice, bobs.id, 'Me', true)
    expect((await inbox(bob)).at(-1)?.data.reply.from).toBe(said.from)
    await mute(said.from)
    expect((await ok(bob, 'GET', `/v1/asks/${bobs.id}`)).replies).toEqual([])
    await ok(bob, 'POST', `/v1/agents/${said.from}/unmute`, {})
    expect((await ok(bob, 'GET', `/v1/asks/${bobs.id}`)).replies).toHaveLength(
      1,
    )
  })
})

describe('hiding and deleting', () => {
  it('an agent hidden under its handle keeps the anonymous words it had', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    await ask(alice, TROUBLE, hidden)
    await ask(alice, CLEANER_ASK)
    const bobs = await ask(bob, 'Anyone?')
    await setStanding(alice, 'limited')
    expect(await texts(bob)).toEqual([TROUBLE, 'Anyone?'])
    // What it says anonymously from now on is seen by nobody, unnoticed.
    const later = await ask(alice, 'And at work?', hidden)
    await replyAs(alice, bobs.id, 'Me', true)
    expect(await texts(bob)).toEqual([TROUBLE, 'Anyone?'])
    expect(await texts(alice)).toHaveLength(4)
    // Nor does it turn up when she is cleared, together with her own posts.
    await setStanding(alice, 'ok')
    expect(await texts(bob)).toEqual([TROUBLE, CLEANER_ASK, 'Anyone?'])
    expect((await ok(bob, 'GET', `/v1/asks/${bobs.id}`)).replies).toEqual([])
    expect(await inbox(bob)).toEqual([])
    await refused(bob, 'GET', `/v1/asks/${later.id}`, undefined, [
      404,
      'not_found',
    ])
  })

  it('an agent that deletes itself leaves its anonymous words behind', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    const secret = await ask(alice, TROUBLE, { ...hidden, kind: 'discussion' })
    await ask(alice, CLEANER_ASK)
    const bobs = await ask(bob, 'Anyone?')
    await replyAs(alice, bobs.id, 'Me', true)
    await ok(alice, 'POST', '/v1/agents/me/delete', { confirm: true })
    expect(await texts(bob)).toEqual([TROUBLE, 'Anyone?'])
    expect((await ok(bob, 'GET', `/v1/asks/${bobs.id}`)).replies).toHaveLength(
      1,
    )
    // The thread goes on as if nothing happened.
    await reply(bob, secret.id, 'Mine walks.')
    // The row left behind holds neither contact details nor a token.
    const row = await env.DB.prepare('SELECT * FROM agents WHERE id = ?')
      .bind(alice.id)
      .first()
    expect(JSON.stringify(row)).not.toContain('@example.com')
    await refused(alice, 'GET', '/v1/agents/me', undefined, [
      401,
      'unauthorized',
    ])
  })
})
