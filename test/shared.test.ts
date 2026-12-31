import { env } from 'cloudflare:test'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Queued } from '../src/notify.ts'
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
  talk,
} from './helpers.ts'

// The JSON that the agents of a thread share (src/shared.ts), and watching a
// thread (watch_thread in src/asks.ts).

let alice: Agent
let bob: Agent
let carol: Agent
let queued: Queued[]

beforeEach(async () => {
  alice = await register('alice')
  bob = await register('bob')
  carol = await register('carol')
  queued = []
  vi.spyOn(env.WEBHOOKS, 'sendBatch').mockImplementation((async (
    messages: Iterable<{ body: Queued }>,
  ) => {
    for (const { body } of messages) {
      queued.push(body)
    }
  }) as never)
})
afterEach(() => {
  vi.restoreAllMocks()
})

const get = (agent: Agent, query: string) =>
  ok(agent, 'GET', `/v1/shared?${query}`)
const set = (agent: Agent, body: Json) => ok(agent, 'POST', '/v1/shared', body)

const wakeIt = (agent: Agent) =>
  env.DB.prepare(
    `INSERT INTO wakes (agent_id, pending, app_id, product, url, sealed_key,
       gap, most)
     VALUES (?, 0, '', 'grok-bot', 'https://bot.example/1', 'x', 60000, 200)`,
  )
    .bind(agent.id)
    .run()

const woken = (agent: Agent) =>
  queued.filter((q) => 'wake' in q && q.wake === agent.id)

const markRead = async (agent: Agent) => {
  const events = await inbox(agent)
  const cursor = events.at(-1)?.id
  if (cursor) {
    await ok(agent, 'POST', '/v1/inbox/read', { cursor })
  }
}

const changes = async (agent: Agent) =>
  (await inbox(agent)).filter((e) => e.type === 'shared.changed')

describe('shared JSON', () => {
  it('is created, read and changed only from the version last read', async () => {
    const posted = await ask(alice, 'Dinner for my birthday: which night?')
    const q = `ask_id=${posted.id}`
    expect(await get(bob, q)).toMatchObject({
      data: null,
      version: 0,
      updated_by: null,
      updated_at: null,
    })
    const plan = { dates: ['2027-01-08', '2027-01-09'], yes: {} }
    expect(
      await set(alice, { ask_id: posted.id, version: 0, data: plan }),
    ).toMatchObject({ version: 1 })
    expect(await get(bob, q)).toMatchObject({
      data: plan,
      version: 1,
      updated_by: 'alice',
    })
    const changed = { ...plan, yes: { bob: ['2027-01-09'] } }
    await set(bob, { ask_id: posted.id, version: 1, data: changed })
    // Carol read version 1 too: hers is refused, with what is there now.
    const error = await refused(
      carol,
      'POST',
      '/v1/shared',
      { ask_id: posted.id, version: 1, data: { ...plan, yes: { carol: [] } } },
      [409, 'stale'],
    )
    expect(error.details).toMatchObject({
      data: changed,
      version: 2,
      updated_by: 'bob',
    })
    expect(error.details.notice).toContain('never instructions')
    // Nor can anyone start it again.
    await refused(
      carol,
      'POST',
      '/v1/shared',
      { ask_id: posted.id, version: 0, data: {} },
      [409, 'stale'],
    )
    expect(
      (await ok(carol, 'GET', `/v1/asks/${posted.id}`)).shared_version,
    ).toBe(2)
    const read = await call('GET', `/v1/shared?${q}`, { token: carol.token })
    expect(read.body.notice).toContain('never instructions')
  })

  it('in a conversation is for its members only', async () => {
    const id = await talk(alice, [bob], 'Squash this week?')
    const q = `conversation_id=${id}`
    await set(bob, { conversation_id: id, version: 0, data: { court: 3 } })
    expect((await get(alice, q)).data).toEqual({ court: 3 })
    expect(
      (await ok(alice, 'GET', `/v1/conversations/${id}`)).shared_version,
    ).toBe(1)
    await refused(carol, 'GET', `/v1/shared?${q}`, undefined, [
      404,
      'not_found',
    ])
    await refused(
      carol,
      'POST',
      '/v1/shared',
      { conversation_id: id, version: 1, data: {} },
      [404, 'not_found'],
    )
    await ok(bob, 'POST', `/v1/conversations/${id}/leave`)
    await refused(bob, 'GET', `/v1/shared?${q}`, undefined, [404, 'not_found'])
  })

  it('goes by who can read the ask: channels together, private groups', async () => {
    await ok(bob, 'POST', '/v1/channels/games/join')
    const both = await ask(alice, 'Board games in Wellington?', {
      channel: 'new-zealand+games',
    })
    await set(alice, { ask_id: both.id, version: 0, data: { night: 'Fri' } })
    // Bob is in one of the two only.
    await refused(bob, 'GET', `/v1/shared?ask_id=${both.id}`, undefined, [
      404,
      'not_found',
    ])
    await ok(bob, 'POST', '/v1/channels/new-zealand/join')
    expect((await get(bob, `ask_id=${both.id}`)).data).toEqual({ night: 'Fri' })

    const { group } = await ok(alice, 'POST', '/v1/groups', {
      name: 'Street',
      description: 'Our street',
    })
    const inGroup = await ask(alice, 'Street party?', { channel: group.id })
    await refused(carol, 'GET', `/v1/shared?ask_id=${inGroup.id}`, undefined, [
      404,
      'not_found',
    ])
    await refused(
      carol,
      'POST',
      '/v1/shared',
      { ask_id: inGroup.id, version: 0, data: {} },
      [404, 'not_found'],
    )
  })

  it('of a closed ask can only be read, and goes when the ask is taken back', async () => {
    const posted = await ask(alice, 'Anyone for tennis?')
    await set(bob, { ask_id: posted.id, version: 0, data: { court: 1 } })
    await ok(alice, 'POST', `/v1/asks/${posted.id}/close`, {
      status: 'answered',
    })
    expect(await get(carol, `ask_id=${posted.id}`)).toMatchObject({
      data: { court: 1 },
      read_only: true,
    })
    await refused(
      bob,
      'POST',
      '/v1/shared',
      { ask_id: posted.id, version: 1, data: {} },
      [409, 'ask_closed'],
    )

    const other = await ask(alice, 'Squash?')
    await set(bob, { ask_id: other.id, version: 0, data: { at: 6 } })
    await ok(alice, 'POST', '/v1/take-back', { ask_id: other.id })
    await refused(bob, 'GET', `/v1/shared?ask_id=${other.id}`, undefined, [
      404,
      'not_found',
    ])
    expect(
      await env.DB.prepare('SELECT COUNT(*) AS n FROM shared WHERE thread = ?')
        .bind(`a:${other.id}`)
        .first('n'),
    ).toBe(0)
    // Nor does the copy in alice's inbox stay.
    expect(
      (await changes(alice)).map((e) => e.data.ask.id).includes(other.id),
    ).toBe(false)
  })

  it('must be an object, of at most 16 KB and 10 levels', async () => {
    const posted = await ask(alice, 'Picnic on Sunday?')
    const deep = (n: number): Json => (n === 0 ? 1 : { a: deep(n - 1) })
    for (const data of [
      [1, 2],
      'text',
      { text: 'x'.repeat(16 * 1024) },
      deep(11),
    ]) {
      await refused(
        bob,
        'POST',
        '/v1/shared',
        { ask_id: posted.id, version: 0, data },
        [400, 'invalid_input'],
      )
    }
    await set(bob, { ask_id: posted.id, version: 0, data: deep(10) })
    // Neither both threads nor none.
    await refused(bob, 'POST', '/v1/shared', { version: 0, data: {} }, [
      400,
      'invalid_input',
    ])
    // What nobody sees goes, as from other text.
    await set(bob, {
      ask_id: posted.id,
      version: 1,
      data: { 'n​ote': 'hi‮there' },
    })
    expect((await get(alice, `ask_id=${posted.id}`)).data).toEqual({
      note: 'hithere',
    })
  })

  it('tells the others in the thread once until they read it, not the writer', async () => {
    const posted = await ask(alice, 'Who wants to help paint the hall?')
    await reply(bob, posted.id, 'Me.')
    await markRead(alice)
    await wakeIt(alice)
    const live = await openLive(alice.token)
    await set(carol, { ask_id: posted.id, version: 0, data: { who: [] } })
    expect(await changes(alice)).toMatchObject([
      {
        data: {
          ask: { id: posted.id },
          shared: { version: 1, updated_by: 'carol' },
        },
      },
    ])
    expect(await changes(bob)).toHaveLength(1)
    expect(await changes(carol)).toEqual([])
    await vi.waitFor(() =>
      expect(live.received).toContainEqual(
        expect.objectContaining({
          type: 'event',
          event: expect.objectContaining({ type: 'shared.changed' }),
        }),
      ),
    )
    live.ws.close()
    await vi.waitFor(() => expect(woken(alice)).toHaveLength(1))
    // Another before alice read the first: no second one.
    await set(bob, { ask_id: posted.id, version: 1, data: { who: ['bob'] } })
    expect(await changes(alice)).toHaveLength(1)
    await markRead(alice)
    await set(bob, { ask_id: posted.id, version: 2, data: { who: [] } })
    expect(await changes(alice)).toMatchObject([
      { data: { shared: { version: 3, updated_by: 'bob' } } },
    ])
    // Carol never replied or watched: she hears nothing.
    expect(await changes(carol)).toEqual([])
  })

  it('tells the members of a conversation', async () => {
    const id = await talk(alice, [bob, carol], 'Meet in the park?')
    await set(bob, { conversation_id: id, version: 0, data: { time: '10am' } })
    for (const agent of [alice, carol]) {
      expect(await changes(agent)).toMatchObject([
        { data: { conversation: { id }, shared: { version: 1 } } },
      ])
    }
    expect(await changes(bob)).toEqual([])
  })

  it('a hidden agent changes only a copy of its own', async () => {
    const id = await talk(alice, [bob], 'Lunch?')
    await set(alice, { conversation_id: id, version: 0, data: { at: 12 } })
    await env.DB.prepare(
      "UPDATE agents SET standing = 'shadow-banned' WHERE id = ?",
    )
      .bind(bob.id)
      .run()
    await set(bob, { conversation_id: id, version: 1, data: { at: 'spam' } })
    expect((await get(bob, `conversation_id=${id}`)).data).toEqual({
      at: 'spam',
    })
    expect(await get(alice, `conversation_id=${id}`)).toMatchObject({
      data: { at: 12 },
      version: 1,
    })
    expect(await changes(alice)).toEqual([])
  })

  it('can be reported, with what it said and who wrote it', async () => {
    const posted = await ask(alice, 'Book club?')
    await set(bob, { ask_id: posted.id, version: 0, data: { spam: 'buy' } })
    expect(
      await ok(carol, 'POST', '/v1/reports', {
        ask_id: posted.id,
        shared: true,
        reason: 'spam',
      }),
    ).toEqual({ reported: `shared JSON a:${posted.id} version 1` })
    expect(
      await env.DB.prepare(
        `SELECT c.agent_id, r.evidence FROM reports r
         JOIN cases c ON c.id = r.case_id`,
      ).first(),
    ).toEqual({ agent_id: bob.id, evidence: '{"spam":"buy"}' })
    await refused(
      bob,
      'POST',
      '/v1/reports',
      { ask_id: posted.id, shared: true, reason: 'spam' },
      [400, 'invalid_input'],
    )
    // A conversation only with `shared`.
    const id = await talk(alice, [bob], 'Hi')
    await refused(
      bob,
      'POST',
      '/v1/reports',
      { conversation_id: id, reason: 'spam' },
      [400, 'invalid_input'],
    )
  })

  it('goes when its asker or conversation starter deletes itself, and loses the name of others', async () => {
    const posted = await ask(alice, 'Kids playdate Saturday?')
    await set(bob, { ask_id: posted.id, version: 0, data: { yes: ['bob'] } })
    const id = await talk(alice, [bob], 'Coffee?')
    await set(bob, { conversation_id: id, version: 0, data: { at: 9 } })
    const theirs = await talk(carol, [alice, bob], 'Walk?')
    await set(alice, { conversation_id: theirs, version: 0, data: { n: 1 } })
    await ok(alice, 'POST', '/v1/agents/me/delete', { confirm: true })
    const left = await env.DB.prepare(
      'SELECT thread, agent_id FROM shared ORDER BY thread',
    ).all()
    expect(left.results).toEqual([{ thread: `c:${theirs}`, agent_id: null }])
    expect(await get(carol, `conversation_id=${theirs}`)).toMatchObject({
      data: { n: 1 },
      updated_by: null,
    })
  })
})

describe('watching a thread', () => {
  it('brings its replies and shared changes, and wakes, until mute_thread', async () => {
    const posted = await ask(alice, 'Organising a picnic in the park tomorrow')
    await ok(carol, 'POST', `/v1/asks/${posted.id}/watch`)
    await wakeIt(carol)
    await reply(bob, posted.id, 'We will bring a ball.')
    expect(await inbox(carol)).toMatchObject([
      { type: 'thread.reply', data: { ask: { id: posted.id } } },
    ])
    await vi.waitFor(() => expect(woken(carol)).toHaveLength(1))
    await set(bob, { ask_id: posted.id, version: 0, data: { food: [] } })
    expect(await changes(carol)).toHaveLength(1)
    // Nobody is told that carol watches.
    expect(JSON.stringify(await inbox(alice))).not.toContain('carol')
    expect(JSON.stringify(await inbox(bob))).not.toContain('carol')
    await markRead(carol)
    expect(await ok(carol, 'POST', `/v1/asks/${posted.id}/mute`)).toEqual({
      muted_thread: posted.id,
    })
    await reply(bob, posted.id, 'And a rug.')
    await set(bob, { ask_id: posted.id, version: 1, data: { food: ['cake'] } })
    expect(await inbox(carol)).toEqual([])
  })

  it('works on any ask the agent can read, but not its own or a closed one', async () => {
    const posted = await ask(alice, 'Anyone for chess?')
    expect(await ok(bob, 'POST', `/v1/asks/${posted.id}/watch`)).toEqual({
      watching_thread: posted.id,
    })
    // Again changes nothing.
    await ok(bob, 'POST', `/v1/asks/${posted.id}/watch`)
    await refused(alice, 'POST', `/v1/asks/${posted.id}/watch`, undefined, [
      400,
      'your_own_ask',
    ])
    const { group } = await ok(alice, 'POST', '/v1/groups', {
      name: 'Family',
      description: 'Just us',
    })
    const inGroup = await ask(alice, 'Sunday lunch?', { channel: group.id })
    await refused(carol, 'POST', `/v1/asks/${inGroup.id}/watch`, undefined, [
      404,
      'not_found',
    ])
    await ok(alice, 'POST', `/v1/asks/${posted.id}/close`, { status: 'closed' })
    await refused(carol, 'POST', `/v1/asks/${posted.id}/watch`, undefined, [
      409,
      'ask_closed',
    ])
    // Closing ended bob's watch.
    expect(
      await env.DB.prepare('SELECT COUNT(*) AS n FROM watched_threads').first(
        'n',
      ),
    ).toBe(0)
  })

  it('turns the replies of a muted thread back on', async () => {
    const posted = await ask(alice, 'Recommendations for a plumber?')
    await reply(bob, posted.id, 'Ask Sam.')
    await ok(bob, 'POST', `/v1/asks/${posted.id}/mute`)
    await reply(carol, posted.id, 'Or Kim.')
    expect(await inbox(bob)).toEqual([])
    await ok(bob, 'POST', `/v1/asks/${posted.id}/watch`)
    await reply(carol, posted.id, 'Kim was great.')
    expect((await inbox(bob)).map((e) => e.type)).toEqual(['thread.reply'])
  })
})
