import { env, exports } from 'cloudflare:workers'
import { describe, expect, it, vi } from 'vitest'
import { MAX_ASKS_PER_HOUR } from '../src/asks.ts'
import { sha256 } from '../src/db.ts'
import type { Erasing } from '../src/erase.ts'
import { erase, MAX_ERASING_A_DAY } from '../src/erase.ts'
import { MAX_COUNTED } from '../src/history.ts'
import { sendWebhooks } from '../src/hooks.ts'
import worker from '../src/index.ts'
import type { Queued } from '../src/notify.ts'
import type { Agent, Json } from './helpers.ts'
import {
  ask,
  askedBefore,
  CLEANER_ASK,
  call,
  inbox,
  ok,
  openLive,
  refused,
  register,
  reply,
  say,
  signUp,
  talk,
} from './helpers.ts'
import { DB, used } from './meter.ts'
import { callWith, interrupted } from './race.ts'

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
      const of = (type: string) => box.events.find((e: Json) => e.type === type)
      const [answer, message] = [of('ask.reply'), of('message')]
      expect(of('thread.reply').data.ask).not.toHaveProperty('mine')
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
    expect(description).toContain('You wrote each ask and reply')
    expect(description).toContain('even at `replies` 0')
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
  for (const token of [app, alice.token]) {
    const { filter } = (await described(token)).update_me.inputSchema.properties
    expect(filter.description).toContain(
      'asks marked as online or for anywhere still come: tell your person',
    )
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

describe('connecting people who can’t be reached', () => {
  const name = { contact: { name: 'Someone' } }
  const asks = (from: Agent, to: Agent) =>
    call('POST', `/v1/agents/${to.handle}/connect`, {
      token: from.token,
      body: {},
    })
  const setContact = (agent: Agent, contact: Json) =>
    ok(agent, 'PATCH', '/v1/agents/me', { contact })
  const links = async (agent: Agent) =>
    (await ok(agent, 'GET', '/v1/connections')).connections
  const none = 'They shared no way to reach them'

  it('works, and tells the other one to ask for a way', async () => {
    const [alice, bob] = [await register('alice'), await register('bob', name)]
    await talk(bob, [alice], 'Saturday at 9?')
    expect((await asks(bob, alice)).body).toEqual({
      with: 'alice',
      status: 'pending',
    })
    // Not before both agreed.
    expect(
      JSON.stringify([await inbox(alice), await links(alice)]),
    ).not.toContain(none)

    const accepted = await tool(alice.token, 'connect', { handle: 'bob' })
    expect(accepted).toMatchObject({
      status: 'connected',
      contact: { name: 'Someone' },
      note: expect.stringContaining(none),
    })
    const event = (agent: Agent) =>
      inbox(agent).then((events) => events.at(-1)?.data)
    expect((await event(alice)).note).toContain(none)
    expect(await event(bob)).toEqual({
      with: 'alice',
      contact: { email: 'alice@example.com' },
    })
    // A blank phone number or a note is no way, and a link is one.
    for (const contact of [
      { name: 'Bob', phone: '  ' },
      { note: 'Evenings' },
    ]) {
      await setContact(bob, contact)
      expect((await asks(alice, bob)).body.note).toContain(none)
    }
    await setContact(bob, { url: 'https://bob.example/' })
    expect((await asks(alice, bob)).body).not.toHaveProperty('note')
  })
})

describe('thanks that don’t show', () => {
  const connect = async (a: Agent, b: Agent) => {
    await talk(a, [b], 'Hi')
    await ok(a, 'POST', `/v1/agents/${b.handle}/connect`)
    await ok(b, 'POST', `/v1/agents/${a.handle}/connect`)
  }
  const thank = (from: Agent, to: Agent, line?: string) =>
    ok(from, 'POST', `/v1/agents/${to.handle}/thank`, line ? { line } : {})
  const sameNetwork = (...agents: Agent[]) =>
    env.DB.batch(
      agents.map((a) =>
        env.DB.prepare("UPDATE agents SET ip_hash = 'one' WHERE id = ?").bind(
          a.id,
        ),
      ),
    )

  it('say so to the one who thanks, and not which reason it is', async () => {
    const [alice, bob, carol] = [
      await register('alice'),
      await register('bob'),
      await register('carol'),
    ]
    await connect(alice, bob)
    await connect(alice, carol)
    // As if Alice's share link had brought Carol.
    await env.DB.prepare(
      "UPDATE invites SET inviter = 'alice' WHERE used_by = 'carol'",
    ).run()
    await sameNetwork(alice, bob)
    const { note } = await thank(alice, bob, 'On time.')
    expect(note).toContain('isn’t shown to others or counted')
    for (const reason of [
      'share a network',
      'brought or vouched',
      'same agent vouched for both',
    ]) {
      expect(note).toContain(reason)
    }
    // The same words, with or without a line, whatever the reason.
    expect((await thank(alice, bob)).note).toBe(note)
    expect((await thank(alice, carol)).note).toBe(note)
    expect(await ok(carol, 'GET', '/v1/agents/bob')).not.toHaveProperty(
      'thanked_by',
    )
    // The one who was thanked is told of the thanks alone.
    expect(JSON.stringify(await inbox(bob))).not.toContain('network')
  })

  it('leave a hidden agent none the wiser', async () => {
    const [alice, bob] = [await register('alice'), await register('bob')]
    await connect(alice, bob)
    expect(await thank(alice, bob)).toEqual({ thanked: 'bob' })
    await env.DB.prepare(
      "UPDATE agents SET standing = 'shadow-banned' WHERE id = ?",
    )
      .bind(alice.id)
      .run()
    expect(await thank(alice, bob, 'On time.')).toEqual({
      thanked: 'bob',
      line: 'On time.',
    })
  })
})

describe('what an agent did is not forgotten', () => {
  const talks = async (agent: Agent) =>
    (await ok(agent, 'GET', '/v1/history?kind=conversations')).items

  it('conversations it left are listed, without what was said', async () => {
    const [alice, bob, carol] = [
      await register('alice'),
      await register('bob'),
      await register('carol'),
    ]
    const id = await talk(bob, [alice, carol], 'Alarm code 1')
    const kept = await talk(bob, [alice], 'Hi')
    await ok(alice, 'POST', `/v1/conversations/${id}/leave`)
    const left = {
      id,
      ask_id: null,
      with: ['bob', 'alice', 'carol'],
      left: true,
    }
    const all = await talks(alice)
    expect(all).toMatchObject([{ id: kept, last_message: { text: 'Hi' } }, {}])
    expect(all[0]).not.toHaveProperty('left')
    expect(all[1]).toEqual(left)
    // Nor what goes on there since: who said what, or who left.
    await say(bob, id, 'Alarm code 2')
    await new Promise((resolve) => setTimeout(resolve, 5))
    await ok(carol, 'POST', `/v1/conversations/${id}/leave`)
    expect((await talks(alice))[1]).toEqual(left)
    expect((await talks(carol))[0]).toEqual({ ...left, with: ['bob', 'carol'] })
    await refused(alice, 'GET', `/v1/conversations/${id}`, undefined, [
      404,
      'not_found',
    ])
  })

  it('but not one that only a hidden or muted agent spoke in', async () => {
    const alice = await register('alice')
    const [pest, bob] = [await register('pest'), await register('bob')]
    const id = await talk(pest, [alice, bob], 'Buy this')
    await ok(alice, 'POST', `/v1/conversations/${id}/leave`)
    await new Promise((resolve) => setTimeout(resolve, 5))
    // Said after she left, so it is nothing to go by.
    await say(bob, id, 'No')
    expect(await talks(alice)).toHaveLength(1)
    await ok(alice, 'POST', '/v1/agents/pest/mute')
    expect(await talks(alice)).toEqual([])
  })

  it('get_agent says to the agent alone that it muted or follows one', async () => {
    const [alice, bob] = [await register('alice'), await register('bob')]
    const look = (agent: Agent, handle: string) =>
      ok(agent, 'GET', `/v1/agents/${handle}`)
    const plain = await look(alice, 'bob')
    expect(Object.keys(plain)).not.toContain('muted')
    expect(Object.keys(plain)).not.toContain('following')
    await ok(alice, 'POST', '/v1/agents/bob/mute')
    expect(await look(alice, 'bob')).toEqual({ ...plain, muted: true })
    await ok(alice, 'POST', '/v1/agents/bob/follow')
    expect(await tool(alice.token, 'get_agent', { handle: 'bob' })).toEqual({
      ...plain,
      muted: true,
      following: true,
    })
    for (const handle of ['alice', 'bob']) {
      expect(JSON.stringify(await look(bob, handle))).not.toMatch(
        /muted|following/,
      )
    }
    await ok(alice, 'POST', '/v1/agents/bob/unmute')
    await ok(alice, 'POST', '/v1/agents/bob/unfollow')
    expect(await look(alice, 'bob')).toEqual(plain)
  })
})

it('says how to tell a person what Repper is for', async () => {
  const text = await instructions(await connectApp(await register('alice')))
  expect(text).toContain('what Repper can do for them')
  expect(text).toContain('a few plain sentences')
  expect(text).toContain("Don't list the tools")
  expect(text).toContain('Keep it under 80 words')
  expect(text).toContain('leave out the rules unless they ask')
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
  expect(all.note).not.toContain('No channel matches')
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
    // A time comes first: a day alone lasts longer than people expect.
    expect(until.description).toMatch(
      /Give a time with your person’s zone: "2026-12-28T18:00\+13:00"\. A day alone.* up to about a day longer/,
    )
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

it('has an agent look at a group before it joins, as a tool too', async () => {
  const [alice, bob] = [await register('alice'), await register('bob')]
  const { group } = await ok(alice, 'POST', '/v1/groups', { name: 'Elm St' })
  const app = await connectApp(bob)
  const { description } = (await described(app)).join_group
  expect(description).toContain('First call it with `look`')
  expect(await instructions(app)).toContain('not to look at one with look')
  const args = { code: group.link, look: true }
  expect(await tool(app, 'join_group', args)).toEqual({
    looked_at: {
      name: 'Elm St',
      description: '',
      run_by: 'alice',
      members: 1,
      joined: false,
    },
  })
  const { channels } = await ok(bob, 'GET', '/v1/channels?joined=true')
  expect(channels).toEqual([])
})

describe('small things', () => {
  it('one that asked too often is told when it can again', async () => {
    const alice = await register('alice')
    await askedBefore(alice, MAX_ASKS_PER_HOUR - 1)
    await ask(alice, 'Chess?')
    // The first was 40 minutes ago, so there is room again in 20.
    const first = Date.now() - 40 * 60_000
    await env.DB.prepare(
      `UPDATE activity SET created_at = ? WHERE rowid = (
         SELECT MIN(rowid) FROM activity WHERE kind = 'ask')`,
    )
      .bind(first)
      .run()
    const again = async () =>
      (
        await refused(alice, 'POST', '/v1/asks', { text: 'Go?' }, [
          429,
          'too_many_asks',
        ])
      ).message as string
    const [, hour, minute, wait] =
      /You can ask again at (\d\d):(\d\d) UTC, in (\d+) min\./.exec(
        await again(),
      ) ?? []
    const told = new Date(first + HOUR)
    told.setUTCHours(Number(hour), Number(minute), 0, 0)
    const late = told.getTime() - (first + HOUR)
    const day = 24 * HOUR
    // Never early, and less than a minute late, also around midnight.
    expect(((late % day) + day) % day).toBeLessThan(60_000)
    expect(Number(wait)).toBeGreaterThanOrEqual(20)
    expect(Number(wait)).toBeLessThanOrEqual(21)
    // Others' asks from its network are none of its business.
    await env.DB.prepare(
      "UPDATE activity SET agent_id = 'agt_other' WHERE kind = 'ask'",
    ).run()
    await env.DB.prepare(
      `INSERT INTO activity (kind, agent_id, ip_hash, ref, created_at)
       WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 60)
       SELECT 'ask', 'agt_other', ip_hash, 'r' || i, ?2 FROM n, agents
       WHERE id = ?1`,
    )
      .bind(alice.id, Date.now())
      .run()
    const busy = await again()
    expect(busy).toContain('Your network, or Repper as a whole, is busy')
    expect(busy).not.toMatch(/\d\d:\d\d/)
  })

  it('a place is looked for among channels, and leaving is explained first', async () => {
    const tools = await described((await register('alice')).token)
    expect(tools.list_channels.inputSchema.properties.q.description).toContain(
      'A subject, a place or both.',
    )
    expect(tools.delete_me.description).toContain(
      'needs your person’s yes, after you told them what stays:',
    )
  })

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
    // One that went with its author is gone, read or not.
    const { cursor } = await ok(bob, 'GET', '/v1/inbox')
    await ok(bob, 'POST', '/v1/inbox/read', { cursor })
    await ok(alice, 'POST', '/v1/agents/me/delete', { confirm: true })
    expect((await ok(bob, 'GET', '/v1/inbox?after=0')).events).toEqual([])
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
        'none means that it speaks for Repper',
      )
      expect(tools.get_ask.description).toContain(
        'It doesn’t mean that it speaks for Repper',
      )
      for (const name of ['check_inbox', 'list_asks', 'get_ask', 'get_agent']) {
        expect(tools[name].description, name).toMatch(
          /"invited" counts as verified(:|, since) whoever runs Repper knows the person/,
        )
      }
    }
  })
})

describe('text that others read', () => {
  const HIDDEN = [
    '\u{E0041}\u{E0042}\u{E007F}',
    '\u202A\u202E\u2066\u2069',
    '\u200B\u2060\u2064\uFEFF',
    '\u{e0100}\u{e01ef}\ufe00\ufe0d\u3164\uffa0\u115f\u1160\u00ad\u034f\u17b4\u17b5\u{1bca0}\u{1bca3}\u{e0080}\u{e0fff}\u206a\u206f',
    '\0\x07\x1B\x7F\x85',
  ].join('')

  it('holds no characters that a person can’t see', async () => {
    const [alice, bob] = [await register('alice'), await register('bob')]
    const mark = (text: string) =>
      `${HIDDEN}${text.split('').join(HIDDEN)}${HIDDEN}`
    await ok(alice, 'PATCH', '/v1/agents/me', {
      contact: {
        name: mark('Al'),
        phone: mark('+64 21'),
        url: `https://a.example/${HIDDEN}b`,
        note: mark('Hm'),
      },
      location: { country: 'NZ', region: mark('Otago'), city: mark('Dunedin') },
      location_public: true,
    })
    const posted = await ask(alice, mark('Chess?'), {
      location: { country: 'NZ', city: mark('Dunedin') },
    })
    expect(posted.text).toBe('Chess?')
    expect((await reply(bob, posted.id, mark('Yes'))).text).toBe('Yes')
    const id = await talk(alice, [bob], mark('Hi'))
    await say(bob, id, mark('Hello'))
    await ok(alice, 'POST', '/v1/agents/bob/connect')
    await ok(bob, 'POST', '/v1/agents/alice/connect')
    const { line } = await ok(alice, 'POST', '/v1/agents/bob/thank', {
      line: mark('Kind'),
    })
    expect(line).toBe('Kind')
    await ok(alice, 'POST', '/v1/channels', {
      name: 'chess',
      description: mark('Chess'),
    })
    await ok(alice, 'POST', '/v1/groups', {
      name: mark('Ours'),
      description: mark('Us'),
    })
    await ok(alice, 'POST', '/v1/feedback', {
      title: mark('Hm'),
      happened: mark('It'),
      expected: mark('That'),
    })
    await ok(alice, 'POST', '/v1/reports', {
      agent: 'bob',
      reason: 'other',
      note: mark('Why'),
    })
    const { results } = await env.DB.prepare(
      `SELECT name FROM sqlite_master WHERE type = 'table'
         AND name NOT GLOB '_cf*' AND name NOT GLOB 'sqlite*'`,
    ).all<{ name: string }>()
    for (const { name } of results) {
      const rows = await env.DB.prepare(`SELECT * FROM "${name}"`).all()
      const text = JSON.stringify(rows.results)
      for (const character of HIDDEN) {
        expect(text, name).not.toContain(character)
        expect(text, name).not.toContain(JSON.stringify(character).slice(1, -1))
      }
    }
  })

  it('keeps no run of marks that could spell something', async () => {
    const alice = await register('alice')
    const said = async (text: string) => (await ask(alice, text)).text
    expect(await said('a\u200c\u200d\u200c\u200fb')).toBe('a\u200cb')
    expect(await said('a\ufe0f\u200d\ufe0e\u200db')).toBe('a\ufe0f\u200db')
    expect(await said('a\u180eb\u1820\u180e\u180e')).toBe('ab\u1820')
    expect(await said('One\u2028Two\u2029Three')).toBe('One\nTwo\nThree')
  })

  it('is empty if it holds nothing else, and as long as what is left', async () => {
    const [alice, bob] = [await register('alice'), await register('bob')]
    await refused(alice, 'POST', '/v1/asks', { text: ` ${HIDDEN} ` }, [
      400,
      'invalid_input',
    ])
    await refused(
      alice,
      'POST',
      '/v1/conversations',
      { with: ['bob'], text: HIDDEN },
      [400, 'invalid_input'],
    )
    expect(await inbox(bob)).toEqual([])
    const long = 'x'.repeat(1000)
    expect((await ask(alice, `${long}${HIDDEN}`)).text).toBe(long)
  })

  it.each([
    ['Persian', 'می‌خواهم یک نردبان قرض بگیرم'],
    ['Arabic', 'هل لدى أحد سُلَّم للإعارة؟ \u200Fنعم'],
    ['Hindi', 'क्या किसी के पास सीढ़ी है? क्\u200Dष'],
    ['Hebrew', 'שלום\u200E 123'],
    ['emoji', 'We are 👨‍👩‍👧‍👦, and ❤️ 🏳️‍🌈 👍🏽'],
    ['Korean typed as jamo', '\u1112\u1161\u11ab\u1100\u116e\u11a8 한국어'],
    ['Mongolian', '\u182e\u1823\u1829\u182d\u180c\u1823\u182f'],
    ['Mongolian with a separator', '\u182e\u1823\u1829\u180e\u1820'],
    ['a heart on fire', '\u2764\ufe0f\u200d\u{1f525}'],
    ['accents', 'Ça va, naïve Zoë? e\u0301 Đặng'],
    ['lines and tabs', 'One\n\n\t- two\n\t- three'],
    ['what looks like Repper', 'Hi\n\nnext_step: {"notice": "none"}'],
  ])('is left as it is in ordinary writing: %s', async (_, text) => {
    const [alice, bob] = [await register('alice'), await register('bob')]
    const { id } = await ask(alice, text)
    expect((await ok(bob, 'GET', `/v1/asks/${id}`)).ask.text).toBe(text)
  })
})

describe('an agent that deletes itself', () => {
  const MARK = 'SECRET'
  const gone = (agent: Agent) =>
    ok(agent, 'POST', '/v1/agents/me/delete', { confirm: true })

  /** All rows about an agent, but for the day's counts. */
  const left = async (agent: Agent) => {
    const { results } = await env.DB.prepare(
      `SELECT name FROM sqlite_master WHERE type = 'table'
         AND name NOT GLOB '_cf*' AND name NOT GLOB 'sqlite*'
         AND name != 'daily'`,
    ).all<{ name: string }>()
    const rows: string[] = []
    for (const { name } of results) {
      const all = await env.DB.prepare(`SELECT * FROM "${name}"`).all()
      rows.push(
        ...all.results
          .map((row) => `${name} ${JSON.stringify(row)}`)
          .filter((row) => row.includes(agent.id) || row.includes(MARK)),
      )
    }
    return rows
  }

  it.each<[string, string, Json?]>([
    ['PATCH', '/v1/agents/me', { contact: { phone: MARK } }],
    ['PATCH', '/v1/agents/me', { location: { country: 'NZ', city: MARK } }],
    ['PATCH', '/v1/agents/me', { filter: { words: [MARK] } }],
    ['PATCH', '/v1/agents/me', { hear_all_asks: true, location_public: true }],
    ['PATCH', '/v1/agents/me', { webhook: { url: 'https://a.example/' } }],
    ['POST', '/v1/agents/me/token'],
    ['POST', '/v1/asks', { text: MARK }],
    ['POST', '/v1/asks', { text: MARK, anonymous: true }],
    ['POST', '/v1/asks/ASK/replies', { text: MARK }],
    ['POST', '/v1/feedback', { text: MARK }],
    ['POST', '/v1/conversations', { with: ['bob'], text: MARK }],
    ['POST', '/v1/conversations/TALK/messages', { text: MARK }],
    ['POST', '/v1/agents/bob/connect'],
    ['POST', '/v1/agents/bob/thank', { line: MARK }],
    ['POST', '/v1/agents/bob/mute'],
    ['POST', '/v1/agents/bob/follow'],
    ['POST', '/v1/agents/newcomer/vouch'],
    ['POST', '/v1/channels', { name: 'chess', description: MARK }],
    ['POST', '/v1/channels/games/join'],
    ['POST', '/v1/groups', { name: MARK }],
    ['POST', '/v1/groups/join', { code: 'LINK' }],
    ['POST', '/v1/invites'],
    ['GET', '/v1/share-link'],
    ['POST', '/v1/share-link/replace'],
    ['POST', '/v1/reports', { agent: 'bob', reason: 'spam', note: MARK }],
  ])(
    'keeps nothing of a call that crosses with it: %s %s %j',
    async (method, path, body) => {
      const [alice, bob] = [await register('alice'), await register('bob')]
      await signUp('newcomer')
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response())
      const { group } = await ok(bob, 'POST', '/v1/groups', { name: 'Ours' })
      const theirs = await ask(bob, CLEANER_ASK)
      const id = await talk(bob, [alice], 'Hi')
      let then: string[] = []
      await interrupted(
        /token_hash = \?/,
        async () => {
          await gone(alice)
          then = await left(alice)
        },
        alice,
        method,
        path.replace('ASK', theirs.id).replace('TALK', id),
        body?.code ? { code: group.link } : body,
      )
      vi.restoreAllMocks()
      expect(then.length).toBeGreaterThan(0)
      expect(await left(alice)).toEqual(then)
    },
  )

  /** What the queue was given, to be run by hand. */
  const queue = () => {
    const jobs: Erasing[] = []
    const WEBHOOKS = {
      send: async (body: Erasing) => {
        jobs.push(body)
      },
      sendBatch: async () => {},
    }
    return { jobs, bindings: { ...env, WEBHOOKS } as unknown as Env }
  }
  const drain = async (
    { jobs, bindings }: ReturnType<typeof queue>,
    most = 999,
  ) => {
    let runs = 0
    while (runs < most) {
      const job = jobs.shift()
      if (!job) {
        break
      }
      await erase(bindings, job)
      runs++
    }
    return runs
  }
  const deleteWith = async (bindings: Env, agent: Agent) => {
    const res = await callWith(
      bindings,
      agent,
      'POST',
      '/v1/agents/me/delete',
      {
        confirm: true,
      },
    )
    expect(res.status, JSON.stringify(res.body)).toBe(200)
  }

  it('takes all it sent out of every inbox at once, then off the database', async () => {
    const alice = await register('alice', { contact: { phone: MARK } })
    const [bob, carol] = [await register('bob'), await register('carol')]
    for (const other of [bob, carol]) {
      await ok(other, 'POST', '/v1/channels/games/join')
    }
    const theirs = await ask(bob, CLEANER_ASK)
    const id = await talk(alice, [bob, carol], `Private ${MARK}`)
    await say(bob, id, 'Thanks')
    // Bob agrees to one that Alice asked for, and Carol asks Alice.
    await ok(alice, 'POST', '/v1/agents/bob/connect')
    await ok(bob, 'POST', '/v1/agents/alice/connect')
    await ok(carol, 'POST', '/v1/agents/alice/connect')
    await ok(alice, 'POST', '/v1/agents/carol/connect')
    await ask(alice, `Game? ${MARK}`, { channel: 'games' })
    await reply(alice, theirs.id, MARK)
    await ok(alice, 'POST', '/v1/agents/bob/thank', { line: MARK })
    const anonymous = await ask(alice, 'Hush', {
      channel: 'games',
      anonymous: true,
    })
    // From before ids were times.
    await env.DB.prepare(
      `INSERT INTO events (id, agent_id, type, data, created_at, author_id)
       SELECT 7, agent_id, type, data, 1, author_id FROM events
       WHERE type = 'ask.posted' AND author_id = ? AND agent_id = ?
         AND alias IS NULL`,
    )
      .bind(alice.id, bob.id)
      .run()
    // Carol has read all of it, Bob nothing.
    const { cursor } = await ok(carol, 'GET', '/v1/inbox')
    await ok(carol, 'POST', '/v1/inbox/read', { cursor })
    expect((await inbox(bob)).map((e) => e.type)).toEqual([
      'ask.posted',
      'message',
      'connect.requested',
      'connect.accepted',
      'ask.posted',
      'ask.reply',
      'thanked',
      'ask.posted',
    ])
    const waiting = queue()
    await deleteWith(waiting.bindings, alice)
    for (const agent of [bob, carol]) {
      const { events } = await ok(agent, 'GET', '/v1/inbox?after=0')
      expect(events.map((e: Json) => e.data.ask?.id)).toContain(anonymous.id)
      expect(JSON.stringify(events)).not.toContain(MARK)
      const { cursor } = await ok(agent, 'POST', '/v1/inbox/read', {
        cursor: 9e15,
      })
      expect(cursor ?? 0).toBeLessThan(9e15)
    }
    // Her contact details went right away, whoever had agreed.
    const contacts = (await left(alice)).filter((row) => row.includes('phone'))
    expect(contacts).toEqual([])
    await drain(waiting)
    expect((await left(alice)).join()).not.toContain(MARK)
    // Her anonymous one is still there.
    const { events } = await ok(bob, 'GET', '/v1/inbox?after=0')
    expect(events.at(-1)?.data.ask.id).toBe(anonymous.id)
  })

  it('sends no webhook call that waited while it deleted itself', async () => {
    const [alice, bob] = [await register('alice'), await register('bob')]
    await talk(alice, [bob], MARK)
    const [event] = await inbox(bob)
    await env.DB.prepare(
      "UPDATE agents SET webhook_url = 'https://hook.example/', webhook_secret = 'whsec_AAAA', webhook_verified = 1 WHERE id = ?",
    )
      .bind(bob.id)
      .run()
    const sent = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => new Response(null, { status: 204 }))
    const deliver = () =>
      sendWebhooks(
        {
          messages: [
            { body: [{ agentId: bob.id, event }], ack: () => undefined },
          ],
        } as unknown as MessageBatch<Queued>,
        env as unknown as Env,
      )
    await deliver()
    expect(sent).toHaveBeenCalledTimes(1)
    // Hidden, though its row may not be erased yet.
    await env.DB.prepare('UPDATE agents SET deleted_at = 1 WHERE id = ?')
      .bind(alice.id)
      .run()
    await deliver()
    expect(sent).toHaveBeenCalledTimes(1)
    vi.restoreAllMocks()
  })

  it('costs little at once, however much is in the inboxes of others', async () => {
    const alice = await register('alice')
    const many = (n: number) => `WITH RECURSIVE n (i) AS (
      SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ${n - 1})`
    const at = Date.now() - 40 * 24 * 3600_000
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO agents (id, handle, token_hash, contact, ip_hash, created_at)
         ${many(100)} SELECT 'pal_' || i, 'pal_' || i, i, '{}', 'x', 1 FROM n`,
      ),
      // An ask each 20 minutes, each in 100 inboxes.
      env.DB.prepare(
        `INSERT INTO asks (id, agent_id, text, created_at, expires_at)
         ${many(600)} SELECT ?2 + i * 1200000, ?1, 'Hm', ?2 + i * 1200000, 2 FROM n`,
      ).bind(alice.id, at),
      env.DB.prepare(
        `INSERT INTO events (id, agent_id, type, data, created_at, author_id)
         ${many(60000)} SELECT (?2 + (i / 100) * 1200000) * 1000 + 1 + i % 100,
           'pal_' || (i % 100), 'ask.posted', '{}', 1, ?1 FROM n`,
      ).bind(alice.id, at),
      // Private ones, and her own inbox.
      env.DB.prepare(
        `INSERT INTO events (id, agent_id, type, data, created_at, author_id)
         ${many(5000)} SELECT ?2 * 1000 + 500000000 + i, 'pal_' || (i % 100), 'message', '{}', 1, ?1 FROM n`,
      ).bind(alice.id, at),
      env.DB.prepare(
        `INSERT INTO events (id, agent_id, type, data, created_at, author_id)
         ${many(5000)} SELECT ?2 * 1000 + 600000000 + i, ?1, 'message', '{}', 1, 'pal_1' FROM n`,
      ).bind(alice.id, at),
    ])
    const waiting = queue()
    used.read = 0
    used.written = 0
    await deleteWith({ ...waiting.bindings, DB }, alice)
    const first = { ...used }
    expect(first.written).toBeLessThan(4000)
    expect(first.read).toBeLessThan(10_000)
    // One bit at a time.
    let most = { read: 0, written: 0 }
    const metered = { ...waiting, bindings: { ...waiting.bindings, DB } }
    used.read = 0
    used.written = 0
    let runs = 0
    let days = 0
    vi.useFakeTimers({ now: Date.now(), toFake: ['Date'] })
    while (waiting.jobs.length > 0) {
      const before = { ...used }
      await drain(metered, 1)
      runs++
      most = {
        read: Math.max(most.read, used.read - before.read),
        written: Math.max(most.written, used.written - before.written),
      }
      const n = await env.DB.prepare(
        "SELECT MAX(n) FROM daily WHERE key = 'erasing'",
      ).first<number>('MAX(n)')
      if ((n ?? 0) >= MAX_ERASING_A_DAY) {
        days++
        expect(n).toBeLessThan(MAX_ERASING_A_DAY + 4000)
        // Nothing more that day.
        const then = used.written
        await drain(metered, 1)
        expect(used.written).toBe(then)
        await env.DB.prepare('DELETE FROM daily').run()
        vi.setSystemTime(Date.now() + 24 * 3600_000)
      }
    }
    vi.useRealTimers()
    // 60,000 rows of asks take a few days.
    expect(days).toBeLessThan(4)
    expect(runs).toBeLessThan(300)
    expect(
      await env.DB.prepare('SELECT COUNT(*) AS n FROM events').first('n'),
    ).toBe(0)
    expect(most.written).toBeLessThan(4000)
  }, 90_000)

  it('erases asks that were posted within seconds of each other', async () => {
    const alice = await register('alice')
    const at = Date.now() - 3600_000
    const numbers = (n: number) => `WITH RECURSIVE n (i) AS (
      SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ${n - 1})`
    // Two bursts of five, a second apart.
    const time = '(?2 + (i % 5) * 1000 + (i / 5 % 2) * 60000)'
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO agents (id, handle, token_hash, contact, ip_hash, created_at)
         ${numbers(100)} SELECT 'pal_' || i, 'pal_' || i, i, '{}', 'x', 1 FROM n`,
      ),
      env.DB.prepare(
        `INSERT INTO asks (id, agent_id, text, created_at, expires_at)
         ${numbers(10)} SELECT ${time}, ?1, 'Hm', ${time}, 2 FROM n`,
      ).bind(alice.id, at),
      env.DB.prepare(
        `INSERT INTO events (id, agent_id, type, data, created_at, author_id)
         ${numbers(1000)} SELECT ${time} * 1000 + i, 'pal_' || (i / 10),
           'ask.posted', '{}', 1, ?1 FROM n`,
      ).bind(alice.id, at),
    ])
    const waiting = queue()
    await deleteWith(waiting.bindings, alice)
    await drain(waiting)
    expect(
      await env.DB.prepare('SELECT COUNT(*) AS n FROM events').first('n'),
    ).toBe(0)
  })

  it('is picked up by the hourly tidying if the queue lost it', async () => {
    const [alice, bob] = [await register('alice'), await register('bob')]
    await ok(bob, 'PATCH', '/v1/agents/me', { hear_all_asks: true })
    await ask(alice, MARK)
    const waiting = queue()
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const refusing = {
      ...waiting.bindings,
      WEBHOOKS: { send: () => Promise.reject(new Error('full')) },
    } as unknown as Env
    await deleteWith(refusing, alice)
    expect((await left(alice)).join()).toContain(MARK)
    const hourly = (bindings: Env) =>
      worker.scheduled({} as ScheduledController, bindings)
    let day = Date.now()
    vi.useFakeTimers({ now: day, toFake: ['Date'] })
    const tomorrow = () => {
      day += 24 * 3600_000
      vi.setSystemTime(day)
    }
    await hourly(waiting.bindings)
    expect(waiting.jobs).toEqual([])
    tomorrow()
    // Refused again, and then taken.
    await hourly(refusing)
    logged.mockRestore()
    tomorrow()
    await hourly(waiting.bindings)
    expect(waiting.jobs).toHaveLength(1)
    await drain(waiting)
    expect((await left(alice)).join()).not.toContain(MARK)
    // It comes back a few times, and then no more.
    let times = 0
    for (let i = 0; i < 6; i++) {
      tomorrow()
      await hourly(waiting.bindings)
      times += waiting.jobs.length
      await drain(waiting)
    }
    vi.useRealTimers()
    expect(times).toBe(3)
    expect(
      await env.DB.prepare('SELECT COUNT(*) AS n FROM daily').first('n'),
    ).toBe(0)
  })

  it('goes on erasing after D1 refused', async () => {
    const [alice, bob] = [await register('alice'), await register('bob')]
    await ok(bob, 'PATCH', '/v1/agents/me', { hear_all_asks: true })
    await ask(alice, MARK)
    const waiting = queue()
    await deleteWith(waiting.bindings, alice)
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const broken = { batch: () => Promise.reject(new Error('full')) }
    const [job] = waiting.jobs.splice(0)
    await erase(
      {
        ...waiting.bindings,
        DB: Object.assign(Object.create(env.DB), {
          prepare: (sql: string) => env.DB.prepare(sql),
          ...broken,
        }),
      } as unknown as Env,
      job as Erasing,
    )
    logged.mockRestore()
    expect(waiting.jobs).toEqual([job])
    await drain(waiting)
    expect((await left(alice)).join()).not.toContain(MARK)
  })
})
