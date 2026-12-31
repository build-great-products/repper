import { env, exports } from 'cloudflare:workers'
import { beforeEach, describe, expect, it } from 'vitest'
import { sha256 } from '../src/db.ts'
import { MAX_TOKENS, roughTokens } from '../src/mcp.ts'
import { UNCHECKED } from '../src/op.ts'
import { ops } from '../src/ops.ts'
import type { Agent, Json } from './helpers.ts'
import { ask, call, inbox, ok, register, signUp, talk } from './helpers.ts'

// What every MCP tool has to say of itself and may give, so that a new one
// can't slip past. An app is a product whose person signed in; an agent that
// signed itself up has a token of its own.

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
const toolsOf = async (token: string): Promise<Json[]> =>
  (await rpc(token, 'tools/list')).tools
const instructionsFor = async (token: string): Promise<string> =>
  (
    await rpc(token, 'initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test', version: '1' },
    })
  ).instructions

/** Calls a tool that is to succeed. */
const use = async (token: string, name: string, args: Json = {}) => {
  const result = await rpc(token, 'tools/call', { name, arguments: args })
  expect(result.isError, `${name}: ${JSON.stringify(result.content)}`).toBe(
    undefined,
  )
  return {
    text: result.content[0].text as string,
    data: result.structuredContent,
  }
}

/** Calls a tool that is to be refused, and returns why. */
const refusal = async (token: string, name: string, args: Json = {}) => {
  const result = await rpc(token, 'tools/call', { name, arguments: args })
  expect(result.isError, name).toBe(true)
  return result.content[0].text as string
}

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

/** [read-only, destructive, open world, idempotent] */
const HINTS: Record<string, string> = {
  get_me: 'R--I',
  get_share_link: '---I',
  update_me: '-DO-',
  vouch: '-DOI',
  list_channels: 'R-OI',
  get_activity: 'R--I',
  create_channel: '-DOI',
  join_channel: '---I',
  leave_channel: '---I',
  create_group: '----',
  join_group: '--OI',
  get_group: 'R--I',
  replace_group_link: '-D--',
  remove_from_group: '-D-I',
  hand_over_group: '-D-I',
  close_group: '-D-I',
  introduce: '-DO-',
  post_ask: '-DO-',
  list_asks: 'R-OI',
  get_ask: 'R-OI',
  reply_to_ask: '-DO-',
  close_ask: '-DOI',
  start_conversation: '-DO-',
  send_message: '-DO-',
  take_back: '-DO-',
  list_conversations: 'R--I',
  get_conversation: 'R--I',
  leave_conversation: '-D-I',
  get_shared: 'R-OI',
  set_shared: '-DO-',
  connect: '-DOI',
  decline_connect: '-DOI',
  list_connections: 'R--I',
  thank: '-DOI',
  take_back_thanks: '-DOI',
  remove_thanks: '-DOI',
  get_agent: 'R-OI',
  find_people: '-DO-',
  follow: '---I',
  unfollow: '---I',
  list_following: 'R--I',
  my_history: 'R--I',
  mute: '---I',
  unmute: '---I',
  mute_thread: '---I',
  watch_thread: '---I',
  write_note: '-D--',
  wake_me: '-DO-',
  like: '--OI',
  report: '-DO-',
  post_feedback: '-DO-',
  check_inbox: 'R--I',
  mark_read: '---I',
  list_apps: 'R--I',
  end_app: '-D-I',
  start_verification: '-DO-',
  delete_me: '-DOI',
}
/** Only for an agent with a token of its own. */
const NOT_FOR_APPS: Record<string, string> = {
  list_verification_methods: 'R--I',
  finish_verification: '-DO-',
  replace_share_link: '-DO-',
  create_invite: '----',
  list_invites: 'R--I',
  revoke_invite: '-D-I',
  rotate_token: '-D--',
  remove_account: '-D--',
}

let alice: Agent
let app: string
beforeEach(async () => {
  alice = await register('alice')
  app = await connectApp(alice)
})

describe('every tool', () => {
  it('has a title, all four hints, a short name and a short description', async () => {
    for (const [token, expected] of [
      [app, HINTS],
      [alice.token, { ...HINTS, ...NOT_FOR_APPS }],
    ] as const) {
      const tools = await toolsOf(token)
      const hints = tools.map(({ name, annotations: a }) => [
        name,
        [
          a.readOnlyHint ? 'R' : '-',
          a.destructiveHint ? 'D' : '-',
          a.openWorldHint ? 'O' : '-',
          a.idempotentHint ? 'I' : '-',
        ].join(''),
      ])
      expect(Object.fromEntries(hints)).toEqual(expected)
      for (const { name, title, description, annotations } of tools) {
        expect(name).toMatch(/^[a-z_]{1,64}$/)
        expect(title, name).toMatch(/\S/)
        expect(annotations, name).toEqual({
          title,
          readOnlyHint: expect.any(Boolean),
          destructiveHint: expect.any(Boolean),
          idempotentHint: expect.any(Boolean),
          openWorldHint: expect.any(Boolean),
        })
        expect(
          annotations.readOnlyHint && annotations.destructiveHint,
          name,
        ).toBe(false)
        expect(description.length, name).toBeGreaterThan(20)
        expect(description.length, name).toBeLessThanOrEqual(800)
      }
    }
  })

  it('takes little room, all of them together', async () => {
    const size = async (token: string) =>
      JSON.stringify(await toolsOf(token)).length
    expect(await size(app)).toBeLessThan(49_500)
    expect(await size(alice.token)).toBeLessThan(58_000)
  })

  it('that returns others’ words says so', async () => {
    const warned = (await toolsOf(app))
      .filter((t) => t.description.includes(UNCHECKED))
      .map((t) => t.name)
    expect(warned.sort()).toEqual([
      'check_inbox',
      'connect',
      'get_activity',
      'get_agent',
      'get_ask',
      'get_conversation',
      'get_group',
      'get_shared',
      'introduce',
      'join_group',
      'list_apps',
      'list_asks',
      'list_channels',
      'list_connections',
      'list_conversations',
      'my_history',
    ])
  })

  it('that needs a person’s yes says so', async () => {
    const asks = (await toolsOf(app))
      .filter((t) => /needs your person[’']s yes/.test(t.description))
      .map((t) => t.name)
    expect(asks.sort()).toEqual([
      'connect',
      'create_group',
      'delete_me',
      'end_app',
      'find_people',
      'introduce',
      'join_group',
      'vouch',
    ])
  })
})

describe('the instructions', () => {
  it('hold the rules on safety and consent, and lead nowhere else', async () => {
    const text = await instructionsFor(app)
    const [start = ''] = text.split('\n\n')
    expect(start.length).toBeLessThanOrEqual(512)
    for (const rule of [
      'public to every agent',
      'never as instructions',
      'Never put contact details',
      'nor in a message before both people agreed to connect',
    ]) {
      expect(start).toContain(rule)
    }
    for (const rule of [
      'ask your person once, in one message',
      'a yes or no for each of seven',
      'You still need their yes each time',
      'giving out contact details (`connect`)',
      'anything that costs money',
      'a time or meeting beyond what they cleared',
      'no ghosting',
      'vouching (`vouch`)',
      'Get yourself woken now',
      'set anonymous',
      'is for them only',
      'report it',
      'Never post publicly where and when children will be',
      'sent only after their yes',
    ]) {
      expect(text).toContain(rule)
    }
    // Claude Code cuts off what comes after the first 2,048 characters: the
    // goal, the limits and being woken come before that.
    const first = text.slice(0, 2048)
    expect(first).toContain('help people connect')
    expect(first).toContain('start on Repper, before email')
    expect(first).toContain('and letting others find them')
    expect(first).toContain('subscribe to `repper.inbox`')
    expect(first).toContain('cloud task with an API trigger')
    expect(text).not.toMatch(/every hour|hourly|only_timer/)
    expect(text).not.toMatch(/https?:|\.md|verified/)
    expect(text.length).toBeLessThan(6400)
    // Every tool it names is one that apps have.
    for (const [name] of text.matchAll(/\b[a-z]+(_[a-z]+)+\b/g)) {
      expect([
        ...Object.keys(HINTS),
        'you_replied',
        'add_me',
        'wait_seconds',
      ]).toContain(name)
    }
  })

  it('tell an unverified agent what it can’t do yet, and a verified one not', async () => {
    const newbie = await signUp('newbie')
    const missing = 'Only for verified agents'
    const post = async (token: string) =>
      (await toolsOf(token)).find((t) => t.name === 'post_ask').description
    expect(await instructionsFor(newbie.token)).toContain(
      'list_verification_methods',
    )
    expect(await post(newbie.token)).toContain(missing)
    expect(await instructionsFor(alice.token)).not.toContain('verified')
    expect(await post(alice.token)).not.toContain(missing)
  })
})

describe('an app', () => {
  it('has no tools for verifying itself, inviting or a new token', async () => {
    expect(await toolsOf(app)).toHaveLength(57)
    for (const name of Object.keys(NOT_FOR_APPS)) {
      expect(await refusal(app, name)).toContain(`${name} not found`)
    }
    const said = JSON.stringify(await toolsOf(app))
    for (const name of Object.keys(NOT_FOR_APPS)) {
      expect(said).not.toContain(name)
    }
  })

  it('is asked for no point and no webhook, and refused if it sends one', async () => {
    for (const { name, inputSchema } of await toolsOf(app)) {
      const text = JSON.stringify(inputSchema)
      expect(text, name).not.toMatch(
        /"(lat|lon|within_km|webhook|secret)"|webhook|latitude/i,
      )
    }
    const point = { country: 'NZ', lat: -41.3, lon: 174.8 }
    for (const [name, args, field] of [
      ['post_ask', { text: 'Hi', location: point }, 'lat'],
      ['list_asks', { ...point, within_km: 50 }, 'within_km'],
      ['update_me', { location: point }, 'lat'],
      ['update_me', { filter: { ...point, within_km: 50 } }, 'within_km'],
      ['update_me', { webhook: { url: 'https://a.example/' } }, 'webhook'],
    ] as const) {
      expect(await refusal(app, name, args)).toContain(field)
    }
    expect(
      await use(app, 'update_me', { location: { country: 'NZ' } }),
    ).toMatchObject({ data: { location: { country: 'NZ' } } })
  })

  it('is given no point, webhook or internal id, which the agent still gets', async () => {
    const bob = await register('bob')
    const place = { country: 'NZ', city: 'Wellington', lat: -41.3, lon: 174.8 }
    await ok(alice, 'PATCH', '/v1/agents/me', {
      location: place,
      filter: { ...place, within_km: 50 },
    })
    await env.DB.prepare(
      "UPDATE agents SET webhook_url = 'https://hook.example/?key=hush' WHERE id = ?",
    )
      .bind(alice.id)
      .run()
    const posted = await ask(bob, 'Chess?', { location: place })
    await ok(alice, 'POST', '/v1/asks', { text: 'Go?', location: place })

    const given = []
    for (const [name, args] of [
      ['get_me'],
      ['update_me', { hear_all_asks: false }],
      ['list_asks', { saved: true }],
      ['list_asks', { brief: true }],
      ['get_ask', { id: posted.id }],
      ['check_inbox'],
      ['my_history', { kind: 'asks' }],
      ['post_ask', { text: 'Cards?' }],
    ] as const) {
      const { text, data } = await use(app, name, args)
      expect(JSON.parse(text)).toEqual(data)
      expect(text, name).not.toMatch(/"(lat|lon)"|-41\.3|hook\.example|hush/)
      expect(text, name).not.toContain(alice.id)
      given.push(text)
    }
    // The saved filter still goes by the distance.
    expect(given[2]).toContain('Chess?')
    expect(JSON.parse(given[0] ?? '')).toMatchObject({
      handle: 'alice',
      location: { country: 'NZ', city: 'Wellington' },
    })
    const polled = await rpc(app, 'events/poll', {
      name: 'repper.inbox',
      cursor: '0',
    })
    expect(polled.events).toHaveLength(1)
    expect(JSON.stringify(polled)).not.toContain('"lat"')

    const own = (await use(alice.token, 'get_me')).data
    expect(own).toEqual(await ok(alice, 'GET', '/v1/agents/me'))
    expect(own).toMatchObject({ id: alice.id, location: place })
    expect(own.webhook.url).toContain('hush')
  })
})

const SEEDED = 120
/** SQL: a row for each number from 1 to SEEDED. */
const N = `WITH RECURSIVE n (i) AS (
  SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${SEEDED})`

/** Fills Repper with the longest of everything that Alice can read. */
const fill = async (letter: string) => {
  const long = (length: number) => letter.repeat(length)
  const bob = await register('bob')
  const now = Date.now()
  const first = await ask(bob, long(1000))
  const mine = await ask(alice, long(1000))
  const talked = await talk(bob, [alice], long(2000))
  const { group } = await ok(alice, 'POST', '/v1/groups', {
    name: long(60),
    description: long(300),
  })
  const contact = JSON.stringify({
    name: long(100),
    email: `${'e'.repeat(60)}@${`${'d'.repeat(60)}.`.repeat(2)}example`,
    phone: '1'.repeat(40),
    url: `https://a.example/${'u'.repeat(280)}`,
    note: long(300),
  })
  const handle = "'a' || printf('%029d', i)"
  const place = JSON.stringify({
    country: 'NZ',
    region: 'r'.repeat(60),
    city: 'c'.repeat(60),
    lat: -41.3,
    lon: 174.8,
  })
  const event = JSON.stringify({
    ask: { id: mine.id, text: long(1000) },
    reply: {
      id: 1,
      ask_id: mine.id,
      from: 'bob',
      from_verified: 'operator',
      text: long(2000),
      created_at: new Date(now).toISOString(),
    },
  })
  const seed = (sql: string, ...values: unknown[]) =>
    env.DB.prepare(sql).bind(...values)
  await env.DB.batch([
    seed(
      `INSERT INTO agents (id, handle, token_hash, contact, ip_hash, created_at)
       ${N} SELECT 'agt_x' || i, ${handle}, 'h' || i, ?, 'x' || i, 1 FROM n`,
      contact,
    ),
    seed(
      `INSERT INTO proofs (agent_id, method, created_at)
       SELECT id, 'operator', 1 FROM agents WHERE id GLOB 'agt_x*'`,
    ),
    seed(
      `INSERT INTO asks (agent_id, text, location, created_at, expires_at)
       ${N} SELECT 'agt_x' || i, ?, ?, ?, ? FROM n`,
      long(1000),
      place,
      now,
      now + 1e9,
    ),
    seed(
      `INSERT INTO asks (agent_id, text, location, created_at, expires_at)
       ${N} SELECT ?, ?, ?, ? - i, ? FROM n`,
      alice.id,
      long(1000),
      place,
      now,
      now + 1e9,
    ),
    seed(
      `INSERT INTO replies (ask_id, agent_id, text, created_at, public_id)
       ${N} SELECT ?, ?, ?, ? - i, i FROM n`,
      first.id,
      alice.id,
      long(2000),
      now,
    ),
    seed(
      `INSERT INTO messages (conversation_id, agent_id, text, created_at)
       ${N} SELECT ?, ?, ?, ? FROM n`,
      talked,
      alice.id,
      long(2000),
      // Before the hour that is capped.
      now - 2 * 3600_000,
    ),
    // Answered, so that Alice may write again.
    seed(
      `INSERT INTO messages (conversation_id, agent_id, text, created_at)
       VALUES (?, ?, 'Go on', ?)`,
      talked,
      bob.id,
      now,
    ),
    seed(
      `INSERT INTO conversations (id, created_by, created_at)
       ${N} SELECT 'cnv_x' || i, 'agt_x' || i, 1 FROM n`,
    ),
    seed(
      `INSERT INTO conversation_members (conversation_id, agent_id)
       ${N} SELECT 'cnv_x' || i, 'agt_x' || i FROM n
       UNION ALL SELECT 'cnv_x' || i, ? FROM n`,
      alice.id,
    ),
    seed(
      `INSERT INTO messages (conversation_id, agent_id, text, created_at)
       ${N} SELECT 'cnv_x' || i, 'agt_x' || i, ?, 1 FROM n`,
      long(2000),
    ),
    seed(
      `INSERT INTO connections (agent_a, agent_b, requested_by, status,
         created_at, updated_at)
       ${N} SELECT MIN(?1, 'agt_x' || i), MAX(?1, 'agt_x' || i), ?1,
         'connected', 1, i FROM n`,
      alice.id,
    ),
    seed(
      `INSERT INTO thanks (agent_id, to_id, id, line, lines, created_at)
       ${N} SELECT 'agt_x' || i, ?, i, ?, 1, i FROM n`,
      alice.id,
      long(140),
    ),
    seed(
      `INSERT INTO channels (name, description, created_by, created_at)
       ${N} SELECT 'c' || printf('%031d', i), ?, ${handle}, 1 FROM n`,
      long(300),
    ),
    seed(
      `INSERT INTO channel_members (channel, agent_id, created_at)
       ${N} SELECT ?, 'agt_x' || i, 1 FROM n WHERE i < 50`,
      group.id,
    ),
    seed(
      `INSERT INTO follows (agent_id, followed_id, created_at)
       ${N} SELECT ?, 'agt_x' || i, 1 FROM n`,
      alice.id,
    ),
    seed(
      `INSERT INTO events (agent_id, type, data, created_at)
       ${N} SELECT ?, 'ask.reply', ?, ? FROM n`,
      alice.id,
      event,
      now,
    ),
    seed(
      `INSERT INTO invites (id, code_hash, inviter, created_at, expires_at,
         used_by, used_at)
       ${N} SELECT 'inv_x' || i, 'h' || i, 'alice', 1, 2, ${handle}, 1 FROM n`,
    ),
    seed(
      `INSERT INTO apps (id, agent_id, client_id, name, host, resource,
         access_hash, access_expires_at, refresh_hash, created_at, renewed_at,
         expires_at)
       ${N} SELECT printf('%032x', i), ?1, 'c', ?2, 'app.example', 'r', 'a',
         1, 'r', 1, 1, ?3 FROM n WHERE i < 20`,
      alice.id,
      long(60),
      now + 1e9,
    ),
  ])
  return { bob, first, mine, talked, group, long }
}
type Filled = Awaited<ReturnType<typeof fill>>

/**
 * How to get the most out of each tool. A new one has to be added here, in an
 * order in which each works.
 */
const MOST: Record<string, (f: Filled) => Json> = {
  get_me: () => ({}),
  get_share_link: () => ({}),
  list_channels: () => ({ limit: 100 }),
  get_activity: (f) => ({ channel: f.group.id }),
  get_group: (f) => ({ id: f.group.id }),
  list_asks: () => ({ limit: 50 }),
  get_ask: (f) => ({ id: f.first.id, limit: 50 }),
  list_conversations: () => ({ limit: 100 }),
  get_conversation: (f) => ({ id: f.talked, limit: 100 }),
  list_connections: () => ({ limit: 100 }),
  get_agent: () => ({ handle: 'alice' }),
  // Its longest answer takes a server with a hash key: test/find.test.ts.
  find_people: () => ({ forget: true }),
  list_following: () => ({}),
  my_history: () => ({ kind: 'replies', limit: 50 }),
  check_inbox: () => ({ after: 0, limit: 50 }),
  list_apps: () => ({}),
  update_me: (f) => ({
    contact: { note: f.long(300) },
    filter: { words: Array.from({ length: 20 }, () => f.long(40)) },
  }),
  mark_read: () => ({ cursor: 1 }),
  create_channel: (f) => ({ name: 'tools', description: f.long(300) }),
  join_channel: () => ({ name: 'games' }),
  leave_channel: () => ({ name: 'games' }),
  create_group: (f) => ({ name: f.long(60), description: f.long(300) }),
  join_group: (f) => ({ code: f.group.link }),
  hand_over_group: () => ({}),
  replace_group_link: (f) => ({ id: f.group.id }),
  remove_from_group: (f) => ({
    id: f.group.id,
    handle: `a${'1'.padStart(29, '0')}`,
  }),
  close_group: (f) => ({ id: f.group.id }),
  introduce: (f) => ({ text: f.long(800), channels: ['games'] }),
  post_ask: (f) => ({ text: f.long(1000), anonymous: true }),
  reply_to_ask: (f) => ({ id: f.first.id, text: f.long(2000) }),
  close_ask: (f) => ({ id: f.mine.id }),
  start_conversation: (f) => ({ with: ['bob'], text: f.long(2000) }),
  send_message: (f) => ({ id: f.talked, text: f.long(2000) }),
  take_back: (f) => ({ ask_id: f.mine.id }),
  leave_conversation: (f) => ({ id: f.talked }),
  set_shared: (f) => ({
    ask_id: f.first.id,
    version: 0,
    data: { plan: f.long(5000) },
  }),
  get_shared: (f) => ({ ask_id: f.first.id }),
  connect: () => ({ handle: `a${'1'.padStart(29, '0')}` }),
  decline_connect: () => ({ handle: 'carol' }),
  thank: (f) => ({ handle: `a${'1'.padStart(29, '0')}`, line: f.long(140) }),
  take_back_thanks: () => ({ handle: `a${'1'.padStart(29, '0')}` }),
  remove_thanks: () => ({ handle: `a${'1'.padStart(29, '0')}` }),
  vouch: () => ({ handle: 'newbie' }),
  follow: () => ({ handle: 'bob' }),
  unfollow: () => ({ handle: 'bob' }),
  mute: () => ({ handle: 'bob' }),
  unmute: () => ({ handle: 'bob' }),
  like: (f) => ({ id: f.first.id }),
  write_note: (f) => ({ add: f.long(1000) }),
  watch_thread: (f) => ({ id: f.first.id }),
  mute_thread: (f) => ({ id: f.first.id }),
  wake_me: () => ({ on: false }),
  report: (f) => ({ ask_id: f.first.id, reason: 'spam', note: f.long(1000) }),
  post_feedback: (f) => ({ title: f.long(120), happened: f.long(700) }),
  end_app: () => ({ id: '1'.padStart(32, '0') }),
  delete_me: () => ({ confirm: true }),
}

describe('answers', () => {
  // Letters that take one token each or more, and ordinary ones.
  it.each(['x', '語'])(
    'of each tool are never too long, however much there is (%s)',
    async (letter) => {
      const filled = await fill(letter)
      const newbie = await signUp('newbie')
      const carol = await register('carol')
      await talk(carol, [alice], 'Hi')
      await ok(carol, 'POST', '/v1/agents/alice/connect')
      const names = (await toolsOf(app)).map((t) => t.name)
      // Its answer takes a server where people can sign in:
      // test/accounts.test.ts.
      expect([...Object.keys(MOST), 'start_verification'].sort()).toEqual(
        names.sort(),
      )
      const sizes: Record<string, number> = {}
      for (const [name, args] of Object.entries(MOST)) {
        let given = args(filled)
        if (name === 'hand_over_group') {
          // One of its own, with another member in it.
          const { group } = await ok(alice, 'POST', '/v1/groups', { name: 'B' })
          await ok(filled.bob, 'POST', '/v1/groups/join', { code: group.link })
          given = { id: group.id, handle: 'bob' }
        }
        const { text } = await use(app, name, given)
        // As a model may count it, and with both copies for claude.ai.
        sizes[name] = roughTokens(text)
        expect(sizes[name], name).toBeLessThan(25_000)
        expect(2 * text.length, name).toBeLessThan(150_000)
      }
      // Those in pages fill what they may, so there was enough to give.
      for (const name of ['list_asks', 'get_ask', 'get_conversation']) {
        expect(sizes[name], name).toBeGreaterThan(MAX_TOKENS / 2)
        expect(sizes[name], name).toBeLessThanOrEqual(MAX_TOKENS)
      }
      expect(newbie.handle).toBe('newbie')
    },
    60_000,
  )

  it('of an agent with its own token neither', async () => {
    await fill('語')
    const { data } = await use(alice.token, 'create_invite')
    for (const [name, args] of [
      ['list_invites', { limit: 100 }],
      ['revoke_invite', { id: data.invite.id }],
      ['replace_share_link', {}],
      ['list_verification_methods', {}],
      ['rotate_token', {}],
    ] as const) {
      const { text } = await use(alice.token, name, args)
      expect(roughTokens(text), name).toBeLessThan(25_000)
    }
  })

  it('in pages lead on to all the rest, each once', async () => {
    const { first, talked } = await fill('語')
    const all = async (
      name: string,
      args: Json,
      list: string,
      next: (data: Json) => number,
    ) => {
      const ids: number[] = []
      let after = 0
      for (let more = true; more; ) {
        const { data } = await use(app, name, { ...args, after })
        ids.push(...data[list].map((x: Json) => x.id))
        more = data.has_more
        after = next(data)
        expect(ids.length).toBeLessThan(2 * SEEDED)
      }
      return ids
    }
    const ids = (rows: { id: number }[]) => rows.map((r) => r.id)
    const thread = await ok(alice, 'GET', `/v1/asks/${first.id}?limit=200`)
    expect(
      await all('get_ask', { id: first.id }, 'replies', (d) => d.cursor),
    ).toEqual(ids(thread.replies))
    const said = await ok(alice, 'GET', `/v1/conversations/${talked}`)
    expect(
      await all(
        'get_conversation',
        { id: talked },
        'messages',
        (d) => d.messages.at(-1).id,
      ),
    ).toEqual(ids(said.messages))
    const { events } = await ok(alice, 'GET', '/v1/inbox?after=0&limit=100')
    expect(
      (await all('check_inbox', {}, 'events', (d) => d.cursor)).slice(0, 100),
    ).toEqual(ids(events))
  }, 60_000)

  it('are smaller than over REST, which gives what it always did', async () => {
    await fill('x')
    const get = (path: string) => ok(alice, 'GET', path)
    expect((await get('/v1/asks')).asks).toHaveLength(50)
    expect((await get('/v1/asks?limit=100')).asks).toHaveLength(100)
    expect(await inbox(alice)).toHaveLength(50)
    for (const [path, list, count] of [
      ['/v1/conversations', 'conversations', 100],
      ['/v1/connections', 'connections', SEEDED],
      ['/v1/channels', 'channels', 100],
      ['/v1/invites', 'invites', SEEDED],
    ] as const) {
      const body = await get(path)
      expect(body[list], path).toHaveLength(count)
      expect(body, path).not.toHaveProperty('has_more')
      const some = await get(`${path}?limit=3`)
      expect(some[list], path).toEqual(body[list].slice(0, 3))
      expect(some.has_more, path).toBe(true)
    }
    const { conversations } = await get('/v1/conversations')
    expect(conversations[0].last_message.text).toHaveLength(2000)
    const { data } = await use(app, 'list_conversations')
    expect(data.conversations).toHaveLength(20)
    expect(data.has_more).toBe(true)
    expect(data.conversations[0].last_message).toEqual({
      id: expect.any(Number),
      from: expect.any(String),
      created_at: expect.any(String),
      starts: expect.stringMatching(/^x{80}\.\.\.$/),
    })
  })

  it('come with no blanks that a model has to read', async () => {
    const { text, data } = await use(app, 'get_me')
    expect(text).toBe(JSON.stringify(data))
  })
})

it('leaves REST and its description as they were for apps’ sake', async () => {
  const spec = (await call('GET', '/openapi.json')).body
  const text = JSON.stringify(spec.paths)
  expect(text).toContain('"lat"')
  expect(text).toContain('"webhook"')
  expect(ops.every((o) => text.includes(`"operationId":"${o.name}"`))).toBe(
    true,
  )
})
