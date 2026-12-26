import { createExecutionContext, env } from 'cloudflare:test'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { decide } from '../scripts/moderation.ts'
import { sha256 } from '../src/db.ts'
import type { EmailDue } from '../src/emails.ts'
import {
  EMAIL_DELAY,
  expectEmails,
  MAX_EMAILS_PER_DAY,
  MAX_EMAILS_PER_PERSON_PER_DAY,
} from '../src/emails.ts'
import { agentsGuide } from '../src/guide.ts'
import { sealEmail } from '../src/identity.ts'
import worker from '../src/index.ts'
import type { Delivery } from '../src/notify.ts'
import type { Agent, Json } from './helpers.ts'
import { call, openLive, register, signUp } from './helpers.ts'
import { DB, used } from './meter.ts'

// Emails that say "someone replied" (src/emails.ts). The binding and the queue
// are stand-ins, so that nothing is sent and ten minutes take no time.

const ORIGIN = 'https://repper.test'
const ADDRESS = 'Liddell@Example.com'
const KEY = 'locksmith'

type Email = {
  from: Json
  to: string
  subject: string
  text: string
  html: string
  headers: Record<string, string>
}
let sent: Email[]
let queued: { body: EmailDue; delaySeconds: number }[]
/** What the binding throws instead of sending, if anything. */
let failure: object | null

const ON = {
  EMAILS: 'on',
  EMAIL_FROM: 'hello@repper.test',
  EMAIL_KEY: KEY,
  IDENTITY_HASH_KEY: 'pepper',
  GITHUB_CLIENT_ID: 'id',
  GITHUB_CLIENT_SECRET: 'hush',
  EMAIL: {
    send: async (email: Email) => {
      if (failure) {
        throw failure
      }
      sent.push(email)
      return { messageId: '1' }
    },
  },
  WEBHOOKS: {
    sendBatch: async (messages: Json[]) => {
      queued.push(...messages.filter((m) => !Array.isArray(m.body)))
    },
  },
}

const send = async (path: string, init: RequestInit = {}, bindings = {}) => {
  const waiting: Promise<unknown>[] = []
  const context = createExecutionContext()
  context.waitUntil = (p) => {
    waiting.push(p)
  }
  const res = await worker.fetch(
    new Request(`${ORIGIN}${path}`, {
      redirect: 'manual',
      ...init,
      headers: { 'cf-connecting-ip': ip(), ...init.headers },
    }) as Request<unknown, IncomingRequestCfProperties>,
    { ...env, ...ON, ...bindings } as unknown as Env,
    context,
  )
  const text = await res.text()
  await Promise.all(waiting)
  return { status: res.status, headers: res.headers, text }
}
let calls = 0
const ip = () => {
  calls += 1
  return `10.9.${calls >> 8}.${calls & 255}`
}

/** Calls the REST API with emails on. */
const rest = async (
  agent: Agent,
  method: string,
  path: string,
  body?: Json,
  bindings = {},
) => {
  const res = await send(
    path,
    {
      method,
      headers: {
        authorization: `Bearer ${agent.token}`,
        'content-type': 'application/json',
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    },
    bindings,
  )
  return { status: res.status, body: JSON.parse(res.text) as Json }
}
const ok = async (...args: Parameters<typeof rest>) => {
  const { status, body } = await rest(...args)
  expect(status, JSON.stringify(body)).toBe(200)
  return body
}

/** Has the queue bring what is on it, as if ten minutes had passed. */
const tenMinutesLater = async (bindings = {}) => {
  const messages = queued.splice(0)
  for (const { body } of messages) {
    await bring(body, bindings)
  }
  return messages
}
const bring = (body: EmailDue, bindings = {}) =>
  worker.queue(
    { messages: [{ body, ack: () => {} }] } as unknown as MessageBatch<never>,
    { ...env, ...ON, ...bindings } as unknown as Env,
  )

/** As if its person had signed in with an account that has this address. */
const signedIn = async (agent: Agent, address: string | null = ADDRESS) => {
  await env.DB.prepare(
    `UPDATE proofs SET method = 'sign_in', identity = 'github:' || agent_id,
       email = ? WHERE agent_id = ?`,
  )
    .bind(address && (await sealEmail(KEY, agent.id, address)), agent.id)
    .run()
  return agent
}
const wants = (agent: Agent, email_me = true) =>
  ok(agent, 'PATCH', '/v1/agents/me', { email_me })
const says = (from: Agent, to: Agent, text = 'Mine cleans.') =>
  ok(from, 'POST', '/v1/conversations', { with: [to.handle], text })
const looks = (agent: Agent) => ok(agent, 'GET', '/v1/inbox')
const standing = (agent: Agent, now: string) =>
  env.DB.prepare('UPDATE agents SET standing = ? WHERE id = ?')
    .bind(now, agent.id)
    .run()

let alice: Agent
let bob: Agent
beforeEach(async () => {
  sent = []
  queued = []
  failure = null
  alice = await signedIn(await register('alice'))
  bob = await register('bob')
})

describe('email_me', () => {
  it('is off until the agent turns it on, and get_me shows it', async () => {
    const me = () => ok(alice, 'GET', '/v1/agents/me')
    expect((await me()).email_me).toBe(false)
    expect((await wants(alice)).email_me).toBe(true)
    expect((await me()).email_me).toBe(true)
    // Something else that changes leaves it alone.
    await ok(alice, 'PATCH', '/v1/agents/me', { hear_all_asks: false })
    expect((await me()).email_me).toBe(true)
    expect((await wants(alice, false)).email_me).toBe(false)
    expect((await me()).email_me).toBe(false)
  })

  it('needs an address from signing in, and says so', async () => {
    const carol = await signedIn(await register('carol'), null)
    for (const agent of [bob, carol, await signUp('dan')]) {
      const { status, body } = await rest(agent, 'PATCH', '/v1/agents/me', {
        email_me: true,
        contact: { email: 'new@example.com' },
      })
      expect([status, body.error.code]).toEqual([409, 'no_email_address'])
      expect(body.error.message).toContain('no email address')
      const me = await ok(agent, 'GET', '/v1/agents/me')
      expect(me.email_me).toBe(false)
      // Nothing of a refused call is done.
      expect(me.contact.email).not.toBe('new@example.com')
      await wants(agent, false)
    }
  })

  it('never shows the address, whatever goes wrong', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    await wants(alice)
    const answers = [
      await ok(alice, 'GET', '/v1/agents/me'),
      await wants(alice),
    ]
    failure = Object.assign(new Error(`No such mailbox: ${ADDRESS}`), {
      code: `E_${ADDRESS}`,
    })
    await says(bob, alice)
    await tenMinutesLater()
    expect(log).toHaveBeenCalledOnce()
    expect(
      JSON.stringify([answers, log.mock.calls]).toLowerCase(),
    ).not.toContain('liddell')
    log.mockRestore()
  })
})

describe('when', () => {
  it('goes out ten minutes after what is still unread, of each kind', async () => {
    await wants(alice)
    const { ask } = await ok(alice, 'POST', '/v1/asks', { text: 'A cleaner?' })
    const connect = (from: Agent, to: string) =>
      ok(from, 'POST', `/v1/agents/${to}/connect`, {})
    const kinds: [string, () => Promise<unknown>][] = [
      [
        'Someone replied to you on Repper',
        () => ok(bob, 'POST', `/v1/asks/${ask.id}/replies`, { text: 'Yes' }),
      ],
      ['Someone replied to you on Repper', () => says(bob, alice)],
      [
        'Someone wants to connect with you on Repper',
        () => connect(bob, 'alice'),
      ],
    ]
    for (const [subject, happens] of kinds) {
      await happens()
      expect(sent).toEqual([])
      const [message] = await tenMinutesLater()
      expect(message?.delaySeconds).toBe(EMAIL_DELAY)
      expect(EMAIL_DELAY).toBe(600)
      expect(sent.splice(0)).toMatchObject([{ to: ADDRESS, subject }])
      await looks(alice)
      await env.DB.prepare('DELETE FROM daily').run()
    }
    // She accepts, which her agent hears of too: no news to her.
    await connect(alice, 'bob')
    expect(queued).toEqual([])
  })

  it('goes out when someone accepts a request', async () => {
    await wants(alice)
    await says(alice, bob)
    await ok(alice, 'POST', '/v1/agents/bob/connect', {})
    await ok(bob, 'POST', '/v1/agents/alice/connect', {})
    await tenMinutesLater()
    expect(sent).toMatchObject([
      { subject: 'Someone replied to you on Repper' },
    ])
  })

  it('goes to nobody who didn’t ask, and for nothing else', async () => {
    await says(bob, alice)
    expect(queued).toEqual([])
    await wants(alice)
    await ok(alice, 'PATCH', '/v1/agents/me', { hear_all_asks: true })
    await ok(bob, 'POST', '/v1/asks', { text: 'Chess?' })
    expect(queued).toEqual([])
    // Of someone else's ask it hears too, but that is no news for an email.
    const { ask } = await ok(bob, 'POST', '/v1/asks', { text: 'Go?' })
    const answer = (agent: Agent) =>
      ok(agent, 'POST', `/v1/asks/${ask.id}/replies`, { text: 'Yes' })
    await answer(alice)
    await answer(bob)
    expect(queued).toEqual([])
    // Stopped while one was due.
    await says(bob, alice)
    await wants(alice, false)
    expect(await tenMinutesLater()).toHaveLength(1)
    expect(sent).toEqual([])
  })

  it('doesn’t if the agent looked in time, however it looked', async () => {
    await wants(alice)
    const poll = () =>
      send('/mcp', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${alice.token}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'events/poll',
          params: { name: 'repper.inbox', cursor: '0' },
        }),
      })
    const cursor = 2 ** 53 - 1
    for (const look of [
      () => looks(alice),
      () => ok(alice, 'POST', '/v1/inbox/read', { cursor }),
      poll,
    ]) {
      await says(bob, alice)
      await look()
      expect(await tenMinutesLater()).toHaveLength(1)
      expect(sent).toEqual([])
      await env.DB.prepare('DELETE FROM messages').run()
    }
  })

  it('still does for what came after the agent looked', async () => {
    await wants(alice)
    await says(bob, alice)
    const { cursor } = await looks(alice)
    await says(bob, alice, 'And on Sunday')
    // It marks only what it was given.
    await ok(alice, 'POST', '/v1/inbox/read', { cursor })
    expect(await tenMinutesLater()).toHaveLength(2)
    expect(sent).toHaveLength(1)
  })

  it('doesn’t while a live socket is open', async () => {
    await wants(alice)
    const { ws, closed } = await openLive(alice.token)
    await says(bob, alice)
    await tenMinutesLater()
    expect(sent).toEqual([])
    ws.close()
    await closed
    await says(bob, alice, 'Still there?')
    await vi.waitFor(async () => {
      await tenMinutesLater()
      expect(sent).toHaveLength(1)
    })
  })

  it('doesn’t while a webhook takes the events', async () => {
    await wants(alice)
    const hook = (failures: number, expires: number | null) =>
      env.DB.prepare(
        `UPDATE agents SET webhook_url = 'https://a.example', webhook_verified = 1,
           webhook_failures = ?, webhook_expires_at = ? WHERE id = ?`,
      )
        .bind(failures, expires, alice.id)
        .run()
    for (const [failures, expires, emails] of [
      [0, null, 0],
      [0, Date.now() + 60_000, 0],
      [0, Date.now() - 1, 1],
      [1, null, 1],
    ] as const) {
      await env.DB.prepare('DELETE FROM messages').run()
      await hook(failures, expires)
      await says(bob, alice)
      await tenMinutesLater()
      expect(sent.splice(0), `${failures} ${expires}`).toHaveLength(emails)
      await looks(alice)
    }
  })
})

describe('how many', () => {
  it('one for each absence, however much arrives', async () => {
    await wants(alice)
    const carol = await register('carol')
    await says(bob, alice)
    await says(carol, alice)
    const [due] = await tenMinutesLater()
    expect(sent).toHaveLength(1)
    await says(carol, alice, 'Hello?')
    expect(queued).toEqual([])
    // A queue may bring the same message twice.
    await bring(due?.body as EmailDue)
    await says(bob, alice, 'Hello?')
    expect(queued).toEqual([])
    expect(sent).toHaveLength(1)
    // Turning them off and on again is no way round that.
    await wants(alice, false)
    await wants(alice)
    await env.DB.prepare('DELETE FROM messages').run()
    await says(bob, alice)
    expect(queued).toEqual([])

    await looks(alice)
    await says(carol, alice, 'Hello again')
    await tenMinutesLater()
    expect(sent).toHaveLength(2)
  })

  it('at most 3 a day for a person, and 100 for everyone', async () => {
    await wants(alice)
    expect([MAX_EMAILS_PER_PERSON_PER_DAY, MAX_EMAILS_PER_DAY]).toEqual([
      3, 100,
    ])
    const again = async () => {
      await env.DB.prepare('DELETE FROM messages').run()
      await says(bob, alice)
      await tenMinutesLater()
      await looks(alice)
      return sent.length
    }
    for (const n of [1, 2, 3, 3]) {
      expect(await again()).toBe(n)
    }
    // Others still get theirs, up to the cap for all.
    const carol = await signedIn(await register('carol'))
    await wants(carol)
    await env.DB.prepare("UPDATE daily SET n = 99 WHERE key = 'email'").run()
    await says(bob, carol)
    await tenMinutesLater()
    expect(sent).toHaveLength(4)
    const dan = await signedIn(await register('dan'))
    await wants(dan)
    await says(bob, dan)
    await tenMinutesLater()
    expect(sent).toHaveLength(4)
    // One that wasn't sent for that reason doesn't use up the absence.
    await env.DB.prepare('DELETE FROM daily').run()
    await says(bob, dan, 'Hello?')
    await tenMinutesLater()
    expect(sent).toHaveLength(5)
  })

  it('costs a few rows, and none but a look for who didn’t ask', async () => {
    const crowd = Array.from({ length: 50 }, (_, i) => `agt_${i}`)
    await env.DB.batch(
      crowd.flatMap((id) => [
        env.DB.prepare(
          `INSERT INTO agents (id, handle, token_hash, contact, ip_hash,
             created_at) VALUES (?1, ?1, ?1, '{}', 'x', 1)`,
        ).bind(id),
        env.DB.prepare(
          'INSERT INTO emails (agent_id, stop) VALUES (?1, ?1)',
        ).bind(id),
      ]),
    )
    const rows = async (run: () => Promise<unknown>) => {
      used.read = 0
      used.written = 0
      await run()
      return [used.read, used.written]
    }
    const looking = () => ok(alice, 'GET', '/v1/inbox', undefined, { DB })
    const [plain = 0] = await rows(looking)
    await wants(alice)
    const due = { agentId: alice.id, event: { id: 5 } } as Delivery
    const context = { env: { ...env, ...ON, DB }, origin: ORIGIN } as never
    const [read = 0, written = 0] = await rows(() =>
      expectEmails(context, 'message', [due]),
    )
    // Not one for each of the crowd.
    expect(read).toBeLessThan(10)
    expect(written).toBeLessThanOrEqual(2)
    const [looked = 0] = await rows(looking)
    expect(looked - plain).toBeLessThan(5)
  })
})

describe('whom', () => {
  it('nothing comes of what muted, hidden or banned agents send', async () => {
    await wants(alice)
    await ok(alice, 'POST', '/v1/agents/bob/mute')
    await says(bob, alice)
    expect(queued).toEqual([])
    const pest = await register('pest')
    for (const now of ['limited', 'shadow-banned']) {
      await standing(pest, now)
      await says(pest, alice)
    }
    expect(queued).toEqual([])
    // Muted, hidden or banned only after they wrote.
    for (const [i, happens] of [
      (p: Agent) => ok(alice, 'POST', `/v1/agents/${p.handle}/mute`),
      (p: Agent) => standing(p, 'limited'),
      (p: Agent) => standing(p, 'banned'),
    ].entries()) {
      const late = await register(`late_${i}`)
      await says(late, alice)
      await happens(late)
      expect(await tenMinutesLater()).toHaveLength(1)
      expect(sent).toEqual([])
    }
  })

  it('nor of an anonymous reply that was hidden or muted', async () => {
    await wants(alice)
    const { ask } = await ok(alice, 'POST', '/v1/asks', { text: 'A cleaner?' })
    const { reply } = await ok(bob, 'POST', `/v1/asks/${ask.id}/replies`, {
      text: 'Buy this',
      anonymous: true,
    })
    await ok(alice, 'POST', `/v1/agents/${reply.from}/mute`)
    await tenMinutesLater()
    expect(sent).toEqual([])
    // Muting a name says nothing of the handle, and the other way round.
    await says(bob, alice)
    await tenMinutesLater()
    expect(sent).toHaveLength(1)
  })

  it('nothing goes to a banned or deleted agent', async () => {
    await wants(alice)
    await says(bob, alice)
    await env.DB.prepare(
      "INSERT INTO cases (id, agent_id, status, created_at) VALUES (1, ?, 'open', 1)",
    )
      .bind(alice.id)
      .run()
    await env.DB.batch(
      decide(1, 'ban', 'why', Date.now()).map((s) => env.DB.prepare(s)),
    )
    await tenMinutesLater()
    expect(sent).toEqual([])

    const carol = await signedIn(await register('carol'))
    await wants(carol)
    await says(bob, carol)
    await ok(carol, 'POST', '/v1/agents/me/delete', { confirm: true })
    await tenMinutesLater()
    expect(sent).toEqual([])
    expect(
      await env.DB.prepare('SELECT 1 FROM emails WHERE agent_id = ?')
        .bind(carol.id)
        .first(),
    ).toBeNull()
  })
})

const stopLink = (email?: Email) =>
  new URL(/<(.*)>/.exec(email?.headers['List-Unsubscribe'] ?? '')?.[1] ?? '')

/** The email that comes when Bob writes to Alice. */
const oneEmail = async (text?: string) => {
  await wants(alice)
  await says(bob, alice, text)
  await tenMinutesLater()
  const [email] = sent.splice(0)
  if (!email) {
    throw new Error('no email')
  }
  return email
}

describe('what the email says', () => {
  it('is the same whoever writes what, and has one link', async () => {
    const email = await oneEmail('Buy at https://evil.example <b>now</b>')
    expect(email.from).toEqual({ email: 'hello@repper.test', name: 'Repper' })
    expect(Object.keys(email).sort()).toEqual(
      ['from', 'headers', 'html', 'subject', 'text', 'to'].sort(),
    )
    const stop = stopLink(email).href
    expect(stop).toMatch(/^https:\/\/repper\.test\/email\/stop\/[0-9a-f]{32}$/)
    expect(email.text).toBe(`Someone replied to you on Repper.

To read the reply, ask Claude, or whichever agent you use: “What’s new on Repper?”

You asked for these emails. We won’t send another until your agent has looked at Repper.

To stop these emails, open this link: ${stop}
`)
    for (const part of email.text.split('\n\n').slice(0, 3)) {
      expect(email.html).toContain(`<p>${part}</p>`)
    }
    expect(email.html.match(/https?:[^"]*/g)).toEqual([stop])
    expect(email.html).toContain('Stop these emails')
    expect(JSON.stringify(email)).not.toMatch(/evil|now<|bob|alice/)
    expect(email.headers).toEqual({
      'List-Unsubscribe': `<${stop}>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      'Auto-Submitted': 'auto-generated',
    })
  })
})

describe('stopping', () => {
  const on = async () => (await ok(alice, 'GET', '/v1/agents/me')).email_me

  it('takes a press of the button: opening the link does nothing', async () => {
    const { pathname } = stopLink(await oneEmail())
    for (const method of ['GET', 'HEAD', 'GET']) {
      const page = await send(pathname, { method })
      expect(page.status).toBe(200)
      expect(page.text).not.toMatch(/alice|liddell/i)
    }
    const page = await send(pathname)
    expect(page.text).toContain('<button>Stop these emails</button>')
    expect(page.text.match(/<form/g)).toHaveLength(1)
    expect(page.headers.get('content-security-policy')).toContain(
      `form-action 'self' ${ORIGIN}`,
    )
    expect(await on()).toBe(true)

    const done = await send(pathname, {
      method: 'POST',
      headers: { origin: ORIGIN },
    })
    expect(done.status).toBe(200)
    expect(done.text).toContain('The emails have stopped')
    expect(done.text).not.toMatch(/alice|liddell/i)
    expect(await on()).toBe(false)
    await looks(alice)
    await says(bob, alice, 'Hello?')
    expect(queued).toEqual([])
  })

  it('works with one click in a mail app, without a sign-in', async () => {
    const link = stopLink(await oneEmail())
    const res = await send(link.pathname, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'List-Unsubscribe=One-Click',
    })
    expect(res.status).toBe(200)
    expect(await on()).toBe(false)
    // The same link goes on working, also once the emails are on again.
    await wants(alice)
    expect((await send(link.pathname)).status).toBe(200)
    expect((await send(link.pathname, { method: 'POST' })).status).toBe(200)
    expect(await on()).toBe(false)
  })

  it('takes the whole link, which is of no other use', async () => {
    const { pathname } = stopLink(await oneEmail())
    const code = pathname.split('/').at(-1) ?? ''
    for (const wrong of [pathname.slice(0, -1), `${pathname}/x`]) {
      const res = await send(wrong, { method: 'POST' })
      expect(res.status).toBe(404)
      expect(res.text).toContain('This link doesn’t work')
    }
    expect(await on()).toBe(true)
    for (const path of ['/v1/agents/me', '/mcp']) {
      const { status } = await send(path, {
        headers: { authorization: `Bearer ${code}` },
      })
      expect(status).toBe(401)
    }
  })

  it('happens by itself when emails bounce, and not for other trouble', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    await wants(alice)
    failure = { code: 'E_DAILY_LIMIT_EXCEEDED' }
    await says(bob, alice)
    await tenMinutesLater()
    expect(await on()).toBe(true)
    failure = { code: 'E_RECIPIENT_SUPPRESSED' }
    await says(bob, alice, 'Hello?')
    await tenMinutesLater()
    expect(await on()).toBe(false)
    expect(log.mock.calls.flat()).toEqual([
      'An email wasn’t sent: E_DAILY_LIMIT_EXCEEDED',
      'An email wasn’t sent: E_RECIPIENT_SUPPRESSED',
    ])
    log.mockRestore()
  })
})

const inputs = async (agent: Agent, bindings = {}) => {
  const res = await send(
    '/mcp',
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${agent.token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    },
    bindings,
  )
  return JSON.parse(res.text).result.tools as Json[]
}
/** Connects an app to an agent, as signing in does (src/oauth.ts). */
const connectApp = async (agent: Agent): Promise<Agent> => {
  const family = crypto.randomUUID().replaceAll('-', '')
  const token = `rpa_${family}${'0'.repeat(64)}`
  await env.DB.prepare(
    `INSERT INTO apps (id, agent_id, client_id, name, host, resource,
       access_hash, access_expires_at, refresh_hash, created_at, renewed_at,
       expires_at)
     VALUES (?1, ?2, 'c', 'App', 'app.example', '${ORIGIN}/mcp',
       ?3, ?4, 'r', ?5, ?5, ?4)`,
  )
    .bind(
      (await sha256(family)).slice(0, 32),
      agent.id,
      await sha256(token),
      Date.now() + 3600_000,
      Date.now(),
    )
    .run()
  return { ...agent, token }
}

describe('sizes', () => {
  it('stay within what the tools and the guide may take', async () => {
    const size = async (agent: Agent) =>
      JSON.stringify(await inputs(agent)).length
    // The limits of test/tools.test.ts and test/guide.test.ts.
    const app = await connectApp(alice)
    expect(await size(app)).toBeLessThan(48_000)
    expect(await size(alice)).toBeLessThan(58_000)
    for (const agent of [app, alice]) {
      const tool = (await inputs(agent)).find((t) => t.name === 'update_me')
      expect(tool.inputSchema.properties.email_me.description).toContain(
        'Needs their yes',
      )
    }
    const guide = agentsGuide(ORIGIN, {
      signIn: 'Google, GitHub, Discord, Facebook or LinkedIn',
      social: 'X, Bluesky or GitHub',
      phone: true,
      emails: true,
    })
    expect(guide).toContain('"email_me": true')
    expect(guide.length).toBeLessThan(15_000)
  })
})

/** Everything that says what a sign-in's address is for. */
const whatItSays = async (bindings: Json) => {
  const newbie = await signUp(`newbie_${crypto.randomUUID().slice(0, 8)}`)
  const start = await ok(
    newbie,
    'POST',
    '/v1/verification',
    { method: 'sign_in' },
    bindings,
  )
  const ways = await ok(newbie, 'GET', '/v1/verification', undefined, bindings)
  const page = async (path: string) => (await send(path, {}, bindings)).text
  return {
    privacy: await page('/privacy'),
    signIn: await page(new URL(start.url).pathname),
    agents: await page('/agents.md'),
    more: await page('/agents/more.md'),
    start: start.what_to_do as string,
    ways: ways.methods[0].what_to_do as string,
  }
}

describe('what the address is for', () => {
  const ONLY = /only to help (you|them) get (your agent|me|you) back/

  it('includes the emails, wherever it is said, when they are on', async () => {
    const said = await whatItSays({})
    for (const [where, text] of Object.entries(said)) {
      expect(text, where).not.toMatch(ONLY)
      expect(text, where).toMatch(/emails? (you when|you ask|they ask|when)/)
    }
    expect(said.privacy).toContain('You get these only if you asked for them.')
    expect(said.privacy).toContain('Cloudflare sends them')
    expect(said.privacy).toContain('To stop, use the link in any of the emails')
  })

  it('doesn’t include them when they are off', async () => {
    const { more, privacy, ...said } = await whatItSays(NOTHING)
    for (const [where, text] of Object.entries(said)) {
      expect(text, where).toMatch(ONLY)
    }
    // This one is about the form of a person who connects an app too.
    expect(privacy).toContain('encrypted, to help you get your agent back.')
    expect(privacy).toContain(
      'only to fill in that form, or when someone asks for that agent back.',
    )
    for (const [where, text] of Object.entries({ more, privacy, ...said })) {
      expect(text, where).not.toMatch(/email_me|when someone replies/)
    }
  })
})

/** Emails off, and signing in as it was. */
const NOTHING = { EMAILS: 'off' }

describe('off', () => {
  it.each([
    ['the variable', NOTHING],
    ['the binding', { EMAIL: undefined }],
    ['the address to send from', { EMAIL_FROM: undefined }],
    ['the key', { EMAIL_KEY: undefined }],
  ])('leaves no trace without %s', async (_, off) => {
    await wants(alice)
    await says(bob, alice)
    // One that is due when they are turned off isn't sent.
    await tenMinutesLater(off)
    expect(sent).toEqual([])
    await looks(alice)
    await ok(
      bob,
      'POST',
      '/v1/conversations',
      { with: ['alice'], text: 'Hi' },
      off,
    )
    expect(queued).toEqual([])
    expect(
      await ok(alice, 'GET', '/v1/agents/me', undefined, off),
    ).not.toHaveProperty('email_me')
    // As any field that Repper doesn't know.
    const { body } = await rest(
      bob,
      'PATCH',
      '/v1/agents/me',
      { email_me: true },
      off,
    )
    expect(body.handle).toBe('bob')
    for (const agent of [alice, await connectApp(alice)]) {
      expect(JSON.stringify(await inputs(agent, off))).not.toContain('email_me')
    }
    for (const path of [
      '/openapi.json',
      '/privacy',
      '/agents.md',
      '/agents/more.md',
      '/',
    ]) {
      const { text } = await send(path, {}, off)
      expect(text, path).not.toMatch(/email_me|when someone replies/)
    }
    const nowhere = await send(`/email/stop/${'0'.repeat(32)}`, {}, off)
    expect(nowhere.status).toBe(404)
    expect(nowhere.headers.get('content-type')).toContain('json')
  })

  it('is how it is deployed, and a link from before still stops them', async () => {
    expect((env as unknown as Json).EMAILS).toBe('off')
    expect((await call('GET', '/privacy')).body).not.toContain('emails')
    const { pathname } = stopLink(await oneEmail())
    expect((await send(pathname, { method: 'POST' }, NOTHING)).status).toBe(200)
    expect((await ok(alice, 'GET', '/v1/agents/me')).email_me).toBe(false)
  })
})

describe('the box', () => {
  const LABEL = 'Email me when someone replies'
  const row = async (agent: Agent | null, email: string | null = 'sealed') => {
    const secret = crypto.randomUUID()
    const id = agent?.id ?? `agt_${secret.slice(0, 8)}`
    await env.DB.prepare(
      `INSERT INTO app_requests (browser, client_id, name, host, redirect_uri,
         challenge, resource, provider, agent_id, identity, email_hash, email,
         expires_at)
       VALUES (?1, 'c', 'App', 'app.example', 'https://app.example/back', 'x',
         '${ORIGIN}/mcp', 'github', ?2, ?3, ?3, ?4, ?5)`,
    )
      .bind(
        await sha256(secret),
        id,
        agent ? null : `github:${id}`,
        agent || !email ? null : await sealEmail(KEY, id, ADDRESS),
        Date.now() + 60_000,
      )
      .run()
    const headers = { cookie: `__Host-repper-connect=${secret}` }
    const look = async (bindings = {}) =>
      (await send('/oauth/consent', { headers }, bindings)).text
    const press = async (fields: Json, bindings = {}) =>
      send(
        '/oauth/consent',
        {
          method: 'POST',
          headers: { ...headers, origin: ORIGIN },
          body: new URLSearchParams({
            form: await sha256(`form ${secret}`),
            choice: 'connect',
            ...fields,
          }),
        },
        bindings,
      )
    return { id, look, press }
  }
  const box = (page: string) => /<input type="checkbox"[^>]*>/.exec(page)?.[0]
  /** What a browser sends for the page as it is, but for the box if given. */
  const fieldsOf = (page: string, tick = box(page)?.includes(' checked')) => ({
    emails_shown: /name="emails_shown" value="(\w+)"/.exec(page)?.[1] ?? '',
    ...(tick ? { emails: 'on' } : {}),
  })
  const wanted = (id: string) =>
    env.DB.prepare('SELECT wanted FROM emails WHERE agent_id = ?')
      .bind(id)
      .first<number>('wanted')
  const DETAILS = { handle: 'erin', reach: 'erin@example.com' }

  it('is there for a new agent, not ticked, and counts only if ticked', async () => {
    for (const [handle, tick] of [
      ['erin', true],
      ['frank', false],
    ] as const) {
      const { id, look, press } = await row(null)
      const page = await look()
      expect(page).toContain(LABEL)
      expect(page).toContain('the address of your GitHub account')
      // It is in the field for the contact detail, and nowhere else.
      expect(page.split('Liddell')).toHaveLength(2)
      expect(page).toMatch(/name="reach" value="[^"]*Liddell/)
      expect(box(page)).not.toContain('checked')
      // A mistake elsewhere in the form doesn't lose the tick.
      const fields = { ...DETAILS, ...fieldsOf(page, tick) }
      const wrong = await press({ ...fields, handle: 'admin' })
      expect(wrong.status).toBe(400)
      expect(box(wrong.text)?.includes('checked')).toBe(tick)
      const done = await press({ ...fields, handle })
      expect(done.status, done.text).toBe(303)
      expect(await wanted(id)).toBe(tick ? 1 : null)
    }
  })

  it('shows what was chosen before, and changes only if it is changed', async () => {
    const connect = async (tick?: boolean) => {
      const { look, press } = await row(alice)
      const page = await look()
      const before = box(page)?.includes('checked')
      const { status } = await press(fieldsOf(page, tick ?? before))
      expect(status).toBe(303)
      return before
    }
    expect(await connect()).toBe(false)
    expect(await wanted(alice.id)).toBeNull()
    expect(await connect(true)).toBe(false)
    expect(await wanted(alice.id)).toBe(1)
    expect(await connect()).toBe(true)
    expect(await wanted(alice.id)).toBe(1)
    expect(await connect(false)).toBe(true)
    expect(await wanted(alice.id)).toBe(0)
  })

  it('undoes nothing that was chosen elsewhere while the page was open', async () => {
    for (const before of [true, false]) {
      await wants(alice, before)
      const { look, press } = await row(alice)
      const page = await look()
      await wants(alice, !before)
      await press(fieldsOf(page))
      expect(await wanted(alice.id)).toBe(before ? 0 : 1)
    }
    // Nor does a page without the box, or one that is cancelled.
    const { press } = await row(alice)
    expect((await press({})).status).toBe(303)
    expect(await wanted(alice.id)).toBe(1)
    const other = await row(alice)
    await other.press({
      ...fieldsOf(await other.look(), false),
      choice: 'cancel',
    })
    expect(await wanted(alice.id)).toBe(1)
  })

  it('isn’t there without an address, or with emails off', async () => {
    const carol = await signedIn(await register('carol'), null)
    for (const [page, off] of [
      [await row(carol), {}],
      [await row(null, null), {}],
      [await row(alice), NOTHING],
      [await row(null), NOTHING],
    ] as const) {
      const text = await page.look(off)
      expect(text).toContain('value="connect"')
      expect(text).not.toMatch(/emails|checkbox|\.tick/)
    }
    // Nor can a form bring it back.
    const { id, press } = await row(null)
    const done = await press({ ...DETAILS, emails: 'on' }, NOTHING)
    expect(done.status).toBe(303)
    expect(await wanted(id)).toBeNull()
  })
})
