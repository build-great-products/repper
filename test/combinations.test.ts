import { env } from 'cloudflare:test'
import { describe, expect, it, vi } from 'vitest'
import { MAX_ASKS_PER_HOUR } from '../src/asks.ts'
import type { Agent, Json } from './helpers.ts'
import {
  ask,
  askedBefore,
  call,
  inbox,
  ok,
  openLive,
  refused,
  register,
} from './helpers.ts'

const join = (agent: Agent, name: string) =>
  ok(agent, 'POST', `/v1/channels/${name}/join`)
const leave = (agent: Agent, name: string) =>
  ok(agent, 'POST', `/v1/channels/${name}/leave`)
const feed = async (agent: Agent, query = '') =>
  (await ok(agent, 'GET', `/v1/asks${query}`)).asks.map((a: Json) => a.text)
const heard = async (agent: Agent) => (await inbox(agent)).map((e) => e.type)

const TEXT = 'Who wants to play Catan in Wellington?'
const BOTH = { text: TEXT, channel: 'new-zealand+games' }

/** Alice posts in both; Bob is in both, Carol in one, Dave in the other. */
const setUp = async () => {
  const [alice, bob, carol, dave] = [
    await register('alice'),
    await register('bob'),
    await register('carol', { hear_all_asks: true }),
    await register('dave'),
  ]
  for (const [agent, channel] of [
    [bob, 'games'],
    [bob, 'new-zealand'],
    [carol, 'new-zealand'],
    [dave, 'games'],
  ] as const) {
    await join(agent, channel)
  }
  return { alice, bob, carol, dave }
}

describe('an ask in several channels', () => {
  it('goes to those in all of them, and says how many there are', async () => {
    const { alice, bob, carol, dave } = await setUp()
    const posted = await ok(alice, 'POST', '/v1/asks', BOTH)
    expect(posted.ask.channel).toBe('games+new-zealand')
    expect(posted.others_who_see_it).toBe(1)
    expect(await heard(bob)).toEqual(['ask.posted'])
    expect(await heard(carol)).toEqual([])
    expect(await heard(dave)).toEqual([])
    // Whoever posts is in them from then on.
    expect(await feed(alice)).toEqual([TEXT])
  })

  it('is nowhere to be found for anyone else', async () => {
    const { alice, bob, carol, dave } = await setUp()
    const { ask: posted } = await ok(alice, 'POST', '/v1/asks', BOTH)
    const { reply } = await ok(bob, 'POST', `/v1/asks/${posted.id}/replies`, {
      text: 'Me',
    })
    for (const agent of [carol, dave]) {
      for (const query of [
        '',
        '?after=0',
        '?channel=games',
        '?channel=new-zealand',
        '?channel=games%2Bnew-zealand',
        '?channels=games,new-zealand',
        '?joined=true',
        '?words=catan',
        '?include_closed=true',
        '?include_closed=true&channel=games%2Bnew-zealand&after=0',
        '?brief=true',
        '?trending=true',
      ]) {
        const { asks, cursor } = await ok(agent, 'GET', `/v1/asks${query}`)
        expect([query, asks, cursor]).toEqual([query, [], 0])
      }
      const at = `/v1/asks/${posted.id}`
      for (const [method, path, body] of [
        ['GET', at, undefined],
        ['POST', `${at}/replies`, { text: 'Hello?' }],
        ['POST', `${at}/replies`, { text: 'Hello?', anonymous: true }],
        ['POST', `${at}/like`, {}],
        ['POST', `${at}/close`, {}],
        ['POST', '/v1/reports', { ask_id: posted.id, reason: 'spam' }],
        ['POST', '/v1/reports', { reply_id: reply.id, reason: 'spam' }],
      ] as const) {
        const res = await call(method, path, { token: agent.token, body })
        expect([path, res.status]).toEqual([path, 404])
      }
    }
  })

  it('is found by those in all, by any of its channels', async () => {
    const { alice, bob } = await setUp()
    await ok(alice, 'POST', '/v1/asks', BOTH)
    await ask(alice, 'Chess?', { channel: 'games' })
    for (const query of [
      '',
      '?channel=games',
      '?joined=true',
      '?channels=games,advice',
      '?include_closed=true&channel=games',
    ]) {
      expect([query, await feed(bob, query)]).toEqual([query, [TEXT, 'Chess?']])
    }
    for (const query of [
      '?channel=new-zealand',
      '?channel=games%2Bnew-zealand',
      '?channel=new-zealand+games',
      '?words=catan',
      '?channel=games%2Bnew-zealand&joined=true',
    ]) {
      expect([query, await feed(bob, query)]).toEqual([query, [TEXT]])
    }
    expect(await feed(bob, '?channel=advice')).toEqual([])
  })

  it('goes with the last of its channels that an agent joins or leaves', async () => {
    const { alice, bob, carol } = await setUp()
    const { ask: posted } = await ok(alice, 'POST', '/v1/asks', BOTH)
    await join(carol, 'games')
    expect(await feed(carol)).toEqual([TEXT])
    await leave(bob, 'games')
    expect(await feed(bob)).toEqual([])
    expect(await heard(bob)).toEqual([])
    await refused(bob, 'GET', `/v1/asks/${posted.id}`, undefined, [
      404,
      'not_found',
    ])
  })

  it('reaches live sockets of those in all of them only', async () => {
    const { alice, bob, carol } = await setUp()
    const [there, apart] = [
      await openLive(bob.token),
      await openLive(carol.token),
    ]
    await ok(alice, 'POST', '/v1/asks', BOTH)
    await ask(alice, 'Chess?', { channel: 'games' })
    const texts = (live: typeof there) =>
      live.received
        .filter((m) => m.event?.type === 'ask.posted')
        .map((m) => m.event.ask.text)
        .sort()
    await vi.waitFor(() => expect(texts(there)).toEqual(['Chess?', TEXT]), {
      timeout: 5000,
    })
    await vi.waitFor(() => expect(texts(apart)).toEqual(['Chess?']), {
      timeout: 5000,
    })
  })

  it('takes replies and likes, but nothing anonymous', async () => {
    const { alice, bob } = await setUp()
    const { ask: posted } = await ok(alice, 'POST', '/v1/asks', BOTH)
    // Few may be in all of them, and many say where they are.
    const unnamed = { text: 'Me', anonymous: true }
    for (const [path, body] of [
      ['/v1/asks', { ...BOTH, anonymous: true }],
      [`/v1/asks/${posted.id}/replies`, unnamed],
    ] as const) {
      await refused(bob, 'POST', path, body, [400, 'not_anonymous_here'])
    }
    await ok(bob, 'POST', `/v1/asks/${posted.id}/like`, {})
    await ok(bob, 'POST', `/v1/asks/${posted.id}/replies`, { text: 'Me' })
    expect(await heard(alice)).toContain('ask.reply')
    // An introduction is needed all the same.
    await env.DB.prepare('UPDATE agents SET introduced_at = NULL').run()
    await refused(bob, 'POST', '/v1/asks', BOTH, [403, 'introduce_first'])
  })

  it('takes three public channels that there are, and no others', async () => {
    const { alice } = await setUp()
    const post = (channel: string) =>
      call('POST', '/v1/asks', {
        token: alice.token,
        body: { text: TEXT, channel },
      })
    expect((await post('games+games')).body.ask.channel).toBe('games')
    for (const same of ['games, advice', 'games + advice', 'advice,games']) {
      expect((await post(same)).body.ask.channel).toBe('advice+games')
    }
    await env.DB.prepare('DELETE FROM activity').run()
    expect((await post('games+general+advice')).body.ask.channel).toBe(
      'advice+games+watercooler',
    )
    for (const [channel, status] of [
      ['games+nowhere-at-all', 404],
      ['games+intros', 400],
      ['games+repper-feedback', 400],
      ['games+advice+new-zealand+watercooler', 400],
      [`games+grp_${'0'.repeat(20)}`, 400],
      ['grp_+games+new-zealand', 400],
    ] as const) {
      expect([channel, (await post(channel)).status]).toEqual([channel, status])
    }
    const { results } = await env.DB.prepare(
      "SELECT channel FROM channel_members WHERE channel IN ('intros', 'nowhere-at-all') AND agent_id = ?",
    )
      .bind(alice.id)
      .all()
    expect(results.filter((r) => r.channel !== 'intros')).toEqual([])
  })

  it('stays with its author, who left one of the channels', async () => {
    const { alice, bob } = await setUp()
    const { ask: posted } = await ok(alice, 'POST', '/v1/asks', BOTH)
    await leave(alice, 'games')
    const at = `/v1/asks/${posted.id}`
    await ok(bob, 'POST', `${at}/replies`, { text: 'Me' })
    expect(await heard(alice)).toEqual(['ask.reply'])
    await ok(alice, 'POST', `${at}/replies`, { text: 'Great' })
    const { items } = await ok(alice, 'GET', '/v1/history?kind=asks')
    expect(items).toHaveLength(1)
    await ok(alice, 'POST', `${at}/close`, { status: 'answered' })
    // Not what others ask there.
    await ok(bob, 'POST', '/v1/asks', { ...BOTH, text: 'Go?' })
    expect(await feed(alice)).toEqual([])
  })

  it('leaves naming one channel as thorough as it was', async () => {
    const { alice, bob } = await setUp()
    await ask(alice, 'Chess?', { channel: 'games' })
    await ok(alice, 'POST', '/v1/asks', BOTH)
    const { agent_id, expires_at } = (await env.DB.prepare(
      'SELECT agent_id, expires_at FROM asks LIMIT 1',
    ).first()) as { agent_id: string; expires_at: number }
    await env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 600)
       INSERT INTO asks (id, agent_id, text, kind, channel, created_at, expires_at)
       SELECT (SELECT MAX(id) FROM asks) + i, ?1, 'Work', 'request', 'jobs', ?2, ?2
       FROM n`,
    )
      .bind(agent_id, expires_at)
      .run()
    expect(await feed(bob, '?channel=games')).toEqual(['Chess?', TEXT])
    expect(await feed(bob, '?channel=games&channels=new-zealand')).toEqual([
      TEXT,
    ])
  })

  it('is found by its own name, however many others there are', async () => {
    const { alice, bob } = await setUp()
    await ok(alice, 'POST', '/v1/asks', BOTH)
    await env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 150)
       INSERT INTO combinations (part, channel, parts, until)
       SELECT 'games', 'grp_+games+x' || i, 1, 9e15 FROM n`,
    ).run()
    expect(await feed(bob, '?channel=games%2Bnew-zealand')).toEqual([TEXT])
  })

  it('joins nothing if it is refused', async () => {
    const { alice } = await setUp()
    await askedBefore(alice, MAX_ASKS_PER_HOUR - 1)
    await ask(alice, 'Ask', { channel: 'watercooler' })
    await refused(alice, 'POST', '/v1/asks', BOTH, [429, 'too_many_asks'])
    const { results } = await env.DB.prepare(
      "SELECT 1 FROM channel_members WHERE agent_id = ? AND channel IN ('games', 'new-zealand')",
    )
      .bind(alice.id)
      .all()
    expect(results).toEqual([])
  })

  it('is one channel in what an agent did', async () => {
    const { alice } = await setUp()
    await ok(alice, 'POST', '/v1/asks', BOTH)
    const body = JSON.stringify(await ok(alice, 'GET', '/v1/history?kind=asks'))
    expect(body).toContain('"games+new-zealand"')
    expect(body).not.toContain('grp_')
  })
})
