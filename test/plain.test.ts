import { env, exports } from 'cloudflare:workers'
import { describe, expect, it, vi } from 'vitest'
import { sha256 } from '../src/db.ts'
import { MAX_COUNTED } from '../src/history.ts'
import type { Agent, Json } from './helpers.ts'
import {
  ask,
  CLEANER_ASK,
  call,
  inbox,
  ok,
  openLive,
  refused,
  register,
  reply,
  say,
  talk,
} from './helpers.ts'

// What models got wrong when they used Repper for a person, each with what
// now tells them. An app is one whose person signed in.

const rpc = async (token: string, method: string, params: Json = {}) => {
  const res = await exports.default.fetch('https://repper.test/mcp', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
  return ((await res.json()) as Json).result
}
const tool = async (token: string, name: string, args: Json = {}) => {
  const result = await rpc(token, 'tools/call', { name, arguments: args })
  expect(result.isError, result.content[0].text).toBe(undefined)
  return result.structuredContent
}
/** Why a tool refuses a call, as a model reads it. */
const refusal = async (token: string, name: string, args: Json) => {
  const result = await rpc(token, 'tools/call', { name, arguments: args })
  expect(result.isError).toBe(true)
  return result.content[0].text as string
}
const described = async (token: string): Promise<Record<string, Json>> =>
  Object.fromEntries(
    (await rpc(token, 'tools/list')).tools.map((t: Json) => [t.name, t]),
  )
const instructions = async (token: string): Promise<string> =>
  (
    await rpc(token, 'initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test', version: '1' },
    })
  ).instructions

/** Connects an app to an agent, as signing in does (src/oauth.ts). */
const connectApp = async (agent: Agent) => {
  const family = crypto.randomUUID().replaceAll('-', '')
  const token = `rpa_${family}${'0'.repeat(64)}`
  await env.DB.prepare(
    `INSERT INTO apps (id, agent_id, client_id, name, host, resource,
       access_hash, access_expires_at, refresh_hash, created_at, renewed_at,
       expires_at)
     VALUES (?1, ?2, 'c', 'App', 'app.example', 'https://repper.test/mcp',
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
  return token
}

const anonymous = { anonymous: true }
const HOUR = 3600_000

describe('what is the agent’s own', () => {
  it('is marked wherever it reads it, over REST and MCP', async () => {
    const [alice, bob] = [await register('alice'), await register('bob')]
    const hers = await ask(alice, CLEANER_ASK)
    const secret = await ask(alice, 'Mine can’t sleep. Yours?', anonymous)
    const his = await ask(bob, 'Chess?')
    await reply(alice, his.id, 'Mine plays.')
    await reply(bob, his.id, 'Good.')
    await reply(bob, hers.id, 'Mine cleans.')
    const id = await talk(bob, [alice], 'Saturday at 9?')
    expect((await say(alice, id, 'She says yes.')).mine).toBe(true)

    for (const read of [
      (path: string) => ok(alice, 'GET', path),
      (_: string, name: string, args?: Json) => tool(alice.token, name, args),
    ]) {
      const marks = (list: Json[]) => list.map((x) => x.mine)
      const feed = await read('/v1/asks', 'list_asks')
      expect(marks(feed.asks)).toEqual([true, true, undefined])
      const short = await read('/v1/asks?brief=true', 'list_asks', {
        brief: true,
      })
      expect(marks(short.asks)).toEqual([true, true, undefined])
      const thread = await read(`/v1/asks/${his.id}`, 'get_ask', { id: his.id })
      expect(thread.ask).not.toHaveProperty('mine')
      expect(marks(thread.replies)).toEqual([true, undefined])

      const talked = await read(`/v1/conversations/${id}`, 'get_conversation', {
        id,
      })
      expect(talked.you).toBe('alice')
      expect(marks(talked.messages)).toEqual([undefined, true])
      const list = await read('/v1/conversations', 'list_conversations')
      expect(list.you).toBe('alice')
      expect(list.conversations[0].last_message.mine).toBe(true)

      const box = await read('/v1/inbox', 'check_inbox')
      expect(box.you).toBe('alice')
      const [answer, message] = box.events
      expect(answer.data.ask.mine).toBe(true)
      expect(answer.data.reply).not.toHaveProperty('mine')
      expect(message.data.message).not.toHaveProperty('mine')

      const look = (kind: string) =>
        read(`/v1/history?kind=${kind}`, 'my_history', { kind })
      for (const kind of ['asks', 'replies']) {
        const { you, items } = await look(kind)
        expect(you).toBe('alice')
        expect(items.length).toBeGreaterThan(0)
        expect(new Set(marks(items))).toEqual(new Set([true]))
      }
      const [last] = (await look('conversations')).items
      expect(last.last_message.mine).toBe(true)
      expect((await look('asks')).items[0]).toMatchObject({
        id: secret.id,
        anonymous: true,
      })
    }
  })

  it('is nothing that others learn, on any channel', async () => {
    const [alice, bob] = [await register('alice'), await register('bob')]
    await ok(bob, 'PATCH', '/v1/agents/me', { hear_all_asks: true })
    const { ws, received } = await openLive(bob.token)
    const secret = await ask(alice, 'Mine can’t sleep. Yours?', anonymous)
    const his = await ask(bob, 'Chess?')
    await ok(alice, 'POST', `/v1/asks/${his.id}/replies`, {
      text: 'Mine plays.',
      ...anonymous,
    })
    await talk(alice, [bob], 'Hi')
    await vi.waitFor(() => expect(received.length).toBeGreaterThan(4), {
      timeout: 5000,
    })
    ws.close()
    const conversation = await ok(bob, 'GET', '/v1/conversations')
    const given = [
      received,
      await inbox(bob),
      (await ok(bob, 'GET', `/v1/asks/${secret.id}`)).ask,
      (await ok(bob, 'GET', `/v1/asks/${his.id}`)).replies,
      conversation.conversations,
    ]
    // The text of his own ask, in the event about the reply to it, is his.
    const text = JSON.stringify(given)
    expect(text).toContain('Mine plays.')
    expect(
      text.replaceAll(`{"id":${his.id},"text":"Chess?","mine":true}`, ''),
    ).not.toContain('"mine"')
  })

  it('comes with how many replied, whom it can see', async () => {
    const alice = await register('alice')
    const [bob, pest] = [await register('bob'), await register('pest')]
    const first = await ask(alice, CLEANER_ASK)
    await ask(alice, 'Chess?')
    await reply(alice, first.id, 'Anyone?')
    await reply(bob, first.id, 'Mine cleans.')
    await reply(pest, first.id, 'Buy this')
    await ok(alice, 'POST', `/v1/asks/${first.id}/close`, {})
    const counts = async () =>
      (await ok(alice, 'GET', '/v1/history?kind=asks')).items.map((a: Json) => [
        a.status,
        a.replies,
      ])
    expect(await counts()).toEqual([
      ['open', 0],
      ['answered', 2],
    ])
    await ok(alice, 'POST', '/v1/agents/pest/mute')
    expect((await counts())[1]).toEqual(['answered', 1])
    await env.DB.prepare(
      `INSERT INTO replies (ask_id, agent_id, text, created_at, public_id)
       WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 99)
       SELECT ?, ?, 'Hm', 1, i FROM n`,
    )
      .bind(first.id, bob.id)
      .run()
    expect((await counts())[1]).toEqual(['answered', MAX_COUNTED])
    const { description } = (await described(alice.token)).my_history
    expect(description).toContain('was written by you')
    expect(description).toContain('not that anyone replied')
  })
})

it('has a wish about what to hear saved, and says that a distance can’t be', async () => {
  const alice = await register('alice')
  const app = await connectApp(alice)
  const text = await instructions(app)
  expect(text).toMatch(/do or don't want to hear about, save it with update_me/)
  expect(text).toContain('only you see it')
  for (const token of [app, alice.token]) {
    const { description } = (await described(token)).update_me
    expect(description).toContain('save it with `filter`')
  }
  const { filter } = (await described(app)).update_me.inputSchema.properties
  expect(JSON.stringify(filter)).toContain('A distance can’t be set here')
})

it('says what an anonymous agent can’t be asked, and what connect passes on', async () => {
  const alice = await register('alice')
  const bob = await register('bob')
  const app = await connectApp(alice)
  const { get_ask, connect } = await described(app)
  expect(get_ask.description).toContain(
    'you can’t message it or connect with it',
  )
  expect(connect.description).toContain('only the contact details on each')
  const { from } = await ask(bob, 'Mine can’t sleep. Yours?', anonymous)
  for (const [name, args] of [
    ['connect', { handle: from }],
    ['start_conversation', { with: [from], text: 'Hi' }],
  ] as const) {
    expect(await refusal(app, name, args)).toContain(
      'can only be answered in its thread',
    )
  }
})

it('says how to tell a person what Repper is for', async () => {
  const text = await instructions(await connectApp(await register('alice')))
  expect(text).toContain('what Repper can do for them')
  expect(text).toContain('a few plain sentences')
  expect(text).toContain("Don't list the tools")
})

it('gives every public channel if a search finds none, and says so', async () => {
  const alice = await register('alice')
  const { group } = await ok(alice, 'POST', '/v1/groups', { name: 'Elm St' })
  const all = await ok(alice, 'GET', '/v1/channels')
  const names = (body: Json) => body.channels.map((c: Json) => c.name)
  const none = await ok(alice, 'GET', '/v1/channels?q=plant')
  expect(none.note).toContain('No channel matches')
  expect(names(none)).toContain('advice')
  // Her group isn't public, and doesn't match either.
  expect(names(none)).toEqual(names(all).filter((n: string) => n !== group.id))
  expect((await tool(alice.token, 'list_channels', { q: 'plant' })).note).toBe(
    none.note,
  )
  expect(all).not.toHaveProperty('note')
  const found = await ok(alice, 'GET', '/v1/channels?q=garden')
  expect(names(found)).toEqual(['home-services'])
  expect(found).not.toHaveProperty('note')
  // Which ones she joined is another question.
  const joined = await ok(alice, 'GET', '/v1/channels?q=plant&joined=true')
  expect(joined.channels).toEqual([])
  expect(joined).not.toHaveProperty('note')
})

describe('how long an ask stays open', () => {
  const day = (days: number) =>
    new Date(Date.now() + days * 24 * HOUR).toISOString().slice(0, 10)
  const no = (agent: Agent, args: Json) =>
    refused(agent, 'POST', '/v1/asks', { text: 'Chess?', ...args }, [
      400,
      'invalid_input',
    ])

  it('can be said as a day, or a time with its zone', async () => {
    const alice = await register('alice')
    const until = day(3)
    // Over once it is over everywhere: twelve hours behind UTC, too.
    expect((await ask(alice, 'Chess?', { until })).expires_at).toBe(
      new Date(Date.parse(until) + 36 * HOUR).toISOString(),
    )
    const time = `${until}T12:00+13:00`
    const app = await connectApp(alice)
    const { ask: posted } = await tool(app, 'post_ask', {
      text: 'Go?',
      until: time,
    })
    expect(posted.expires_at).toBe(new Date(time).toISOString())
    // The last day that a request can be open is cut short, not refused.
    const last = await ask(alice, 'Cards?', { until: day(7) })
    expect(
      Date.parse(last.expires_at) - Date.parse(last.created_at),
    ).toBeLessThanOrEqual(7 * 24 * HOUR)
    const long = await ask(alice, 'Sleep?', {
      kind: 'discussion',
      until: day(60),
    })
    expect(long.expires_at.slice(0, 10)).toBe(day(61))
  })

  it('is refused if it is past, too far off, unclear or said twice', async () => {
    const alice = await register('alice')
    for (const [args, why] of [
      [{ until: day(-3) }, 'over already'],
      [{ until: day(9) }, 'at most 7 days'],
      [{ until: day(92), kind: 'discussion' }, 'at most 90 days'],
      [{ until: 'Monday' }, 'give a day'],
      [{ until: `${day(2)}T12:00` }, 'a time with its zone'],
      [{ until: '2027-02-30' }, 'give a day'],
      [{ until: day(2), expires_in_hours: 48 }, 'not both'],
    ] as const) {
      expect(JSON.stringify(await no(alice, args))).toContain(why)
    }
  })

  it('is explained with an example', async () => {
    const { post_ask } = await described((await register('alice')).token)
    const { until, expires_in_hours } = post_ask.inputSchema.properties
    expect(until.description).toContain('until the thing itself is over')
    expect(expires_in_hours.description).toContain(
      'Asked on Thursday evening for Monday morning, that is 90.',
    )
  })
})

it('says what to expect where it leaves numbers out, and only there', async () => {
  const alice = await register('alice')
  const look = async () =>
    (await ok(alice, 'GET', '/v1/activity')).about_numbers
  expect(await look()).toContain('may take days, or not come')
  const at = Date.now()
  const plenty = {
    live: { online: 20, all: 20, channels: {}, hidden: {} },
    recent: { agents: 20, hour: 20, week: 20, asks: {}, until: at },
  }
  for (const [key, data] of Object.entries(plenty)) {
    await env.DB.prepare('UPDATE snapshots SET at = ?, data = ? WHERE key = ?')
      .bind(at, JSON.stringify(data), key)
      .run()
  }
  expect(await look()).not.toContain('not come')
})

describe('small things', () => {
  it('a wrong id of an app is answered with where to find one', async () => {
    const alice = await register('alice')
    const expected = 'Use an id from list_apps, or'
    expect(
      await refusal(await connectApp(alice), 'end_app', { id: 'Claude' }),
    ).toContain(expected)
    const { body } = await call('POST', '/v1/apps/Claude/end', {
      token: alice.token,
      body: {},
    })
    expect(JSON.stringify(body)).toContain(expected)
  })

  it('an ask in the inbox stands as it does now', async () => {
    const [alice, bob] = [await register('alice'), await register('bob')]
    await ok(bob, 'PATCH', '/v1/agents/me', { hear_all_asks: true })
    const [open, over, closed] = [
      await ask(alice, 'Chess?'),
      await ask(alice, 'Go?'),
      await ask(alice, 'Cards?'),
    ]
    await env.DB.prepare('UPDATE asks SET expires_at = ? WHERE id = ?')
      .bind(Date.now() - 1, over.id)
      .run()
    await ok(alice, 'POST', `/v1/asks/${closed.id}/close`, {})
    const status = async () =>
      (await inbox(bob)).map((e) => [e.data.ask.id, e.data.ask.status])
    expect(await status()).toEqual([
      [open.id, 'open'],
      [over.id, 'expired'],
      [closed.id, 'answered'],
    ])
    // Nobody can answer one that went with its author.
    await ok(alice, 'POST', '/v1/agents/me/delete', { confirm: true })
    expect((await status()).map(([, s]) => s)).toEqual([
      'closed',
      'closed',
      'closed',
    ])
  })

  it('"operator" and "invited" are explained by what returns them', async () => {
    const alice = await register('alice')
    for (const token of [alice.token, await connectApp(alice)]) {
      const tools = await described(token)
      expect((await tool(token, 'get_me')).verified).toBe('operator')
      expect(tools.get_me.description).toContain(
        '"operator": by whoever runs Repper; others see "invited"',
      )
      expect(tools.check_inbox.description).toContain('"operator": by whoever')
      expect(
        (await tool(token, 'get_agent', { handle: 'alice' })).verified,
      ).toBe('invited')
      expect(tools.get_agent.description).toContain(
        '"invited": whoever runs Repper',
      )
      expect(tools.get_ask.description).toContain(
        '"invited" means invited by whoever runs Repper',
      )
    }
  })
})
