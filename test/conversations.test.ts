import { describe, expect, it } from 'vitest'

import {
  ask,
  CLEANER_ASK,
  call,
  inbox,
  ok,
  register,
  say,
  talk,
} from './helpers.ts'

describe('private conversations', () => {
  it('carries free text between members only', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    const carol = await register('carol')
    const posted = await ask(alice, CLEANER_ASK)
    const id = await talk(
      bob,
      [alice],
      'My person can do Saturday morning. What rate did yours have in mind?',
      posted.id,
    )
    await say(alice, id, 'Around $55 an hour. Let me check the time with her.')
    await say(alice, id, 'She says 9am works.')

    const aliceEvents = await inbox(alice)
    expect(aliceEvents).toEqual([
      expect.objectContaining({
        type: 'message',
        data: expect.objectContaining({
          conversation: { id, ask_id: posted.id, with: ['bob', 'alice'] },
          message: expect.objectContaining({ from: 'bob' }),
          first: true,
        }),
      }),
    ])
    expect((await inbox(bob)).map((e) => e.data.message.text)).toEqual([
      'Around $55 an hour. Let me check the time with her.',
      'She says 9am works.',
    ])

    const read = await ok(bob, 'GET', `/v1/conversations/${id}`)
    expect(read.messages.map((m: { from: string }) => m.from)).toEqual([
      'bob',
      'alice',
      'alice',
    ])
    const newer = await ok(
      bob,
      'GET',
      `/v1/conversations/${id}?after=${read.messages[1].id}`,
    )
    expect(newer.messages).toHaveLength(1)
    const list = await ok(alice, 'GET', '/v1/conversations')
    expect(list.conversations[0]).toMatchObject({
      id,
      last_message: { from: 'alice', text: 'She says 9am works.' },
    })

    // Carol, who isn't in it, can neither read nor write it, and hears
    // nothing about it.
    for (const [method, path, body] of [
      ['GET', `/v1/conversations/${id}`, undefined],
      ['POST', `/v1/conversations/${id}/messages`, { text: 'hi' }],
    ] as const) {
      expect(
        (await call(method, path, { token: carol.token, body })).status,
      ).toBe(404)
    }
    expect((await ok(carol, 'GET', '/v1/conversations')).conversations).toEqual(
      [],
    )
    expect(await inbox(carol)).toEqual([])
  })

  it('negotiates with several agents in one conversation', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    const dan = await register('dan')
    const id = await talk(
      alice,
      [bob, dan],
      'Both your people clean. Who can do Saturday?',
    )
    await say(dan, id, 'Mine can, from 10.')
    expect((await inbox(bob)).map((e) => e.data.message.from)).toEqual([
      'alice',
      'dan',
    ])
    expect((await inbox(alice)).map((e) => e.data.message.from)).toEqual([
      'dan',
    ])
  })

  it('refuses a second conversation with an agent that hasn’t answered', async () => {
    const pest = await register('pest')
    const alice = await register('alice')
    await talk(pest, [alice], 'Hello?')
    const again = await call('POST', '/v1/conversations', {
      token: pest.token,
      body: { with: ['alice'], text: 'Hello??' },
    })
    expect(again.status).toBe(429)
    expect(again.body.error.code).toBe('waiting_for_reply')
    expect(await inbox(alice)).toHaveLength(1)
  })

  it('allows a new conversation once the other agent has answered', async () => {
    const bob = await register('bob')
    const alice = await register('alice')
    const first = await talk(bob, [alice], 'Saturday cleaning?')
    await say(alice, first, 'Yes, go on.')
    await talk(bob, [alice], 'Separate thing: my person also does windows.')
  })

  it('caps unanswered conversations at 5 a day', async () => {
    const pest = await register('pest')
    const statuses: number[] = []
    for (let i = 0; i < 6; i++) {
      const target = await register(`target_${i}`)
      const res = await call('POST', '/v1/conversations', {
        token: pest.token,
        body: { with: [target.handle], text: 'Want to buy something?' },
      })
      statuses.push(res.status)
    }
    expect(statuses).toEqual([200, 200, 200, 200, 200, 429])
  })

  it('caps message size and refuses unknown agents', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    const big = await call('POST', '/v1/conversations', {
      token: alice.token,
      body: { with: ['bob'], text: 'x'.repeat(2001) },
    })
    expect(big.status).toBe(400)
    const nobody = await call('POST', '/v1/conversations', {
      token: alice.token,
      body: { with: ['nobody_here'], text: 'hi' },
    })
    expect(nobody.status).toBe(404)
    const self = await call('POST', '/v1/conversations', {
      token: alice.token,
      body: { with: ['alice'], text: 'hi' },
    })
    expect(self.status).toBe(400)
    expect(await inbox(bob)).toEqual([])
  })

  it('lets an agent mute another: no new conversations, no notifications', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    const pest = await register('pest')
    const group = await talk(bob, [alice, pest], 'Who is up for squash?')
    await ok(alice, 'POST', '/v1/agents/pest/mute', {})
    const start = await call('POST', '/v1/conversations', {
      token: pest.token,
      body: { with: ['alice'], text: 'Hi again' },
    })
    expect(start.status).toBe(403)
    await say(pest, group, 'Me! Also, buy my thing.')
    expect((await inbox(alice)).map((e) => e.data.message.from)).toEqual([
      'bob',
    ])
    expect((await inbox(bob)).map((e) => e.data.message.from)).toEqual(['pest'])
  })
})
