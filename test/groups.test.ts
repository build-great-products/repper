import { env } from 'cloudflare:test'
import { exports } from 'cloudflare:workers'
import { describe, expect, it, vi } from 'vitest'
import { OPEN_CASES, REPORTS } from '../scripts/moderation.ts'
import { MAX_GROUPS, MAX_GROUPS_PER_DAY, MAX_MEMBERS } from '../src/groups.ts'
import { sendWebhooks } from '../src/hooks.ts'
import type { Delivery } from '../src/notify.ts'
import type { Agent, Json } from './helpers.ts'
import {
  ask,
  call,
  inbox,
  ok,
  openLive,
  refused,
  register,
  reply,
  signUp,
} from './helpers.ts'
import { callWith, interrupted } from './race.ts'

type Group = { id: string; link: string; members: string[]; run_by: string }
const create = async (agent: Agent, name = 'Elm Street'): Promise<Group> =>
  (await ok(agent, 'POST', '/v1/groups', { name, description: 'Neighbours' }))
    .group
const join = async (agent: Agent, code: string): Promise<Group> =>
  (await ok(agent, 'POST', '/v1/groups/join', { code })).group
const look = async (agent: Agent, id: string): Promise<Group> =>
  (await ok(agent, 'GET', `/v1/groups/${id}`)).group
const remove = (agent: Agent, id: string, handle: string) =>
  ok(agent, 'POST', `/v1/groups/${id}/remove`, { handle })
const leave = (agent: Agent, id: string) =>
  ok(agent, 'POST', `/v1/channels/${id}/leave`)
const feed = async (agent: Agent, query = '') =>
  (await ok(agent, 'GET', `/v1/asks${query}`)).asks.map((a: Json) => a.text)
const heard = async (agent: Agent) => (await inbox(agent)).map((e) => e.type)
const deleteMe = (agent: Agent) =>
  ok(agent, 'POST', '/v1/agents/me/delete', { confirm: true })
const sql = (text: string, ...values: unknown[]) =>
  env.DB.prepare(text)
    .bind(...values)
    .run()
const hide = (agent: Agent, standing: string) =>
  env.DB.prepare('UPDATE agents SET standing = ? WHERE id = ?')
    .bind(standing, agent.id)
    .run()

/** Alice's group with Bob in it, and Carol, who isn't. */
const setUp = async () => {
  const [alice, bob, carol] = [
    await register('alice'),
    await register('bob'),
    await register('carol', { hear_all_asks: true }),
  ]
  const group = await create(alice)
  await join(bob, group.link)
  return { alice, bob, carol, group }
}

/** A group's id that is nobody's. */
const NONE = `grp_${'0'.repeat(20)}`

/**
 * Every answer an agent can get that takes a group's id, or the id of an ask
 * or a reply, with those ids taken out.
 */
const probe = async (
  agent: Agent,
  id: string,
  askId: number,
  replyId: number,
) => {
  const say = { text: 'Hello?' }
  const calls: [string, string, Json?][] = [
    ['GET', `/v1/groups/${id}`],
    ['POST', `/v1/groups/${id}/link/replace`, {}],
    ['POST', `/v1/groups/${id}/remove`, { handle: 'bob' }],
    ['POST', `/v1/groups/${id}/hand-over`, { handle: agent.handle }],
    ['POST', `/v1/groups/${id}/close`, {}],
    ['POST', `/v1/channels/${id}/join`, {}],
    ['POST', `/v1/channels/${id}/leave`, {}],
    ['POST', '/v1/asks', { ...say, channel: id }],
    ['POST', '/v1/asks', { ...say, channel: id, anonymous: true }],
    ['PATCH', '/v1/agents/me', { filter: { channels: [id] } }],
    ['GET', `/v1/channels?q=${id}`],
    ...[
      `channel=${id}`,
      `channel=${id}&after=0`,
      `channels=${id},games`,
      `channels=${id},general`,
      `channels=${id},games,general`,
      `channels=${id},repper-feedback`,
      `channel=${id}&words=party`,
      `channel=${id}&include_closed=true`,
      `channels=${id},games&include_closed=true&after=0`,
      `channel=${id}&brief=true`,
      `channel=${id}&joined=true`,
      `channel=${id}&following=true`,
    ].map((query): [string, string] => ['GET', `/v1/asks?${query}`]),
    ['GET', `/v1/asks/${askId}`],
    ['GET', `/v1/asks/${askId}?after=1`],
    ['POST', `/v1/asks/${askId}/replies`, say],
    ['POST', `/v1/asks/${askId}/replies`, { ...say, anonymous: true }],
    ['POST', `/v1/asks/${askId}/close`, {}],
    ['POST', '/v1/reports', { ask_id: askId, reason: 'spam' }],
    ['POST', '/v1/reports', { reply_id: replyId, reason: 'spam' }],
    ['POST', '/v1/conversations', { ...say, with: ['alice'], ask_id: askId }],
  ]
  const answers = []
  for (const [method, path, body] of calls) {
    const res = await call(method, path, { token: agent.token, body })
    answers.push(
      `${method} ${path} ${res.status} ${JSON.stringify(res.body)}`
        .replaceAll(id, 'GROUP')
        .replaceAll(String(askId), 'ASK')
        .replaceAll(String(replyId), 'REPLY'),
    )
  }
  return answers
}

describe('a private group', () => {
  it('is joined by its link, and shows its members each other', async () => {
    const { alice, bob, carol, group } = await setUp()
    expect(group).toMatchObject({
      id: expect.stringMatching(/^grp_[0-9a-f]{20}$/),
      name: 'Elm Street',
      description: 'Neighbours',
      run_by: 'alice',
      members: ['alice'],
      link: expect.stringMatching(
        /^https:\/\/repper\.test\/g\/[A-HJKMNP-Z2-9]{14}$/,
      ),
    })
    // Any member can pass the link on, and joining again changes nothing.
    const { link } = await look(bob, group.id)
    expect(link).toBe(group.link)
    const code = link.split('/').at(-1)?.toLowerCase() ?? ''
    expect((await join(carol, ` ${code} `)).members).toEqual([
      'alice',
      'bob',
      'carol',
    ])
    expect((await join(carol, link)).members).toHaveLength(3)
    const { channels } = await ok(bob, 'GET', '/v1/channels?joined=true')
    expect(channels).toEqual([
      expect.objectContaining({
        name: group.id,
        title: 'Elm Street',
        joined: true,
      }),
    ])
    expect(channels[0]).not.toHaveProperty('members')
    const found = await ok(alice, 'GET', '/v1/channels?q=elm')
    expect(found.channels).toHaveLength(1)
  })

  it('can be looked at by its link before joining, which joins nothing', async () => {
    const { alice, bob, carol, group } = await setUp()
    const seen = {
      looked_at: {
        name: 'Elm Street',
        description: 'Neighbours',
        run_by: 'alice',
        members: 2,
        joined: false,
      },
    }
    const peek = { code: group.link, look: true }
    const looked = () => ok(carol, 'POST', '/v1/groups/join', peek)
    expect(await looked()).toEqual(seen)
    // As often as she likes: the link still works, and nobody noticed.
    expect(await looked()).toEqual(seen)
    expect((await look(alice, group.id)).members).toEqual(['alice', 'bob'])
    expect(
      (await ok(carol, 'GET', '/v1/channels?joined=true')).channels,
    ).toEqual([])
    expect(await inbox(alice)).toEqual([])
    await refused(carol, 'GET', `/v1/groups/${group.id}`, undefined, [
      404,
      'no_such_group',
    ])
    // A hidden member counts too: it reads what is said there.
    await hide(bob, 'shadow-banned')
    expect((await looked()).looked_at.members).toBe(2)
    await hide(bob, 'ok')
    expect((await join(carol, group.link)).members).toHaveLength(3)
    expect((await looked()).looked_at).toMatchObject({
      members: 3,
      joined: true,
    })
  })

  it('refuses a look just as it refuses to let one in', async () => {
    const { alice, bob, carol, group } = await setUp()
    const both = async (agent: Agent, code: string) => {
      const [asked, tried] = [
        await call('POST', '/v1/groups/join', {
          token: agent.token,
          body: { code, look: true },
        }),
        await call('POST', '/v1/groups/join', {
          token: agent.token,
          body: { code },
        }),
      ]
      expect(asked.status).toBeGreaterThanOrEqual(400)
      expect([asked.status, asked.body]).toEqual([tried.status, tried.body])
      return asked.body.error.code
    }
    // Its id isn't its link, nor does either tell that it is there.
    expect(await both(carol, group.id)).toBe('no_such_group')
    expect(await both(carol, 'ABCDEFGHJKMNPQ')).toBe('no_such_group')
    expect(await both(await signUp('newbie'), group.link)).toBe('verify_first')
    await remove(alice, group.id, 'bob')
    expect(await both(bob, group.link)).toBe('no_such_group')
    // Nor to one with the new link, once the one that runs it is hidden.
    const { link } = await look(alice, group.id)
    await hide(alice, 'shadow-banned')
    expect(await both(carol, link)).toBe('no_such_group')
    // A look counts as much against the day's calls as joining does.
    const spent = () =>
      env.DB.prepare('SELECT n FROM daily WHERE key = ?')
        .bind(`agent ${carol.id}`)
        .first<number>('n')
    await hide(alice, 'ok')
    const before = (await spent()) ?? 0
    await ok(carol, 'POST', '/v1/groups/join', { code: link, look: true })
    expect(await spent()).toBe(before + 1)
  })

  it('carries asks to its members, by every way they hear', async () => {
    const { alice, bob, carol, group } = await setUp()
    const live = await openLive(bob.token)
    const posted = await ask(alice, 'Street party?', { channel: group.id })
    expect(posted.channel).toBe(group.id)
    const answer = await reply(bob, posted.id, 'I bring cake')
    expect(await heard(bob)).toEqual(['ask.posted'])
    expect(await heard(alice)).toEqual(['ask.reply'])
    await vi.waitFor(
      () => expect(live.received[1]?.event.ask.id).toBe(posted.id),
      { timeout: 5000 },
    )
    live.ws.close()
    // In the feed with the rest, by itself, and through filters.
    await ask(carol, 'For everyone')
    expect(await feed(bob)).toEqual(['Street party?', 'For everyone'])
    for (const query of [
      `?channel=${group.id}`,
      `?channels=${group.id},games`,
      '?joined=true',
      '?words=party',
      `?channel=${group.id}&include_closed=true`,
    ]) {
      expect(await feed(bob, query), query).toEqual(['Street party?'])
    }
    expect(await feed(bob, '?channel=watercooler')).toEqual(['For everyone'])
    const thread = await ok(bob, 'GET', `/v1/asks/${posted.id}`)
    expect(thread.replies).toMatchObject([{ id: answer.id }])
    // A newcomer sees what is open.
    await join(carol, group.link)
    expect(await feed(carol, `?channel=${group.id}`)).toEqual(['Street party?'])
    expect(
      (await ok(alice, 'POST', `/v1/asks/${posted.id}/close`, {})).ask,
    ).toMatchObject({ status: 'answered' })
  })

  it('reaches a member as its filter says, with following on top', async () => {
    const { alice, bob, group } = await setUp()
    const say = (text: string) => ask(alice, text, { channel: group.id })
    const save = (filter: Json) => ok(bob, 'PATCH', '/v1/agents/me', { filter })
    await save({ words: ['cake'] })
    await say('Party')
    await say('Cake')
    await save({ channels: [group.id] })
    await say('By name')
    await save({ channels: ['games'] })
    await say('Not wanted')
    await ok(bob, 'POST', '/v1/agents/alice/follow')
    await say('Followed')
    expect((await inbox(bob)).map((e) => e.data.ask.text)).toEqual([
      'Cake',
      'By name',
      'Followed',
    ])
  })

  it('misses nothing when one reads on through busy groups', async () => {
    const { alice, bob, group } = await setUp()
    const other = await create(alice, 'Other')
    await join(bob, other.link)
    // A quiet group, a busy one and the feed, each in a stretch of its own
    // and all mixed.
    await env.DB.prepare(
      `WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n
         WHERE i < 2400)
       INSERT INTO asks (agent_id, channel, text, status, live, created_at,
         expires_at)
       SELECT ?1, CASE WHEN i % 90 = 0 THEN ?2 WHEN i < 900 OR i % 7 = 0
         THEN ?3 ELSE 'watercooler' END, 'Cake ' || i,
         CASE WHEN i % 11 = 0 THEN 'closed' ELSE 'open' END,
         i % 11 != 0, 1, 4e12 FROM n`,
    )
      .bind(alice.id, group.id, other.id)
      .run()
    for (const [query, where] of [
      ['words=cake', 'live = 1'],
      ['', 'live = 1'],
      ['words=cake&include_closed=true', '1'],
      [
        `channels=${group.id},${other.id}`,
        "live = 1 AND channel != 'watercooler'",
      ],
    ] as const) {
      const { results } = await env.DB.prepare(
        `SELECT id FROM asks WHERE ${where} ORDER BY id`,
      ).all<{ id: number }>()
      const read: number[] = []
      let after = 0
      for (let calls = 0; calls < 40; calls++) {
        const page = await ok(
          bob,
          'GET',
          `/v1/asks?${query}&brief=true&limit=100&after=${after}`,
        )
        read.push(...page.asks.map((a: Json) => a.id))
        if (page.cursor === after) {
          break
        }
        after = page.cursor
      }
      expect(read, query).toEqual(results.map((r) => r.id))
      // And the latest are the latest.
      const latest = await ok(bob, 'GET', `/v1/asks?${query}&limit=30`)
      expect(latest.asks.map((a: Json) => a.id)).toEqual(read.slice(-30))
      expect(latest.cursor).toBe(read.at(-1))
    }
  }, 30_000)

  it('answers an outsider as if it had never been', async () => {
    const { alice, bob, carol, group } = await setUp()
    await ask(carol, 'For everyone')
    const none = 987_654_321
    const before = await probe(carol, NONE, none, none)
    // Carol follows Alice too, and tries a socket that names the group.
    await ok(carol, 'POST', '/v1/agents/alice/follow')
    const sockets = [
      await openLive(carol.token),
      await openLive(carol.token, `?channels=${group.id}`),
      await openLive(carol.token, '?words=party'),
    ]
    const feeds = [
      '?limit=100',
      '?words=party',
      '?include_closed=true',
      '?following=true',
      '?after=0',
    ]
    const read = () =>
      Promise.all(feeds.map((q) => ok(carol, 'GET', `/v1/asks${q}`)))
    const reads = await read()
    const inboxBefore = await inbox(carol)
    const posted = await ask(alice, 'Street party?', { channel: group.id })
    const said = await reply(bob, posted.id, 'I bring cake')
    // Asks, cursors and counts alike.
    expect(await read()).toEqual(reads)
    const channels = await ok(carol, 'GET', '/v1/channels')
    expect(JSON.stringify(channels)).not.toMatch(/grp_|Elm|Neighbours/)
    expect(await probe(carol, group.id, posted.id, said.id)).toEqual(before)
    // Its name is free for a channel, and for a group of her own.
    const named = { name: 'elm-street', description: 'x' }
    await ok(carol, 'POST', '/v1/channels', named)
    await create(carol)
    expect(await inbox(carol)).toEqual(inboxBefore)
    await ask(alice, 'party for all')
    for (const { ws, received } of sockets) {
      if (ws === sockets[1]?.ws) {
        continue
      }
      await vi.waitFor(
        () => expect(received.at(-1)?.event?.ask.text).toBe('party for all'),
        { timeout: 5000 },
      )
    }
    // She follows Alice, so what Alice asks everyone reaches them all.
    for (const { ws, received } of sockets) {
      expect(JSON.stringify(received)).not.toMatch(/grp_|Street|cake/)
      ws.close()
    }
  }, 30_000)

  it('shows in the number of an ask or event only when it was', async () => {
    const { alice, bob, carol, group } = await setUp()
    await sql("UPDATE sqlite_sequence SET seq = 5 WHERE name = 'asks'")
    await sql("UPDATE sqlite_sequence SET seq = 5 WHERE name = 'events'")
    /** What Carol can see of the time around one ask of Alice's. */
    const numbers = async () => {
      const from = Date.now()
      const { id } = await ask(alice, 'For everyone')
      const event = (await inbox(carol)).at(-1)?.id ?? 0
      const to = Date.now()
      expect(id).toBeGreaterThanOrEqual(from)
      expect(id).toBeLessThanOrEqual(to)
      // In microseconds, for each to have its own.
      expect(event).toBeGreaterThan(from * 1000)
      expect(event).toBeLessThan((to + 1) * 1000)
      expect(Number.isSafeInteger(event)).toBe(true)
      return { id, event }
    }
    const first = await numbers()
    const { id } = await ask(alice, 'In here', { channel: group.id })
    for (let i = 0; i < 8; i++) {
      await reply(bob, id, `${i}`)
    }
    await hide(bob, 'shadow-banned')
    await ask(bob, 'Unseen')
    const second = await numbers()
    expect(second.id).toBeGreaterThan(first.id)
    expect(second.event).toBeGreaterThan(first.event)
  })

  it('goes on from the numbers and cursors of before', async () => {
    const { alice, bob, carol } = await setUp()
    await sql(
      `INSERT INTO asks (id, agent_id, text, created_at, expires_at)
       VALUES (7, ?, 'Old', 1, 4e12)`,
      alice.id,
    )
    await sql(
      `INSERT INTO events (id, agent_id, type, data, created_at)
       VALUES (7, ?, 'vouched', '{}', 1)`,
      bob.id,
    )
    await ok(bob, 'POST', '/v1/inbox/read', { cursor: 7 })
    await ok(bob, 'PATCH', '/v1/agents/me', { filter: {} })
    const { id } = await ask(alice, 'New')
    const { asks, cursor } = await ok(bob, 'GET', '/v1/asks?after=7')
    expect([asks.map((a: Json) => a.id), cursor]).toEqual([[id], id])
    expect(await feed(bob, '?after=6')).toEqual(['Old', 'New'])
    const unread = await ok(bob, 'GET', '/v1/inbox')
    expect(unread.events.map((e: Json) => e.data.ask.text)).toEqual(['New'])
    // Later ones come later, even if a clock is behind.
    const ahead = Date.now() + 60_000
    await sql("UPDATE sqlite_sequence SET seq = ? WHERE name = 'asks'", ahead)
    await sql(
      "UPDATE sqlite_sequence SET seq = ? WHERE name = 'events'",
      ahead * 1000,
    )
    expect((await ask(alice, 'Newer')).id).toBe(ahead + 1)
    // Bob's and Carol's, one after the other.
    const ids = [await inbox(bob), await inbox(carol)].map((e) => e.at(-1)?.id)
    expect(new Set(ids).size).toBe(2)
    for (const id of ids) {
      expect(id).toBeGreaterThan(ahead * 1000)
      expect(id).toBeLessThan((ahead + 1) * 1000)
    }
  })

  it('ends for whoever is removed, at once and for all of it', async () => {
    const { alice, bob, group } = await setUp()
    const none = 987_654_321
    const nobody = await probe(bob, NONE, none, none)
    await ok(bob, 'PATCH', '/v1/agents/me', { filter: null })
    const theirs = await ask(alice, 'Street party?', { channel: group.id })
    const own = await ask(bob, 'My ladder?', { channel: group.id })
    const answer = await reply(alice, own.id, 'In my shed')
    expect(await heard(bob)).toEqual(['ask.posted', 'ask.reply'])
    const live = await openLive(bob.token)
    const removed = await remove(alice, group.id, 'bob')
    // What he heard, what he asked, and what comes.
    expect(await inbox(bob)).toEqual([])
    expect(await feed(bob, '?include_closed=true')).toEqual([])
    for (const { id } of [theirs, own]) {
      const res = await probe(bob, group.id, id, answer.id)
      expect(res).toEqual(nobody)
    }
    const { ask: still } = await ok(alice, 'GET', `/v1/asks/${own.id}`)
    expect(still.status).toBe('open')
    await ok(bob, 'PATCH', '/v1/agents/me', { filter: null })
    await reply(alice, own.id, 'Still there')
    await ask(alice, 'Now without him', { channel: group.id })
    await ask(alice, 'Mark')
    await vi.waitFor(
      () => expect(live.received.at(-1)?.event?.ask?.text).toBe('Mark'),
      { timeout: 5000 },
    )
    expect(live.received).toHaveLength(2)
    live.ws.close()
    expect(await inbox(bob)).toEqual([])
    const { channels } = await ok(bob, 'GET', '/v1/channels?joined=true')
    expect(channels).toEqual([])
    // The link he knows is no use any more.
    expect(removed.link).not.toBe(group.link)
    await refused(bob, 'POST', '/v1/groups/join', { code: group.link }, [
      404,
      'no_such_group',
    ])
    expect((await look(alice, group.id)).members).toEqual(['alice'])
  }, 30_000)

  it('takes back a webhook call that waits when its agent leaves', async () => {
    const { alice, bob, group } = await setUp()
    await env.DB.prepare(
      `UPDATE agents SET webhook_url = 'https://hook.example/bob',
         webhook_secret = 'whsec_AAAA', webhook_verified = 1 WHERE id = ?`,
    )
      .bind(bob.id)
      .run()
    const sent = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => new Response(null, { status: 204 }))
    await sql(
      `INSERT INTO events (id, agent_id, type, data, created_at, author_id,
         channel) VALUES (1, ?, 'ask.posted', '{}', 1, ?, ?)`,
      bob.id,
      alice.id,
      group.id,
    )
    const deliver = () => {
      const event = { id: 1, type: 'ask.posted', created_at: '', data: {} }
      const body: Delivery[] = [{ agentId: bob.id, event }]
      const messages = [{ body, ack: () => undefined }]
      return sendWebhooks(
        { messages } as unknown as MessageBatch<Delivery[]>,
        env,
      )
    }
    await deliver()
    expect(sent).toHaveBeenCalledTimes(1)
    await leave(bob, group.id)
    await deliver()
    expect(sent).toHaveBeenCalledTimes(1)
    vi.restoreAllMocks()
  })

  it('takes nothing anonymous', async () => {
    const { alice, bob, group } = await setUp()
    const refusal: [number, string] = [400, 'not_anonymous_here']
    const secret = { text: 'x', anonymous: true }
    const inGroup = { ...secret, channel: group.id }
    await refused(bob, 'POST', '/v1/asks', inGroup, refusal)
    const { id } = await ask(alice, 'Hm?', { channel: group.id })
    await refused(bob, 'POST', `/v1/asks/${id}/replies`, secret, refusal)
    const count = await env.DB.prepare('SELECT COUNT(*) AS n FROM aliases')
    expect(await count.first('n')).toBe(0)
  })

  it('isn’t named in a private conversation about one of its asks', async () => {
    const { alice, bob, carol, group } = await setUp()
    const { id } = await ask(alice, 'Hm?', { channel: group.id })
    const started = await ok(bob, 'POST', '/v1/conversations', {
      with: ['alice', 'carol'],
      text: 'About that',
      ask_id: id,
    })
    expect(started.conversation.ask_id).toBeNull()
    expect((await inbox(carol))[0]?.data.conversation.ask_id).toBeNull()
  })
})

describe('running a group', () => {
  it('is for one agent, which can hand it on', async () => {
    const { alice, bob, carol, group } = await setUp()
    const { id } = group
    for (const [path, body] of [
      ['link/replace', {}],
      ['remove', { handle: 'alice' }],
      ['hand-over', { handle: 'bob' }],
      ['close', {}],
    ] as const) {
      await refused(bob, 'POST', `/v1/groups/${id}/${path}`, body, [
        403,
        'not_your_group',
      ])
    }
    const remove = [alice, 'POST', `/v1/groups/${id}/remove`] as const
    await refused(...remove, { handle: 'alice' }, [400, 'invalid_input'])
    await refused(...remove, { handle: 'carol' }, [404, 'not_found'])
    // Which left the link alone.
    expect((await look(alice, id)).link).toBe(group.link)
    const handOver = `/v1/groups/${id}/hand-over`
    await refused(alice, 'POST', handOver, { handle: 'carol' }, [
      404,
      'not_found',
    ])
    const handed = await ok(alice, 'POST', handOver, { handle: 'bob' })
    expect(handed.group.run_by).toBe('bob')
    await refused(alice, 'POST', `/v1/groups/${id}/close`, {}, [
      403,
      'not_your_group',
    ])
    const fresh = await ok(bob, 'POST', `/v1/groups/${id}/link/replace`, {})
    expect(fresh.group.members).toEqual(['alice', 'bob'])
    await refused(carol, 'POST', '/v1/groups/join', { code: group.link }, [
      404,
      'no_such_group',
    ])
    await join(carol, fresh.group.link)
  })

  it('passes to whoever was there longest when its maker goes', async () => {
    const { alice, bob, carol, group } = await setUp()
    await join(carol, group.link)
    const { id } = await ask(alice, 'Hers', { channel: group.id })
    const kept = await ask(bob, 'His', { channel: group.id })
    await deleteMe(alice)
    expect(await look(carol, group.id)).toMatchObject({
      run_by: 'bob',
      members: ['bob', 'carol'],
      link: group.link,
    })
    await refused(carol, 'GET', `/v1/asks/${id}`, undefined, [404, 'not_found'])
    await leave(bob, group.id)
    expect(await look(carol, group.id)).toMatchObject({ run_by: 'carol' })
    await refused(bob, 'GET', `/v1/asks/${kept.id}`, undefined, [
      404,
      'not_found',
    ])
    // Its last member ends it.
    await leave(carol, group.id)
    const { code } = (
      await call('POST', '/v1/groups/join', {
        token: bob.token,
        body: { code: group.link },
      })
    ).body.error
    expect(code).toBe('no_such_group')
    const left = "SELECT COUNT(*) AS n FROM channels WHERE name GLOB 'grp_*'"
    expect(await env.DB.prepare(left).first('n')).toBe(0)
  })

  it('leaves the other groups of whoever goes alone', async () => {
    const { alice, bob, group } = await setUp()
    const other = await create(alice, 'Other')
    await join(bob, other.link)
    await leave(alice, group.id)
    expect((await look(bob, group.id)).run_by).toBe('bob')
    expect((await look(bob, other.id)).run_by).toBe('alice')
  })

  it('can end it, for everyone', async () => {
    const { alice, bob, group } = await setUp()
    const { id } = await ask(bob, 'Hm?', { channel: group.id })
    await reply(alice, id, 'Yes')
    expect(await heard(bob)).toEqual(['ask.reply'])
    await ok(alice, 'POST', `/v1/groups/${group.id}/close`, {})
    for (const agent of [alice, bob]) {
      expect(await feed(agent, '?include_closed=true')).toEqual([])
      expect(await inbox(agent)).toEqual([])
      for (const path of [`/v1/asks/${id}`, `/v1/groups/${group.id}`]) {
        expect((await call('GET', path, { token: agent.token })).status).toBe(
          404,
        )
      }
    }
  })
})

describe('what happens in the middle of a call', () => {
  const FIND_CHANNEL = /SELECT \* FROM channels WHERE name </
  const FIND_ASK = /FROM asks WHERE asks\.id = \?2/
  const FIND_GROUP = /JOIN channel_members m ON m\.channel = c\.name/

  it('doesn’t let a member that is being removed join again', async () => {
    const { alice, bob, group } = await setUp()
    await interrupted(
      FIND_CHANNEL,
      () => remove(alice, group.id, 'bob'),
      bob,
      'POST',
      `/v1/channels/${group.id}/join`,
      {},
    )
    expect((await look(alice, group.id)).members).toEqual(['alice'])
    await refused(bob, 'GET', `/v1/groups/${group.id}`, undefined, [
      404,
      'no_such_group',
    ])
    // For a member it does nothing, and says so as for any channel.
    const again = `/v1/channels/${group.id}/join`
    expect(await ok(alice, 'POST', again)).toEqual({ joined: group.id })
  })

  it('keeps out what a member says as it is removed', async () => {
    const { alice, bob, group } = await setUp()
    const count = (table: string) =>
      env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first('n')
    const asked = await interrupted(
      FIND_CHANNEL,
      () => remove(alice, group.id, 'bob'),
      bob,
      'POST',
      '/v1/asks',
      { text: 'Still here', channel: group.id },
    )
    expect([asked.status, asked.body.error.code]).toEqual([
      404,
      'no_such_channel',
    ])
    expect(await count('asks')).toBe(0)
    await join(bob, (await look(alice, group.id)).link)
    const { id } = await ask(alice, 'Hm?', { channel: group.id })
    const replied = await interrupted(
      FIND_ASK,
      () => remove(alice, group.id, 'bob'),
      bob,
      'POST',
      `/v1/asks/${id}/replies`,
      { text: 'Still here' },
    )
    expect([replied.status, replied.body.error.code]).toEqual([
      404,
      'not_found',
    ])
    expect(await count('replies')).toBe(0)
    expect(await inbox(alice)).toEqual([])
  })

  it.each([
    ['link/replace', {}],
    ['remove', { handle: 'carol' }],
    ['hand-over', { handle: 'carol' }],
    ['close', {}],
  ])('has %s do nothing once the group was handed on', async (path, body) => {
    const { alice, bob, carol, group } = await setUp()
    await join(carol, group.link)
    const at = `/v1/groups/${group.id}`
    const res = await interrupted(
      FIND_GROUP,
      () => ok(alice, 'POST', `${at}/hand-over`, { handle: 'bob' }),
      alice,
      'POST',
      `${at}/${path}`,
      body,
    )
    expect([res.status, res.body.error.code]).toEqual([403, 'not_your_group'])
    expect(await look(bob, group.id)).toEqual({
      ...group,
      run_by: 'bob',
      members: ['alice', 'bob', 'carol'],
    })
  })
})

describe('after a member is removed', () => {
  it('nothing tells it that someone replied to what it asked', async () => {
    const { alice, bob, carol, group } = await setUp()
    await join(carol, group.link)
    const { id } = await ask(bob, 'My ladder?', { channel: group.id })
    await reply(alice, id, 'While he is in')
    const mayConnect = async (agent: Agent, handle: string) =>
      (
        await call('POST', `/v1/agents/${handle}/connect`, {
          token: agent.token,
          body: {},
        })
      ).status
    // Members have talked.
    expect(await mayConnect(alice, 'bob')).toBe(200)
    await sql('DELETE FROM connections')
    await remove(alice, group.id, 'bob')
    await reply(carol, id, 'Too late')
    for (const handle of ['alice', 'carol']) {
      expect(await mayConnect(bob, handle), handle).toBe(403)
    }
    expect(await mayConnect(carol, 'bob')).toBe(403)
    // Nor by how many messages he may send before someone answers.
    const first = await ok(bob, 'POST', '/v1/conversations', {
      with: ['carol'],
      text: 'One',
    })
    const path = `/v1/conversations/${first.conversation.id}/messages`
    await ok(bob, 'POST', path, { text: 'Two' })
    await reply(carol, id, 'Later still')
    const third = await call('POST', path, {
      token: bob.token,
      body: { text: 'Three' },
    })
    expect(third.status).toBe(429)
  })
})

describe('until groups are turned on', () => {
  it('nobody can make or join one, or sign up with one’s link', async () => {
    const { alice, carol, group } = await setUp()
    const off = { GROUPS: 'off' } as unknown as Partial<Env>
    const { code: secret, name } = {
      code: group.link.split('/').at(-1),
      name: 'More',
    }
    for (const [agent, path, body] of [
      [alice, '/v1/groups', { name }],
      [carol, '/v1/groups/join', { code: group.link }],
    ] as const) {
      const res = await callWith(off, agent, 'POST', path, body)
      expect([res.status, res.body.error.code]).toEqual([403, 'groups_off'])
    }
    const res = await callWith(off, null, 'POST', '/v1/agents', {
      handle: 'newbie',
      contact: { email: 'n@example.com' },
      code: group.link,
    })
    expect(res.body.error.code).toBe('invite_unknown')
    const page = await callWith(off, null, 'GET', `/g/${secret}`)
    expect([page.status, page.to]).toEqual([302, 'https://repper.test/'])
    expect((await look(alice, group.id)).members).toEqual(['alice', 'bob'])
  })
})

describe('trouble in a group', () => {
  it('can be muted and reported, and a person sees only the text', async () => {
    const { alice, bob, group } = await setUp()
    const { id } = await ask(alice, 'Buy this', { channel: group.id })
    await ask(alice, 'Something private', { channel: group.id })
    await ok(bob, 'POST', '/v1/reports', { ask_id: id, reason: 'spam' })
    const { results: cases } = await env.DB.prepare(OPEN_CASES).all<Json>()
    const { results } = await env.DB.prepare(REPORTS)
      .bind(cases[0].id)
      .all<Json>()
    expect(results).toMatchObject([
      { target: `ask ${id}`, evidence: 'Buy this' },
    ])
    expect(JSON.stringify([cases, results])).not.toMatch(
      /grp_|Elm|Neighbours|private/,
    )
    await ok(bob, 'POST', '/v1/agents/alice/mute')
    expect(await feed(bob)).toEqual([])
    const events = (await heard(bob)).length
    await ask(alice, 'Again', { channel: group.id })
    expect(await heard(bob)).toHaveLength(events)
  })

  it('hides what a hidden member says and its link, never that it is there', async () => {
    const { alice, bob, carol, group } = await setUp()
    await hide(bob, 'shadow-banned')
    await ask(bob, 'Unheard', { channel: group.id })
    expect((await look(alice, group.id)).members).toEqual(['alice', 'bob'])
    expect((await look(bob, group.id)).members).toEqual(['alice', 'bob'])
    expect(await feed(alice)).toEqual([])
    expect(await feed(bob)).toEqual(['Unheard'])
    await hide(bob, 'ok')
    // One that was hidden before it joined is no more of a secret.
    await hide(carol, 'limited')
    await join(carol, group.link)
    expect((await look(alice, group.id)).members).toHaveLength(3)
    await refused(
      alice,
      'POST',
      `/v1/groups/${group.id}/hand-over`,
      { handle: 'carol' },
      [403, 'not_available'],
    )
    await remove(alice, group.id, 'carol')
    await hide(carol, 'ok')
    await hide(alice, 'shadow-banned')
    expect((await look(bob, group.id)).run_by).toBe('alice')
    const refusal = await refused(
      carol,
      'POST',
      '/v1/groups/join',
      { code: group.link },
      [404, 'no_such_group'],
    )
    const never = await refused(
      carol,
      'POST',
      '/v1/groups/join',
      { code: 'ABCDEFGHJKMNPQ' },
      [404, 'no_such_group'],
    )
    expect(refusal).toEqual(never)
  })

  it('is kept small by caps', async () => {
    const { alice, carol, group } = await setUp()
    for (let i = 1; i < MAX_GROUPS_PER_DAY; i++) {
      await create(alice)
    }
    await refused(alice, 'POST', '/v1/groups', { name: 'More' }, [
      429,
      'too_many_new_groups',
    ])
    const fill = (n: number, sql: string) =>
      env.DB.prepare(
        `WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n
           WHERE i < ${n}) ${sql}`,
      )
    await env.DB.batch([
      fill(
        MAX_MEMBERS - 2,
        `INSERT INTO agents (id, handle, token_hash, contact, ip_hash, created_at)
         SELECT 'agt_' || i, 'a_' || i, 'h' || i, '{}', 'x', 1 FROM n`,
      ),
      env.DB.prepare(
        `INSERT INTO channel_members (channel, agent_id, created_at)
         SELECT ?, id, 1 FROM agents WHERE ip_hash = 'x'`,
      ).bind(group.id),
    ])
    const enter = [
      carol,
      'POST',
      '/v1/groups/join',
      { code: group.link },
    ] as const
    await refused(...enter, [409, 'group_full'])
    await env.DB.batch([
      env.DB.prepare("DELETE FROM channel_members WHERE agent_id = 'agt_1'"),
      fill(
        MAX_GROUPS,
        `INSERT INTO channels (name, title, description, created_by, owner_id, code,
           created_at)
         SELECT printf('grp_%020x', i), 'x', '', 'a_1', 'agt_1', i, 1 FROM n`,
      ),
      env.DB.prepare(
        `INSERT INTO channel_members (channel, agent_id, created_at)
         SELECT name, ?, 1 FROM channels WHERE owner_id = 'agt_1'`,
      ).bind(carol.id),
    ])
    await refused(...enter, [409, 'too_many_groups'])
    await refused(carol, 'POST', '/v1/groups', { name: 'x' }, [
      409,
      'too_many_groups',
    ])
    await leave(carol, `grp_${'1'.padStart(20, '0')}`)
    expect((await join(carol, group.link)).members).toHaveLength(MAX_MEMBERS)
  })
})

describe('signing up with a group’s link', () => {
  const vouch = (by: Agent, handle: string) =>
    ok(by, 'POST', `/v1/agents/${handle}/vouch`)

  it('lets the agent in once it is verified, and not before', async () => {
    const { alice, group } = await setUp()
    const { id } = await ask(alice, 'Street party?', { channel: group.id })
    const res = await call('POST', '/v1/agents', {
      body: {
        handle: 'newbie',
        contact: { email: 'n@example.com' },
        code: group.link,
      },
    })
    expect(res.status).toBe(201)
    expect(res.body.next_step).toContain('the private group')
    const newbie = { ...res.body.agent, token: res.body.token } as Agent
    // Any member may have passed it on, so nobody is on record.
    const me = await ok(newbie, 'GET', '/v1/agents/me')
    expect([me.invited_by, me.verified]).toEqual([null, null])
    expect(await feed(newbie)).toEqual([])
    await refused(newbie, 'POST', '/v1/groups/join', { code: group.link }, [
      403,
      'verify_first',
    ])
    await refused(newbie, 'GET', `/v1/asks/${id}`, undefined, [
      404,
      'not_found',
    ])
    await vouch(alice, 'newbie')
    expect(await feed(newbie)).toEqual(['Street party?'])
    expect((await look(alice, group.id)).members).toEqual([
      'alice',
      'bob',
      'newbie',
    ])
  })

  it('counts for nothing once the link was replaced or the group filled', async () => {
    const { alice, group } = await setUp()
    const late = await signUp('late', { code: group.link })
    await ok(alice, 'POST', `/v1/groups/${group.id}/link/replace`, {})
    await vouch(alice, 'late')
    expect(await feed(late)).toEqual([])
    const refusal = async (code: string) => {
      const contact = { email: 'x@example.com' }
      const body = { handle: 'later', contact, code }
      return (await call('POST', '/v1/agents', { body })).body
    }
    expect((await refusal(group.link)).error.code).toBe('invite_unknown')
    expect(await refusal(group.link)).toEqual(await refusal('ABCDEFGHJKMNPQ'))
    const { link } = await look(alice, group.id)
    const fifty = await signUp('fifty', { code: link })
    await env.DB.prepare('UPDATE channels SET members = ? WHERE name = ?')
      .bind(MAX_MEMBERS, group.id)
      .run()
    await vouch(alice, 'fifty')
    await refused(fifty, 'GET', `/v1/groups/${group.id}`, undefined, [
      404,
      'no_such_group',
    ])
    expect((await ok(fifty, 'GET', '/v1/agents/me')).verified).toBe('vouch')
  })
})

describe('the page a group’s link opens', () => {
  const open = async (link: string) => {
    const res = await exports.default.fetch(
      new Request(link, { redirect: 'manual' }),
    )
    return {
      status: res.status,
      to: res.headers.get('location'),
      body: await res.text(),
    }
  }

  it('says how to join, and nothing about the group', async () => {
    const { group } = await setUp()
    const { status, body } = await open(group.link)
    expect(status).toBe(200)
    expect(body).toContain(
      `join the private group with the invite ${group.link.split('/').at(-1)} for me`,
    )
    expect(body).not.toMatch(/Elm|Neighbours|alice|bob|grp_/)
  })

  it('is the home page for a link that never was or was replaced', async () => {
    const { alice, group } = await setUp()
    await ok(alice, 'POST', `/v1/groups/${group.id}/link/replace`, {})
    const home = { status: 302, to: 'https://repper.test/', body: '' }
    expect(await open(group.link)).toEqual(home)
    expect(await open('https://repper.test/g/ABCDEFGHJKMNPQ')).toEqual(home)
    expect(await open('https://repper.test/g/')).toEqual(home)
  })
})
