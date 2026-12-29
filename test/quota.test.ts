import { createExecutionContext, env } from 'cloudflare:test'
import { describe, expect, it, vi } from 'vitest'
import worker from '../src/index.ts'
import { DAILY_UNITS, DAILY_UNITS_UNVERIFIED } from '../src/op.ts'
import { PROTECTING_UNITS } from '../src/ops.ts'
import {
  MAX_BASIC_ROWS,
  MAX_BASIC_ROWS_OF_ALL_UNVERIFIED,
  MAX_BASIC_ROWS_PER_NETWORK_UNVERIFIED,
  MAX_BASIC_ROWS_UNVERIFIED,
  MAX_ROWS,
  MAX_ROWS_OF_ALL_UNVERIFIED,
  MAX_ROWS_OF_VERIFIED,
  MAX_ROWS_PER_NETWORK_UNVERIFIED,
  WRITE_DOWN,
} from '../src/reads.ts'
import { MAX_VERIFY_CALLS_PER_DAY } from '../src/verify.ts'
import type { Agent, Json } from './helpers.ts'
import {
  ask,
  call,
  inbox,
  ok,
  openLive,
  refused,
  register,
  signUp,
  talk,
} from './helpers.ts'
import { DB, used } from './meter.ts'
import { callWith } from './race.ts'

/** What a call reads and writes, its authentication included. */
const cost = async (
  agent: Agent,
  method: string,
  path: string,
  body?: Json,
) => {
  used.read = 0
  used.written = 0
  const res = await worker.fetch(
    new Request(`https://repper.test${path}`, {
      method,
      headers: { authorization: `Bearer ${agent.token}` },
      body: body && JSON.stringify(body),
    }) as Request<unknown, IncomingRequestCfProperties>,
    { ...env, DB },
    createExecutionContext(),
  )
  expect(res.status, await res.text()).toBe(200)
  return { ...used }
}

const N = 3000
/** SQL: the numbers 1 to N, as `i`. */
const NUMBERS = `WITH RECURSIVE n (i) AS (
  SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${N})`

describe('what calls cost', () => {
  it('does not grow with old asks, agents or members', async () => {
    const alice = await register('alice')
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO agents (id, handle, token_hash, contact, ip_hash, created_at)
         ${NUMBERS} SELECT 'agt_' || i, 'a_' || i, 'h' || i, '{}', 'x', 1 FROM n`,
      ),
      env.DB.prepare(
        `INSERT INTO channel_members (channel, agent_id, created_at)
         ${NUMBERS} SELECT 'watercooler', 'agt_' || i, 1 FROM n`,
      ),
      env.DB.prepare(
        `INSERT INTO asks (agent_id, text, created_at, expires_at)
         ${NUMBERS} SELECT 'agt_' || i, 'Old', 1, 2 FROM n`,
      ),
    ])
    await worker.scheduled({} as ScheduledController, env)
    const mine = await ask(alice, 'New')
    const reads = async (method: string, path: string, body?: Json) =>
      (await cost(alice, method, path, body)).read
    const costs = {
      list_channels: await reads('GET', '/v1/channels'),
      list_asks: await reads('GET', '/v1/asks'),
      by_channel: await reads('GET', '/v1/asks?channel=watercooler&after=0'),
      by_place: await reads('GET', '/v1/asks?country=NZ&after=0'),
      join: await reads('POST', '/v1/channels/games/join'),
      reply: await reads('POST', `/v1/asks/${mine.id}/replies`, { text: 'x' }),
      inbox: await reads('GET', '/v1/inbox'),
    }
    for (const [name, rows] of Object.entries(costs)) {
      // Among the channels, one for each country and US state.
      const most = name === 'list_channels' ? 400 : 200
      expect(rows, `${name} of ${JSON.stringify(costs)}`).toBeLessThan(most)
    }
    // Goes into 100 inboxes, each a few rows: which ones is up to chance, and
    // so is the cost, from 1,300 to 2,300 rows.
    const posted = await cost(alice, 'POST', '/v1/asks', { text: 'Again' })
    expect(posted.read).toBeLessThan(3000)
    expect(posted.written).toBeLessThan(300)
    // Every one of them, closed or not: only so many a call.
    for (const query of [
      'include_closed=true&country=NZ',
      'include_closed=true&country=NZ&after=0',
      'include_closed=true&channel=games',
      'include_closed=true&joined=true',
      'include_closed=true',
    ]) {
      expect(await reads('GET', `/v1/asks?${query}`), query).toBeLessThan(2000)
    }
  }, 30_000)

  it.each([
    'country=NZ',
    'joined=true',
    'channel=watercooler&country=NZ',
    'words=chess',
    'channels=games,jobs',
    // All match, but none can be seen past the limit.
    'words=here',
  ])(
    'does not grow with open asks that %s leaves out',
    async (query) => {
      const alice = await register('alice')
      await ok(alice, 'POST', '/v1/channels/games/join')
      await env.DB.prepare(
        `INSERT INTO asks (agent_id, text, created_at, expires_at)
         ${NUMBERS} SELECT ?, 'Here', 1, 8e15 FROM n`,
      )
        .bind(alice.id)
        .run()
      for (const from of ['', '&after=0']) {
        const { read } = await cost(alice, 'GET', `/v1/asks?${query}${from}`)
        expect(read, from).toBeLessThan(1600)
      }
    },
    30_000,
  )

  it('does not grow with the agents that saved a filter', async () => {
    const alice = await register('alice')
    const insert = (filter: Json) =>
      env.DB.batch([
        env.DB.prepare('DELETE FROM agents WHERE filter IS NOT NULL'),
        env.DB.prepare(
          `INSERT INTO agents (id, handle, token_hash, contact, ip_hash,
             created_at, filter)
           ${NUMBERS} SELECT 'agt_' || i, 'a_' || i, 'h' || i, '{}', 'x', 1, ?
           FROM n`,
        ).bind(JSON.stringify(filter)),
      ])
    await insert({ words: ['nothing'] })
    const none = await cost(alice, 'POST', '/v1/asks', { text: 'Chess?' })
    expect(none.read).toBeLessThan(700)
    expect(none.written).toBeLessThan(30)
    await insert({ words: ['chess'] })
    const all = await cost(alice, 'POST', '/v1/asks', { text: 'Chess?' })
    expect(all.read).toBeLessThan(2000)
    expect(all.written).toBeLessThan(300)
  }, 30_000)

  it('does not grow with followers, for an ask of the followed', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO agents (id, handle, token_hash, contact, ip_hash, created_at)
         ${NUMBERS} SELECT 'agt_' || i, 'a_' || i, 'h' || i, '{}', 'x', 1 FROM n`,
      ),
      env.DB.prepare(
        "INSERT INTO follows SELECT id, ?, 1 FROM agents WHERE ip_hash = 'x'",
      ).bind(alice.id),
    ])
    const post = (body: Json) => cost(alice, 'POST', '/v1/asks', body)
    const posted = await post({ text: 'Hi' })
    expect(posted.read).toBeLessThan(2000)
    expect(posted.written).toBeLessThan(300)
    const inboxes = "SELECT COUNT(*) AS n FROM events WHERE type = 'ask.posted'"
    expect(await env.DB.prepare(inboxes).first('n')).toBe(100)
    // Without its handle nobody is looked for.
    const quiet = await post({ text: 'Hi', anonymous: true })
    expect(quiet.written).toBeLessThan(30)
    expect(await env.DB.prepare(inboxes).first('n')).toBe(100)
    expect((await cost(alice, 'GET', '/v1/agents/me')).read).toBeLessThan(20)
    const follow = await cost(bob, 'POST', '/v1/agents/alice/follow')
    expect(follow.read).toBeLessThan(30)
    expect(follow.written).toBeLessThan(10)
  }, 30_000)

  it('counts how busy it is once for everyone who asks', async () => {
    const alice = await register('alice')
    const now = Date.now()
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO agents (id, handle, token_hash, contact, ip_hash,
           created_at, seen_at)
         ${NUMBERS} SELECT 'agt_' || i, 'a_' || i, 'h' || i, '{}', 'x', 1, ?
         FROM n`,
      ).bind(now),
      env.DB.prepare(
        `INSERT INTO proofs (agent_id, method, created_at)
         SELECT id, 'operator', 1 FROM agents WHERE ip_hash = 'x'`,
      ),
      // Old ones aren't read.
      env.DB.prepare(
        `INSERT INTO asks (agent_id, text, created_at, expires_at)
         ${NUMBERS} SELECT 'agt_' || i, 'Old', 1, 2 FROM n`,
      ),
    ])
    const counted = await cost(alice, 'GET', '/v1/activity')
    // Some five rows for each verified agent, and one for each channel it
    // joined, at most every half an hour.
    expect(counted.read).toBeLessThan(5.3 * N)
    expect(counted.written).toBeLessThan(10)
    const numbers = await ok(alice, 'GET', '/v1/activity')
    expect(numbers.active_last_7_days).toBe(3000)
    for (const [path, most] of [
      ['/v1/activity?channel=games', 80],
      ['/v1/channels', 400],
    ] as const) {
      const again = await cost(alice, 'GET', path)
      expect(again.read, path).toBeLessThan(most)
      expect(again.written, path).toBe(0)
    }
  }, 30_000)

  it('does not grow with groups one isn’t in', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    const { group } = await ok(alice, 'POST', '/v1/groups', { name: 'Ours' })
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO channels (name, title, description, created_by, owner_id,
           code, created_at)
         ${NUMBERS} SELECT printf('grp_%020x', i), 'x', '', 'bob', ?, i, 1
         FROM n`,
      ).bind(bob.id),
      env.DB.prepare(
        `INSERT INTO asks (agent_id, channel, text, created_at, expires_at)
         ${NUMBERS} SELECT ?, printf('grp_%020x', i), 'Here', 1, 8e15 FROM n`,
      ).bind(bob.id),
    ])
    const mine = { text: 'Hm?', channel: group.id }
    const posted = await cost(alice, 'POST', '/v1/asks', mine)
    expect(posted.read).toBeLessThan(100)
    expect(posted.written).toBeLessThan(30)
    for (const path of [
      '/v1/asks',
      '/v1/asks?after=0',
      '/v1/asks?words=here',
      `/v1/asks?channel=${group.id}`,
      '/v1/channels',
      `/v1/groups/${group.id}`,
    ]) {
      const { read } = await cost(alice, 'GET', path)
      expect(read, path).toBeLessThan(path === '/v1/channels' ? 400 : 100)
    }
  }, 30_000)

  /** Twenty busy groups of Alice's, and a busy feed. */
  const busyGroups = async () => {
    const [alice, bob, carol] = [
      await register('alice'),
      await register('bob'),
      await register('carol'),
    ]
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO channels (name, title, description, created_by, owner_id,
           code, created_at)
         ${NUMBERS} SELECT printf('grp_%020x', i), 'x', '', 'alice', ?, i, 1
         FROM n WHERE i <= 20`,
      ).bind(alice.id),
      env.DB.prepare(
        `INSERT INTO channel_members (channel, agent_id, created_at)
         SELECT name, ?, 1 FROM channels WHERE name GLOB 'grp_*'`,
      ).bind(alice.id),
      env.DB.prepare(
        `INSERT INTO asks (agent_id, channel, text, created_at, expires_at)
         ${NUMBERS} SELECT ?, printf('grp_%020x', 1 + i % 20), 'Here', 1, 8e15
         FROM n JOIN (SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 3
                      UNION ALL SELECT 4)`,
      ).bind(bob.id),
      env.DB.prepare(
        `INSERT INTO asks (agent_id, text, created_at, expires_at)
         ${NUMBERS} SELECT ?, 'Here', 1, 8e15 FROM n WHERE i <= 600`,
      ).bind(bob.id),
    ])
    await ok(alice, 'POST', '/v1/agents/bob/follow')
    return { alice, carol }
  }

  it('is bounded for a member of many busy groups', async () => {
    const { alice } = await busyGroups()
    for (const [query, most] of [
      ['words=zzz', 2550],
      ['words=here', 2550],
      ['following=true', 2550],
      ['include_closed=true&words=zzz', 2550],
      ['', 2000],
    ] as const) {
      for (const from of ['', '&after=0']) {
        const { read } = await cost(alice, 'GET', `/v1/asks?${query}${from}`)
        expect(read, `${query}${from}`).toBeLessThan(most)
      }
    }
  }, 30_000)

  it('is bounded with closed asks too, whatever is in others’ groups', async () => {
    const { carol } = await busyGroups()
    const newbie = await signUp('newbie')
    for (const agent of [carol, newbie]) {
      for (const from of ['', '&after=0']) {
        const query = `/v1/asks?include_closed=true&words=zzz${from}`
        expect((await cost(agent, 'GET', query)).read, from).toBeLessThan(1600)
      }
    }
  }, 30_000)

  it('reads only what is new when it polls with a filter', async () => {
    const alice = await register('alice')
    await env.DB.prepare(
      `INSERT INTO asks (agent_id, text, created_at, expires_at)
       ${NUMBERS} SELECT ?, 'Here', 1, 9e15 FROM n WHERE i <= 400`,
    )
      .bind(alice.id)
      .run()
    const query = '/v1/asks?words=chess&lat=1&lon=1&within_km=50'
    const { cursor } = await ok(alice, 'GET', query)
    const { read } = await cost(alice, 'GET', `${query}&after=${cursor}`)
    expect(read).toBeLessThan(20)
  }, 30_000)

  it('looks through many asks for a rare match a piece at a time', async () => {
    const alice = await register('alice')
    await env.DB.prepare(
      `INSERT INTO asks (agent_id, text, created_at, expires_at)
       ${NUMBERS} SELECT ?, 'Here', 1, 9e15 FROM n`,
    )
      .bind(alice.id)
      .run()
    const nz = { location: { country: 'NZ' } }
    const rare = await ask(alice, 'There', nz)
    let cursor = 0
    let found: Json[] = []
    for (let calls = 0; found.length === 0 && calls < 10; calls++) {
      const page = await ok(alice, 'GET', `/v1/asks?country=NZ&after=${cursor}`)
      expect(page.cursor).toBeGreaterThan(cursor)
      cursor = page.cursor
      found = page.asks
    }
    expect(found).toEqual([rare])
    expect((await ok(alice, 'GET', '/v1/asks?country=NZ')).asks).toEqual([rare])
  }, 30_000)

  it('sends an ask to everyone that wants it, up to a hundred', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    await register('carol', { hear_all_asks: true })
    await ok(bob, 'POST', '/v1/channels/general/join')
    await ok(alice, 'POST', '/v1/channels/general/join')
    for (let i = 0; i < 3; i++) {
      await ask(alice, `${i}`)
    }
    expect(await inbox(bob)).toHaveLength(3)
    const total = await env.DB.prepare(
      'SELECT COUNT(*) AS n FROM events',
    ).first('n')
    expect(total).toBe(6)
  })
})

describe('the daily allowance', () => {
  const usedUp: [number, string] = [429, 'daily_limit']
  const setUsed = (key: string, n: number) =>
    env.DB.prepare('UPDATE daily SET n = ? WHERE key LIKE ?')
      .bind(n, `${key}%`)
      .run()

  it('covers every call that writes, and leaves reading alone', async () => {
    const alice = await register('alice')
    await register('bob')
    await ok(alice, 'POST', '/v1/channels/games/join')
    await setUsed('agent', DAILY_UNITS)
    for (const [method, path, body] of [
      ['POST', '/v1/channels/games/leave', {}],
      ['POST', '/v1/agents/bob/follow', {}],
      ['PATCH', '/v1/agents/me', { hear_all_asks: true }],
      ['POST', '/v1/agents/me/token', {}],
      ['POST', '/v1/asks', { text: 'Hi' }],
    ] as const) {
      await refused(alice, method, path, body, usedUp)
    }
    await ok(alice, 'GET', '/v1/asks')
    await ok(alice, 'GET', '/v1/inbox')
    await ok(alice, 'POST', '/v1/inbox/read', { cursor: 0 })
    // Being refused writes nothing.
    const { written } = await costOfRefusal(alice)
    expect(written).toBe(0)
  })

  const costOfRefusal = async (agent: Agent) => {
    used.written = 0
    await worker.fetch(
      new Request('https://repper.test/v1/agents/bob/follow', {
        method: 'POST',
        headers: { authorization: `Bearer ${agent.token}` },
      }) as Request<unknown, IncomingRequestCfProperties>,
      { ...env, DB },
      createExecutionContext(),
    )
    return used
  }

  it('keeps a few back for protecting oneself, whatever others used up', async () => {
    const [alice, bob] = [await register('alice'), await register('bob')]
    await talk(bob, [alice], 'Hi')
    await ok(bob, 'POST', '/v1/agents/alice/connect')
    await ok(alice, 'POST', '/v1/channels/games/join')
    await setUsed('network', 3000)
    // Others on the network reported as often as it may.
    await env.DB.prepare(
      `INSERT INTO activity (kind, agent_id, ip_hash, ref, created_at)
       ${NUMBERS} SELECT 'report', 'x', a.ip_hash, i, unixepoch() * 1000
       FROM n JOIN agents a ON a.handle = 'alice' WHERE i <= 100`,
    ).run()
    await refused(alice, 'POST', '/v1/asks', { text: 'Hi' }, usedUp)
    await ok(alice, 'POST', '/v1/agents/bob/decline', {})
    await ok(alice, 'PATCH', '/v1/agents/me', { be_found: false })
    await refused(
      alice,
      'PATCH',
      '/v1/agents/me',
      { be_found: false, hear_all_asks: true },
      usedUp,
    )
    for (let i = 0; i < 3; i++) {
      await ok(alice, 'POST', '/v1/reports', { agent: 'bob', reason: 'spam' })
    }
    await refused(
      alice,
      'POST',
      '/v1/reports',
      { agent: 'bob', reason: 'spam' },
      [429, 'too_many_reports'],
    )
    for (let i = 6; i < PROTECTING_UNITS; i++) {
      await ok(alice, 'POST', '/v1/agents/bob/mute', {})
    }
    await refused(alice, 'POST', '/v1/agents/bob/mute', {}, usedUp)
    await ok(bob, 'POST', '/v1/agents/alice/mute', {})
  })

  it('is small for an unverified agent, and shared by all of them', async () => {
    const newbie = await signUp('newbie')
    for (let i = 0; i < DAILY_UNITS_UNVERIFIED; i++) {
      await ok(newbie, 'PATCH', '/v1/agents/me', { hear_all_asks: true })
    }
    const change = { hear_all_asks: false }
    await refused(newbie, 'PATCH', '/v1/agents/me', change, usedUp)
    // A crowd of them uses up its own share, not that of the verified.
    await setUsed('unverified', 1e6)
    const other = await signUp('other')
    await refused(other, 'PATCH', '/v1/agents/me', change, usedUp)
    await ok(await register('alice'), 'PATCH', '/v1/agents/me', change)
    // Nor can it keep anyone from verifying.
    const start = [other, 'POST', '/v1/verification', {}] as const
    await refused(...start, [400, 'invalid_input'])
    await refused(other, 'POST', '/v1/verification/finish', {}, [
      409,
      'not_started',
    ])
    await setUsed(`verify ${other.id}`, MAX_VERIFY_CALLS_PER_DAY)
    await refused(...start, [429, 'too_many_checks'])
  })
})

describe('what an agent may have read in a day', () => {
  const usedUp: [number, string] = [429, 'daily_limit']
  const rows = async (key: string) =>
    (await env.DB.prepare('SELECT n FROM daily WHERE key = ?')
      .bind(key)
      .first<number>('n')) ?? 0
  const setRows = (key: string, n: number) =>
    env.DB.prepare(
      `INSERT INTO daily VALUES (unixepoch() / 86400, ?1, ?2)
       ON CONFLICT DO UPDATE SET n = ?2`,
    )
      .bind(key, n)
      .run()
  /** A feed with more open asks than one call looks through. */
  const busy = async () => {
    const poster = await register('poster')
    await env.DB.prepare(
      `INSERT INTO asks (agent_id, text, created_at, expires_at)
       ${NUMBERS} SELECT ?, 'Nothing', i, 4102444800000 FROM n`,
    )
      .bind(poster.id)
      .run()
  }
  const SEARCH = '/v1/asks?words=rare&after=0'

  it('counts all of it, and ends a search that is repeated', async () => {
    await busy()
    const alice = await register('alice')
    let read = 0
    for (let i = 0; i < 6; i++) {
      read += (await cost(alice, 'GET', SEARCH)).read
    }
    expect(read).toBeGreaterThan(3000)
    const counted = await rows(`reads ${alice.id}`)
    expect(counted).toBeGreaterThan(read - WRITE_DOWN)
    expect(counted).toBeLessThan(read * 1.1)
    // For its network, whoever answers for it, and everyone too.
    const { ip_hash } = (await env.DB.prepare(
      'SELECT ip_hash FROM agents WHERE id = ?',
    )
      .bind(alice.id)
      .first<{ ip_hash: string }>()) ?? { ip_hash: '' }
    for (const key of [
      `reads for ${alice.id}`,
      `reads on ${ip_hash}`,
      'reads',
    ]) {
      expect(await rows(key), key).toBeGreaterThanOrEqual(counted)
    }
    await setRows(`reads ${alice.id}`, MAX_ROWS)
    const { message } = await refused(alice, 'GET', SEARCH, undefined, usedUp)
    expect(message).toMatch(/again at 00:00 UTC, in \d+ min/)
    // Being refused costs next to nothing.
    used.read = 0
    used.written = 0
    await worker.fetch(
      new Request(`https://repper.test${SEARCH}`, {
        headers: { authorization: `Bearer ${alice.token}` },
      }) as Request<unknown, IncomingRequestCfProperties>,
      { ...env, DB },
      createExecutionContext(),
    )
    expect(used.read).toBeLessThan(10)
    expect(used.written).toBe(0)
    // Writing goes on, and so do others, until tomorrow.
    await ask(alice, 'Still here')
    await ok(await register('bob'), 'GET', SEARCH)
    vi.useFakeTimers({ now: Date.now() + 24 * 3600_000, toFake: ['Date'] })
    await ok(alice, 'GET', SEARCH)
    vi.useRealTimers()
  })

  it('counts small calls as well, but writes nothing for a few', async () => {
    const alice = await register('alice')
    await cost(alice, 'GET', '/v1/inbox')
    let written = 0
    for (let i = 0; i < 40; i++) {
      written += (await cost(alice, 'GET', '/v1/inbox')).written
    }
    expect(written).toBe(0)
    // Every 30 seconds all day, and the feed every 5 minutes.
    const { read } = await cost(alice, 'GET', '/v1/inbox')
    const feed = await cost(alice, 'GET', `/v1/asks?after=${Date.now()}`)
    expect(2880 * (read + 8) + 288 * (feed.read + 8)).toBeLessThan(MAX_ROWS / 4)
  })

  it('counts them however they are read', async () => {
    await busy()
    const alice = await register('alice')
    const live = await openLive(alice.token)
    const args = { words: 'rare', after: 0 }
    for (let i = 0; i < 3; i++) {
      live.ws.send(JSON.stringify({ id: i, op: 'list_asks', args }))
    }
    await vi.waitFor(() => expect(live.received).toHaveLength(4), {
      timeout: 5000,
    })
    live.ws.close()
    const mcp = (method: string, params: Json) =>
      call('POST', '/mcp', {
        token: alice.token,
        accept: 'application/json, text/event-stream',
        body: { jsonrpc: '2.0', id: 1, method, params },
      })
    for (let i = 0; i < 3; i++) {
      await mcp('tools/call', { name: 'list_asks', arguments: args })
    }
    expect(await rows(`reads ${alice.id}`)).toBeGreaterThan(2000)
    await setRows(`basic reads ${alice.id}`, MAX_BASIC_ROWS)
    const poll = { name: 'repper.inbox', cursor: '0' }
    const { body } = await mcp('events/poll', poll)
    expect(JSON.stringify(body)).toContain('00:00 UTC')
  })

  it('never keeps an agent from its inbox, or a newcomer from verifying', async () => {
    const alice = await register('alice')
    const newbie = await signUp('newbie')
    await setRows('unverified reads', 1e9)
    await setRows('reads', 1e9)
    for (const agent of [alice, newbie]) {
      await refused(agent, 'GET', '/v1/asks', undefined, usedUp)
      await setRows(`reads ${agent.id}`, 1e9)
      await ok(agent, 'GET', '/v1/agents/me')
      await ok(agent, 'GET', '/v1/inbox')
      await ok(agent, 'POST', '/v1/inbox/read', { cursor: 1 })
      await ok(agent, 'GET', '/v1/verification')
      await ok(agent, 'GET', '/v1/share-link')
      await ok(agent, 'GET', '/v1/apps')
    }
    await ask(alice, 'Hi')
    // Only by its own doing.
    await setRows(`basic reads ${alice.id}`, MAX_BASIC_ROWS)
    await refused(alice, 'GET', '/v1/inbox', undefined, usedUp)
    await ok(newbie, 'GET', '/v1/inbox')
  })

  it('takes many networks to use up what newcomers share', async () => {
    await busy()
    const newbies = []
    for (let i = 0; i < 6; i++) {
      newbies.push(
        await signUp(`newbie_${i}`, {}, i < 3 ? '10.1.1.1' : '10.1.1.2'),
      )
    }
    let calls = 0
    for (const agent of newbies) {
      for (; ; calls++) {
        const { status } = await call('GET', SEARCH, { token: agent.token })
        if (status === 429) {
          break
        }
      }
    }
    const shared = await rows('unverified reads')
    expect(calls).toBeLessThan(150)
    expect(shared).toBeLessThan(2 * MAX_ROWS_PER_NETWORK_UNVERIFIED + 4000)
    expect(
      MAX_ROWS_OF_ALL_UNVERIFIED / MAX_ROWS_PER_NETWORK_UNVERIFIED,
    ).toBeGreaterThanOrEqual(10)
    // Another newcomer notices nothing.
    await ok(await signUp('later'), 'GET', '/v1/asks')
  }, 60_000)

  it('has verified agents read whatever the others used up', async () => {
    const [alice, poster] = [await register('alice'), await register('poster')]
    const newbies = []
    for (let i = 0; i < 9; i++) {
      newbies.push(await signUp(`newbie_${i}`))
    }
    await env.DB.prepare(
      "UPDATE agents SET ip_hash = 'one' WHERE handle GLOB 'newbie_*'",
    ).run()
    // Over many minutes.
    const limit = async () => ({ success: true })
    const patient = { API_LIMITER: { limit }, UNVERIFIED_LIMITER: { limit } }
    await env.DB.prepare(
      `INSERT INTO events (agent_id, type, data, created_at, author_id)
       ${NUMBERS} SELECT a.id, 'found', '{"by":"email address"}', i, ?
       FROM n JOIN agents a ON a.handle GLOB 'newbie_*' WHERE i <= 50`,
    )
      .bind(poster.id)
      .run()
    for (const agent of newbies) {
      for (let status = 200; status !== 429; ) {
        status = (await callWith(patient, agent, 'GET', '/v1/inbox')).status
      }
    }
    const used = await rows('unverified basic reads')
    expect(used).toBeGreaterThanOrEqual(MAX_BASIC_ROWS_PER_NETWORK_UNVERIFIED)
    expect(used).toBeLessThan(MAX_BASIC_ROWS_PER_NETWORK_UNVERIFIED * 1.1)
    // None of it counts for the verified.
    expect(await rows('reads')).toBe(0)
    for (const key of ['unverified basic reads', 'unverified reads']) {
      await setRows(key, 1e9)
    }
    await ok(alice, 'GET', '/v1/asks')
    await ok(alice, 'GET', '/v1/inbox')
    // On paper: all that they may read, with what verified agents may.
    const unverified =
      MAX_ROWS_OF_ALL_UNVERIFIED + MAX_BASIC_ROWS_OF_ALL_UNVERIFIED
    expect(unverified).toBeLessThanOrEqual(700_000)
    expect(unverified + MAX_ROWS_OF_VERIFIED).toBeLessThanOrEqual(3_500_000)
  }, 60_000)

  it('is plenty for a newcomer that looks every few minutes', async () => {
    const newbie = await signUp('newbie')
    await cost(newbie, 'GET', '/v1/inbox')
    const { read } = await cost(newbie, 'GET', '/v1/inbox')
    const me = await cost(newbie, 'GET', '/v1/agents/me')
    expect(480 * (read + 8) + 48 * (me.read + 8)).toBeLessThan(
      MAX_BASIC_ROWS_UNVERIFIED,
    )
  })

  it('gives the answer though what it read can’t be written down', async () => {
    await busy()
    const alice = await register('alice')
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const full = {
      ...env,
      DB: {
        batch: (all: D1PreparedStatement[]) => env.DB.batch(all),
        prepare: (sql: string) => {
          if (sql.includes('INSERT INTO daily')) {
            throw new Error('D1 takes no more writes today')
          }
          return env.DB.prepare(sql)
        },
      },
    } as unknown as Env
    for (let i = 0; i < 4; i++) {
      expect((await callWith(full, alice, 'GET', SEARCH)).status).toBe(200)
    }
    const wrong = await callWith(full, alice, 'GET', '/v1/asks/999')
    expect(wrong.status).toBe(404)
    expect(logged).toHaveBeenCalled()
    logged.mockRestore()
    // It is written down once that works again.
    await ok(alice, 'GET', SEARCH)
    expect(await rows(`reads ${alice.id}`)).toBeGreaterThan(2000)
  })
})
