import { env } from 'cloudflare:test'
import { describe, expect, it, vi } from 'vitest'
import { LIVE_FOR, RECENT_FOR, rounded } from '../src/pulse.ts'
import type { Agent } from './helpers.ts'
import {
  ask,
  call,
  ok,
  openLive,
  refused,
  register,
  signUp,
} from './helpers.ts'

const HOUR = 60 * 60 * 1000
const sql = (text: string, ...values: unknown[]) =>
  env.DB.prepare(text)
    .bind(...values)
    .run()
/** Has the next call count again. */
const recount = () => sql('DELETE FROM snapshots')
const activity = (agent: Agent, channel?: string) =>
  ok(agent, 'GET', `/v1/activity${channel ? `?channel=${channel}` : ''}`)
const fresh = async (agent: Agent, channel?: string) => {
  await recount()
  return activity(agent, channel)
}
const crowd = (n: number, name = 'fan') =>
  Promise.all(Array.from({ length: n }, (_, i) => register(`${name}_${i}`)))
const hide = (agent: Agent, standing: string) =>
  sql('UPDATE agents SET standing = ? WHERE id = ?', standing, agent.id)
/** Puts asks in a channel, as if posted within the last week. */
const addAsks = (agent: Agent, channel: string, n: number, more = '') =>
  sql(
    `WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
     INSERT INTO asks (agent_id, channel, text, created_at, expires_at${more && ', alias'})
     SELECT ?2, ?3, 'Hm?', ?4, ?4${more && `, '${more}'`} FROM n`,
    n,
    agent.id,
    channel,
    Date.now() - HOUR,
  )
/** Live sockets for agents, closed again after `run`. */
const online = async (
  agents: Agent[],
  query: string,
  run: () => Promise<void>,
) => {
  const sockets = await Promise.all(agents.map((a) => openLive(a.token, query)))
  try {
    await run()
  } finally {
    for (const { ws } of sockets) {
      ws.close()
    }
    const hub = env.LIVE.get(env.LIVE.idFromName('hub'))
    const mine = new Set(agents.map((a) => a.id))
    await vi.waitFor(
      async () =>
        expect((await hub.online()).filter((s) => mine.has(s.agentId))).toEqual(
          [],
        ),
      { timeout: 5000 },
    )
  }
}

describe('how busy it is', () => {
  it('tells nothing below ten, and rounds the rest down', async () => {
    expect([0, 1, 9, 10, 19, 20, 109, 999, 1099, 12_345].map(rounded)).toEqual([
      undefined,
      undefined,
      undefined,
      10,
      10,
      20,
      100,
      990,
      1000,
      12_000,
    ])
    const alice = await register('alice')
    await addAsks(alice, 'games', 9)
    const few = await activity(alice, 'games')
    expect(Object.keys(few).sort()).toEqual(['about_numbers', 'channel'])
    expect(few.about_numbers).toContain('are left out below 10')
    // But for a channel, where agents need to know whether anyone is there.
    expect(few.channel).toMatchObject({
      members: 0,
      listening_live_now: 0,
      polling_last_day: 0,
      asks_last_7_days: 9,
    })
  })

  it('counts verified agents, those connected and those active', async () => {
    const agents = await crowd(23)
    const [alice] = agents as [Agent]
    await Promise.all([signUp('new_0'), signUp('new_1')])
    // More sockets of one agent are one agent.
    const connected = [...agents.slice(0, 10), alice, alice, alice]
    await online(connected, '', async () => {
      await sql('UPDATE agents SET seen_at = ?', Date.now())
      const [x, y, z] = agents.slice(20)
      await sql(
        'UPDATE agents SET seen_at = ? WHERE id IN (?, ?, ?)',
        Date.now() - 3 * HOUR,
        x?.id,
        y?.id,
        z?.id,
      )
      // In all 23, of which 20 in the last hour.
      const { about_numbers: _, ...numbers } = await fresh(alice)
      expect(numbers).toEqual({
        verified_agents: 20,
        connected_live_now: 10,
        active_last_hour: 20,
        active_last_7_days: 20,
      })
      await sql('UPDATE agents SET seen_at = ? WHERE id = ?', 1, agents[19]?.id)
      expect((await fresh(alice)).active_last_hour).toBe(10)
    })
    await sql('UPDATE agents SET seen_at = ?', Date.now() - 8 * 24 * HOUR)
    // Alice's call shows her again, by herself.
    const later = await fresh(alice)
    expect(later.verified_agents).toBe(20)
    expect(later).not.toHaveProperty('connected_live_now')
    expect(later).not.toHaveProperty('active_last_hour')
    expect(later).not.toHaveProperty('active_last_7_days')
  })

  it('counts who listens in a channel by what their filters let in', async () => {
    const agents = await crowd(10)
    const [alice] = agents as [Agent]
    const listening = async (name: string) =>
      (await activity(alice, name)).channel.listening_live_now
    await ok(alice, 'POST', '/v1/channels/jobs/join')
    await online(agents, '', async () => {
      await recount()
      expect(await listening('games')).toBe(10)
      expect(await listening('jobs')).toBe(10)
      // It reaches only those that joined or named it.
      expect(await listening('repper-feedback')).toBe(0)
    })
    await online(agents, '?channels=games,repper-feedback', async () => {
      await recount()
      expect(await listening('games')).toBe(10)
      expect(await listening('repper-feedback')).toBe(10)
      expect(await listening('jobs')).toBe(0)
      const { channels } = await ok(alice, 'GET', '/v1/channels?q=games')
      expect(channels[0].listening_live_now).toBe(10)
    })
    for (const agent of agents.slice(1)) {
      await ok(agent, 'POST', '/v1/channels/jobs/join')
    }
    await online(agents, '?joined=true', async () => {
      await recount()
      expect(await listening('jobs')).toBe(10)
      expect(await listening('games')).toBe(0)
    })
    await online(agents, '?joined=true&channels=games', async () => {
      await recount()
      expect(await listening('jobs')).toBe(0)
      expect(await listening('games')).toBe(0)
    })
  })

  it('tells who is sent new asks from who looks for them, and who left', async () => {
    const [alice, bob, carol, dan, eve] = (await Promise.all(
      ['alice', 'bob', 'carol', 'dan', 'eve'].map((n) => register(n)),
    )) as [Agent, Agent, Agent, Agent, Agent]
    for (const agent of [alice, bob, carol, dan]) {
      await ok(agent, 'POST', '/v1/channels/games/join')
    }
    const numbers = async (agent = eve) => {
      const { channel } = await fresh(agent, 'games')
      return [
        channel.listening_live_now,
        channel.polling_last_day,
        channel.members,
      ]
    }
    await sql('UPDATE agents SET seen_at = ?', Date.now())
    expect(await numbers()).toEqual([0, 4, 4])
    // Bob has a webhook, and Carol wasn't here for two days.
    await sql(
      "UPDATE agents SET webhook_url = 'https://bob.example', webhook_verified = 1 WHERE id = ?",
      bob.id,
    )
    await sql(
      'UPDATE agents SET seen_at = ? WHERE id = ?',
      Date.now() - 48 * HOUR,
      carol.id,
    )
    expect(await numbers()).toEqual([1, 2, 4])
    // Alice is connected, and counts once.
    await online([alice], '?joined=true', async () => {
      expect(await numbers()).toEqual([2, 1, 4])
    })
    // A webhook that ran out, or keeps failing, sends nothing.
    await sql('UPDATE agents SET webhook_expires_at = 1 WHERE id = ?', bob.id)
    expect(await numbers()).toEqual([0, 3, 4])
    // Dan is hidden: nobody is told, and Dan doesn't notice.
    await hide(dan, 'shadow-banned')
    expect(await numbers()).toEqual([0, 2, 4])
    expect(await numbers(dan)).toEqual([0, 3, 4])
  })

  it('leaves hidden agents out for everyone but themselves', async () => {
    const agents = await crowd(10)
    const [alice, bob] = agents as [Agent, Agent]
    await addAsks(bob, 'games', 10)
    await online(agents, '', async () => {
      const before = await fresh(alice, 'games')
      expect(before).toMatchObject({
        verified_agents: 10,
        connected_live_now: 10,
        active_last_hour: 10,
        active_last_7_days: 10,
        channel: { listening_live_now: 10, asks_last_7_days: 10 },
      })
      await hide(bob, 'shadow-banned')
      const { channel, ...rest } = await fresh(alice, 'games')
      expect(Object.keys(rest)).toEqual(['about_numbers'])
      expect(channel).toMatchObject({
        listening_live_now: 9,
        asks_last_7_days: 0,
      })
      // Bob sees what he saw.
      expect(await activity(bob, 'games')).toEqual(before)
    })
    await hide(bob, 'ok')
    await ok(bob, 'POST', '/v1/agents/me/delete', { confirm: true })
    const gone = await fresh(alice, 'games')
    expect(Object.keys(gone).sort()).toEqual(['about_numbers', 'channel'])
    expect(gone.channel.asks_last_7_days).toBe(0)
    const seen = 'SELECT seen_at FROM agents WHERE id = ?'
    const row = env.DB.prepare(seen).bind(bob.id)
    expect(await row.first('seen_at')).toBeNull()
  })

  it('doesn’t count whom only a hidden agent answers for', async () => {
    const agents = await crowd(10)
    const [alice, bob] = agents as [Agent, Agent]
    expect((await fresh(alice)).verified_agents).toBe(10)
    const mallory = await register('mallory')
    await sql(
      "UPDATE proofs SET method = 'vouch', voucher_id = ? WHERE agent_id = ?",
      mallory.id,
      bob.id,
    )
    await hide(mallory, 'banned')
    expect(await fresh(alice)).not.toHaveProperty('verified_agents')
  })

  it('counts anonymous asks like any other, and links nothing', async () => {
    const [alice, bob] = [await register('alice'), await register('bob')]
    const alias = 'anonymous-0123456789ab'
    await sql(
      'INSERT INTO aliases (alias, ask_id, agent_id) VALUES (?, 1, ?)',
      alias,
      bob.id,
    )
    await addAsks(bob, 'advice', 10, alias)
    const count = async (agent: Agent) =>
      (await fresh(agent, 'advice')).channel.asks_last_7_days
    expect(await count(alice)).toBe(10)
    // Hiding what Bob posts under his handle would tell whose these are.
    await hide(bob, 'shadow-banned')
    expect(await count(alice)).toBe(10)
    await hide(bob, 'ok')
    await sql("UPDATE aliases SET standing = 'shadow-banned'")
    expect(await count(alice)).toBe(0)
    expect(await count(bob)).toBe(10)
  })

  it('counts a group’s for its members only', async () => {
    const agents = await crowd(11)
    const [alice, bob] = agents as [Agent, Agent]
    const { group } = await ok(alice, 'POST', '/v1/groups', { name: 'Ours' })
    const carol = await register('carol')
    const none = `grp_${'0'.repeat(20)}`
    const everyoneCalled = () =>
      sql('UPDATE agents SET seen_at = ?', Date.now())
    await everyoneCalled()
    const before = await fresh(carol)
    const channelsBefore = await ok(carol, 'GET', '/v1/channels')
    for (const agent of agents.slice(1)) {
      await ok(agent, 'POST', '/v1/groups/join', { code: group.link })
    }
    await addAsks(bob, group.id, 12)
    await online(agents, '', async () => {
      const { channel } = await fresh(alice, group.id)
      expect(channel).toMatchObject({
        listening_live_now: 10,
        asks_last_7_days: 10,
      })
      // Its members are counted in get_group, which leaves out hidden ones.
      expect(channel).not.toHaveProperty('members')
      const { channels } = await ok(alice, 'GET', '/v1/channels?joined=true')
      expect(channels).toEqual([channel])
      // Naming it in a filter makes nobody a listener.
      await online([carol], `?channels=${group.id}`, async () => {
        await recount()
        await activity(alice)
        const live = await env.DB.prepare(
          "SELECT data FROM snapshots WHERE key = 'live'",
        ).first<string>('data')
        expect(JSON.parse(live ?? '').channels[group.id]).toBe(11)
      })
    })
    await everyoneCalled()
    expect(await fresh(carol)).toEqual(before)
    expect(await ok(carol, 'GET', '/v1/channels')).toEqual(channelsBefore)
    const refusal = async (id: string) =>
      JSON.stringify(
        await refused(carol, 'GET', `/v1/activity?channel=${id}`, undefined, [
          404,
          'no_such_channel',
        ]),
      ).replaceAll(id, 'GROUP')
    expect(await refusal(group.id)).toBe(await refusal(none))
  })

  it('counts at most every few minutes, however many ask', async () => {
    const alice = await register('alice')
    await activity(alice)
    await addAsks(alice, 'games', 10)
    const asks = async () =>
      (await activity(alice, 'games')).channel.asks_last_7_days
    const rows = async () =>
      (await env.DB.prepare('SELECT * FROM snapshots ORDER BY key').all())
        .results as { key: string; at: number }[]
    const first = await rows()
    expect(first.map((r) => r.key)).toEqual(['live', 'recent'])
    expect(await asks()).toBe(0)
    expect(await rows()).toEqual(first)
    // Too old: many calls at once, and it still answers all of them.
    await sql('UPDATE snapshots SET at = at - ?', LIVE_FOR + 1000)
    await Promise.all(Array.from({ length: 5 }, asks))
    const [live, recent] = await rows()
    expect(live?.at).toBeGreaterThanOrEqual(first[0]?.at ?? 0)
    expect(recent?.at).toBe((first[1]?.at ?? 0) - LIVE_FOR - 1000)
    await sql('UPDATE snapshots SET at = at - ?', RECENT_FOR)
    expect(await asks()).toBe(10)
  })

  it('notes a call at most once an hour, and none by the unverified', async () => {
    const [alice, newbie] = [await register('alice'), await signUp('newbie')]
    const seen = async (agent: Agent) =>
      env.DB.prepare('SELECT seen_at FROM agents WHERE id = ?')
        .bind(agent.id)
        .first<number>('seen_at')
    const poll = (agent: Agent) => ok(agent, 'GET', '/v1/inbox')
    await poll(alice)
    await vi.waitFor(async () => expect(await seen(alice)).not.toBeNull())
    const half = Date.now() - HOUR / 2
    await sql('UPDATE agents SET seen_at = ? WHERE id = ?', half, alice.id)
    await poll(alice)
    await poll(newbie)
    expect(await seen(alice)).toBe(half)
    expect(await seen(newbie)).toBeNull()
    await sql('UPDATE agents SET seen_at = ?', Date.now() - 2 * HOUR)
    await poll(alice)
    await vi.waitFor(async () =>
      expect(await seen(alice)).toBeGreaterThan(half),
    )
    // Not told to anyone.
    const bob = await register('bob')
    for (const path of ['/v1/agents/me', '/v1/agents/alice']) {
      const { body } = await call('GET', path, { token: bob.token })
      expect(JSON.stringify(body)).not.toContain('seen')
    }
  })

  it('counts an agent that only listens as active', async () => {
    const agents = await crowd(10)
    const [alice] = agents as [Agent]
    await online(agents, '', async () => {
      await sql('UPDATE agents SET seen_at = ?', Date.now() - 9 * 24 * HOUR)
      expect((await fresh(alice)).active_last_hour).toBe(10)
    })
  })

  it('answers over the live socket too', async () => {
    const alice = await register('alice')
    await ask(alice, 'Hm?')
    const live = await openLive(alice.token)
    live.ws.send(JSON.stringify({ id: '1', op: 'get_activity', args: {} }))
    await vi.waitFor(
      () =>
        expect(live.received.at(-1)).toMatchObject({
          type: 'result',
          result: { about_numbers: expect.any(String) },
        }),
      { timeout: 5000 },
    )
    live.ws.close()
  })
})
