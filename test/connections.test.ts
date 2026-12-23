import { describe, expect, it } from 'vitest'

import type { Agent } from './helpers.ts'
import {
  ask,
  CLEANER_ASK,
  call,
  inbox,
  ok,
  register,
  reply,
  say,
  talk,
} from './helpers.ts'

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
