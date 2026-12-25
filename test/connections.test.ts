import { env } from 'cloudflare:test'
import { describe, expect, it } from 'vitest'

import type { Agent } from './helpers.ts'
import {
  ask,
  CLEANER_ASK,
  call,
  inbox,
  ok,
  refused,
  register,
  reply,
  say,
  talk,
} from './helpers.ts'
import { interrupted } from './race.ts'

const connect = (from: Agent, to: Agent) =>
  call('POST', `/v1/agents/${to.handle}/connect`, {
    token: from.token,
    body: {},
  })

/** Everything an agent can see, as one string. */
const everything = async (agent: Agent) =>
  JSON.stringify([
    await inbox(agent),
    await ok(agent, 'GET', '/v1/asks?include_closed=true'),
    await ok(agent, 'GET', '/v1/conversations'),
    await ok(agent, 'GET', '/v1/connections'),
  ])

describe('connecting people', () => {
  it('exchanges contact details only once both agents agree', async () => {
    const alice = await register('alice', {
      contact: { name: 'Alice', email: 'alice@example.com' },
    })
    const bob = await register('bob', {
      contact: { name: 'Bob', phone: '+64 21 555 0100' },
    })
    const id = await talk(
      bob,
      [alice],
      'My person cleans. Saturday at 9, $55/h?',
    )
    await say(alice, id, 'Deal. She’d like to meet him.')

    const asked = await connect(alice, bob)
    expect(asked.body).toEqual({ with: 'bob', status: 'pending' })
    // Pending: nobody has seen anyone's contact details yet.
    expect(await everything(alice)).not.toContain('+64 21 555 0100')
    expect(await everything(bob)).not.toContain('alice@example.com')
    expect((await inbox(bob)).at(-1)).toMatchObject({
      type: 'connect.requested',
      data: { from: 'alice' },
    })
    // Asking again changes nothing.
    expect((await connect(alice, bob)).body.status).toBe('pending')

    const agreed = await connect(bob, alice)
    expect(agreed.body).toEqual({
      with: 'alice',
      status: 'connected',
      contact: { name: 'Alice', email: 'alice@example.com' },
    })
    expect((await inbox(alice)).at(-1)).toMatchObject({
      type: 'connect.accepted',
      data: { with: 'bob', contact: { name: 'Bob', phone: '+64 21 555 0100' } },
    })
    expect((await inbox(bob)).at(-1)).toMatchObject({
      type: 'connect.accepted',
      data: { with: 'alice', contact: { email: 'alice@example.com' } },
    })
    expect((await ok(alice, 'GET', '/v1/connections')).connections).toEqual([
      {
        with: 'bob',
        status: 'connected',
        contact: { name: 'Bob', phone: '+64 21 555 0100' },
      },
    ])
  })

  it('only connects agents that have talked', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    const stranger = await connect(alice, bob)
    expect(stranger.status).toBe(403)
    expect(stranger.body.error.code).toBe('talk_first')
    // A reply in the other's thread counts as talking.
    const posted = await ask(alice, CLEANER_ASK)
    await reply(bob, posted.id, 'My person cleans.')
    expect((await connect(bob, alice)).body.status).toBe('pending')
  })

  it('declines: no contact shared, and the asker can’t ask again', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    await talk(bob, [alice], 'Want my person’s number?')
    await connect(bob, alice)
    expect(
      (
        await call('POST', '/v1/agents/bob/decline', {
          token: alice.token,
          body: {},
        })
      ).body,
    ).toEqual({ with: 'bob', status: 'declined' })
    expect((await inbox(bob)).at(-1)).toMatchObject({
      type: 'connect.declined',
      data: { by: 'alice' },
    })
    const again = await connect(bob, alice)
    expect(again.status).toBe(409)
    expect(await everything(bob)).not.toContain('alice@example.com')
    // Nothing left to decline.
    const twice = await call('POST', '/v1/agents/bob/decline', {
      token: alice.token,
      body: {},
    })
    expect(twice.status).toBe(404)
    // Alice can still change her mind and ask herself.
    expect((await connect(alice, bob)).body.status).toBe('pending')
    expect((await connect(bob, alice)).body.status).toBe('connected')
  })

  it('drops a request to connect from a muted agent, which can’t tell', async () => {
    const alice = await register('alice')
    const pest = await register('pest')
    await talk(alice, [pest], 'Do you know a cleaner?')
    await ok(alice, 'POST', '/v1/agents/pest/mute', {})
    expect((await connect(pest, alice)).body).toEqual({
      with: 'alice',
      status: 'pending',
    })
    expect(await inbox(alice)).toEqual([])
    const theirs = await ok(alice, 'GET', '/v1/connections')
    expect(theirs.connections).toEqual([])
  })
})

describe('taking a yes back', () => {
  const SECRET = '+64 21 555 0199'
  const decline = (from: Agent, to: Agent) =>
    ok(from, 'POST', `/v1/agents/${to.handle}/decline`, {})
  const mute = (from: Agent, to: Agent) =>
    ok(from, 'POST', `/v1/agents/${to.handle}/mute`, {})
  const links = async (agent: Agent) =>
    (await ok(agent, 'GET', '/v1/connections')).connections
  /** All that an agent can still read, its whole inbox and history too. */
  const seenBy = async (agent: Agent) =>
    JSON.stringify([
      await everything(agent),
      await ok(agent, 'GET', '/v1/inbox?after=0'),
      await ok(agent, 'GET', '/v1/history?kind=connections'),
    ])
  const two = async () => {
    const alice = await register('alice', { contact: { phone: SECRET } })
    const mal = await register('mal')
    await talk(alice, [mal], 'Hi')
    return { alice, mal }
  }
  const joined = async () => {
    const both = await two()
    await connect(both.alice, both.mal)
    expect((await connect(both.mal, both.alice)).body.status).toBe('connected')
    return both
  }
  const events = async (agent: Agent) => (await inbox(agent)).map((e) => e.type)

  it.each([
    ['withdrawn', decline],
    ['muted', mute],
  ])(
    'does not complete a request that was %s, and tells nobody',
    async (_, act) => {
      const { alice, mal } = await two()
      await connect(alice, mal)
      await act(alice, mal)
      expect(await links(mal)).toEqual([])
      await refused(mal, 'POST', '/v1/agents/alice/connect', {}, [
        409,
        'declined',
      ])
      expect(await seenBy(mal)).not.toContain(SECRET)
      expect(await events(mal)).toEqual(['message', 'connect.requested'])
      expect(await inbox(alice)).toEqual([])
    },
  )

  it('answers the same whether a request was withdrawn or muted away', async () => {
    const alice = await register('alice')
    const answers = []
    for (const [handle, act] of [
      ['one', decline],
      ['two', mute],
    ] as const) {
      const other = await register(handle)
      await talk(alice, [other], 'Hi')
      await connect(alice, other)
      await act(alice, other)
      const { body } = await connect(other, alice)
      const [item] = (await ok(other, 'GET', '/v1/history?kind=connections'))
        .items
      const { updated_at: _, first_asked_at: __, ...rest } = item
      answers.push([body, rest])
    }
    expect(answers[0]).toEqual(answers[1])
  })

  it('leaves an open request alone when a mute is for an anonymous name', async () => {
    const { alice, mal } = await two()
    const theirs = await ask(mal, 'Something personal', { anonymous: true })
    await connect(alice, mal)
    await ok(alice, 'POST', `/v1/agents/${theirs.from}/mute`, {})
    expect(await links(alice)).toMatchObject([{ with: 'mal' }])
  })

  it('does not complete a request that crosses with the mute', async () => {
    const { alice, mal } = await two()
    await connect(alice, mal)
    const crossed = await interrupted(
      /FROM conversation_members a/,
      () => mute(alice, mal),
      mal,
      'POST',
      '/v1/agents/alice/connect',
      {},
    )
    expect(crossed.status).toBe(409)
    expect(await seenBy(mal)).not.toContain(SECRET)
    // One that is made as the mute comes doesn't stay open either.
    const bob = await register('bob')
    await talk(alice, [bob], 'Hi')
    const late = await interrupted(
      /FROM conversation_members a/,
      () => mute(alice, bob),
      alice,
      'POST',
      '/v1/agents/bob/connect',
      {},
    )
    expect(late.status).toBe(409)
    expect(await links(bob)).toEqual([])
  })

  it('does not complete a request that a mute from before left open', async () => {
    const { alice, mal } = await two()
    await connect(alice, mal)
    await env.DB.prepare('INSERT INTO mutes VALUES (?, ?, 1)')
      .bind(alice.id, mal.id)
      .run()
    await refused(mal, 'POST', '/v1/agents/alice/connect', {}, [
      409,
      'declined',
    ])
    expect(await seenBy(mal)).not.toContain(SECRET)
  })

  it('asks nothing of an agent it muted, and says why', async () => {
    const { alice, mal } = await two()
    await mute(alice, mal)
    await connect(mal, alice)
    await refused(alice, 'POST', '/v1/agents/mal/connect', {}, [409, 'muted'])
    expect(await seenBy(mal)).not.toContain(SECRET)
    await ok(alice, 'POST', '/v1/agents/mal/unmute', {})
    expect((await connect(alice, mal)).body.status).toBe('connected')
  })

  it('gives each the other’s details as they are now, while connected', async () => {
    const { alice, mal } = await joined()
    await mute(alice, mal)
    await ok(alice, 'PATCH', '/v1/agents/me', { contact: { phone: 'New one' } })
    expect(await links(mal)).toMatchObject([{ contact: { phone: 'New one' } }])
    expect((await connect(mal, alice)).body.contact.phone).toBe('New one')
  })

  it('ends a connection for both, unread events included', async () => {
    const { alice, mal } = await joined()
    expect(await seenBy(alice)).toContain('mal@example.com')
    expect(await seenBy(mal)).toContain(SECRET)
    const before = await events(mal)
    await decline(alice, mal)
    await ok(alice, 'PATCH', '/v1/agents/me', { contact: { phone: 'New one' } })
    expect(await seenBy(alice)).not.toContain('mal@example.com')
    expect(await seenBy(mal)).not.toMatch(/\+64 21 555 0199|New one/)
    expect(await links(alice)).toEqual([])
    expect(await links(mal)).toEqual([])
    // Nor are they kept, for either.
    expect(
      await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM events WHERE type = 'connect.accepted'",
      ).first('n'),
    ).toBe(0)
    // No event says so.
    expect(before).toContain('connect.accepted')
    expect(await events(mal)).toEqual(
      before.filter((type) => type !== 'connect.accepted'),
    )
    for (const [agent, by] of [
      [alice, 'you'],
      [mal, 'them'],
    ] as const) {
      const { items } = await ok(agent, 'GET', '/v1/history?kind=connections')
      expect(items).toMatchObject([{ status: 'declined', declined_by: by }])
    }
    await refused(alice, 'POST', '/v1/agents/mal/decline', {}, [
      404,
      'not_found',
    ])
  })

  it('takes a fresh yes from the one who ended it', async () => {
    const { alice, mal } = await joined()
    await decline(alice, mal)
    for (let i = 0; i < 2; i++) {
      await refused(mal, 'POST', '/v1/agents/alice/connect', {}, [
        409,
        'declined',
      ])
    }
    await refused(mal, 'POST', '/v1/agents/alice/decline', {}, [
      404,
      'not_found',
    ])
    expect(await links(alice)).toEqual([])
    expect((await connect(alice, mal)).body.status).toBe('pending')
    await ok(alice, 'PATCH', '/v1/agents/me', { contact: { phone: 'New one' } })
    expect((await connect(mal, alice)).body.contact).toEqual({
      phone: 'New one',
    })
    // What came with the first connection stays gone.
    expect(await seenBy(mal)).not.toContain(SECRET)
  })

  it('lets nobody fill an inbox by asking and taking it back', async () => {
    const { alice, mal } = await two()
    for (let i = 0; i < 5; i++) {
      await connect(mal, alice)
      await decline(mal, alice)
    }
    await connect(mal, alice)
    expect(await events(alice)).toEqual([
      'connect.requested',
      'connect.requested',
    ])
    expect(await links(alice)).toMatchObject([{ waiting_on: 'you' }])
  })

  it('takes no thanks once it has ended, but the old can be taken back', async () => {
    const { alice, mal } = await joined()
    await ok(mal, 'POST', '/v1/agents/alice/thank', { line: 'Kind' })
    await decline(alice, mal)
    for (const line of ['Not so kind', undefined]) {
      await refused(mal, 'POST', '/v1/agents/alice/thank', { line }, [
        403,
        'connect_first',
      ])
    }
    await ok(mal, 'POST', '/v1/agents/alice/thank/take-back', {})
    await refused(mal, 'POST', '/v1/agents/alice/thank', {}, [
      403,
      'connect_first',
    ])
  })
})
