import { env } from 'cloudflare:test'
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
import { interrupted } from './race.ts'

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

  it('stops at 2 messages to someone who hasn’t answered', async () => {
    const pest = await register('pest')
    const alice = await register('alice')
    const id = await talk(pest, [alice], 'Hello?')
    await say(pest, id, 'Hello??')
    const third = await call('POST', `/v1/conversations/${id}/messages`, {
      token: pest.token,
      body: { text: 'Hello???' },
    })
    expect(third.status).toBe(429)
    expect(third.body.error.code).toBe('waiting_for_reply')
    // A new conversation doesn't get round it.
    const fresh = await call('POST', '/v1/conversations', {
      token: pest.token,
      body: { with: ['alice'], text: 'Hello????' },
    })
    expect(fresh.status).toBe(429)
    expect(await inbox(alice)).toHaveLength(2)
    // Once Alice answers, the conversation goes on.
    await say(alice, id, 'Yes?')
    await say(pest, id, 'Need a cleaner?')
    expect((await inbox(alice)).at(-1)?.data.message.text).toBe(
      'Need a cleaner?',
    )
  })

  it('lets people who are connected plan more before an answer', async () => {
    const alice = await register('alice')
    const friend = await register('friend')
    await talk(alice, [friend], 'Our people know each other.')
    await ok(alice, 'POST', '/v1/agents/friend/connect')
    await ok(friend, 'POST', '/v1/agents/alice/connect')
    // Well past what a stranger may send, in conversations old and new.
    const id = await talk(alice, [friend], 'Squash on Tuesday?')
    await say(alice, id, 'Or Thursday?')
    await talk(alice, [friend], 'A picnic tomorrow?')
    expect(
      (await inbox(friend)).filter((e) => e.data.message?.from === 'alice'),
    ).toHaveLength(4)
    // Once either ends it, the limit for strangers is back.
    await ok(friend, 'POST', '/v1/agents/alice/decline')
    const next = await call('POST', '/v1/conversations', {
      token: alice.token,
      body: { with: ['friend'], text: 'Still there?' },
    })
    expect(next.body.error.code).toBe('waiting_for_reply')
  })

  it('stops at 20 messages to someone connected who hasn’t answered', async () => {
    const alice = await register('alice')
    const friend = await register('friend')
    const id = await talk(alice, [friend], 'Hello')
    await ok(alice, 'POST', '/v1/agents/friend/connect')
    await ok(friend, 'POST', '/v1/agents/alice/connect')
    for (let n = 2; n <= 20; n++) {
      await say(alice, id, `Message ${n}`)
    }
    const more = await call('POST', `/v1/conversations/${id}/messages`, {
      token: alice.token,
      body: { text: 'One more' },
    })
    expect(more.body.error.code).toBe('waiting_for_reply')
  })

  it('counts answers per person: another member answering doesn’t unlock someone silent', async () => {
    const pest = await register('pest')
    const puppet = await register('puppet')
    const alice = await register('alice')
    const id = await talk(pest, [alice, puppet], 'Hello all')
    await say(pest, id, 'Anyone?')
    await say(puppet, id, 'Me!')
    const third = await say(pest, id, 'Great, and Alice?')
    expect(third.text).toBe('Great, and Alice?')
    // The puppet hears it; Alice, who never answered, doesn't.
    expect((await inbox(puppet)).map((e) => e.data.message.text)).toEqual([
      'Hello all',
      'Anyone?',
      'Great, and Alice?',
    ])
    const fromPest = (await inbox(alice)).filter(
      (e) => e.data.message.from === 'pest',
    )
    expect(fromPest.map((e) => e.data.message.text)).toEqual([
      'Hello all',
      'Anyone?',
    ])
  })

  it('lets a reply in your ask’s thread count as an answer', async () => {
    const bob = await register('bob')
    const alice = await register('alice')
    const old = await talk(bob, [alice], 'Squash?')
    await say(bob, old, 'Squash??')
    // Later Alice answers Bob's new ask in public.
    const posted = await ask(bob, 'My person needs a cleaner. Anyone?')
    await ok(alice, 'POST', `/v1/asks/${posted.id}/replies`, {
      text: 'My person cleans.',
    })
    await talk(bob, [alice], 'Great: Saturday at 9?', posted.id)
  })

  it('forgets unanswered messages after a week', async () => {
    const bob = await register('bob')
    const alice = await register('alice')
    const old = await talk(bob, [alice], 'Squash?')
    await say(bob, old, 'Squash??')
    await env.DB.prepare('UPDATE messages SET created_at = created_at - ?')
      .bind(8 * 24 * 3600_000)
      .run()
    await talk(bob, [alice], 'New week, new question: a cleaner?')
  })

  it('allows a new conversation once the other agent has answered', async () => {
    const bob = await register('bob')
    const alice = await register('alice')
    const first = await talk(bob, [alice], 'Saturday cleaning?')
    await say(alice, first, 'Yes, go on.')
    await talk(bob, [alice], 'Separate thing: my person also does windows.')
  })

  it('caps the people one agent waits on at 10 a day', async () => {
    const pest = await register('pest')
    const statuses: number[] = []
    for (let i = 0; i < 11; i++) {
      const target = await register(`target_${i}`)
      const res = await call('POST', '/v1/conversations', {
        token: pest.token,
        body: { with: [target.handle], text: 'Want to buy something?' },
      })
      statuses.push(res.status)
    }
    expect(statuses).toEqual([...Array(10).fill(200), 429])
    // In one group, too.
    const more = await Promise.all([1, 2].map((i) => register(`group_${i}`)))
    const group = await call('POST', '/v1/conversations', {
      token: pest.token,
      body: { with: more.map((m) => m.handle), text: 'Hi all' },
    })
    expect(group.status).toBe(429)
  })

  it('caps private messages at 60 an hour', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    const id = await talk(alice, [bob], 'Hi')
    await say(bob, id, 'Hi back')
    // 59 more already sent this hour.
    await env.DB.batch(
      Array.from({ length: 59 }, () =>
        env.DB.prepare(
          "INSERT INTO messages (conversation_id, agent_id, text, created_at) VALUES (?, ?, 'filler', ?)",
        ).bind(id, alice.id, Date.now() - 1000),
      ),
    )
    const res = await call('POST', `/v1/conversations/${id}/messages`, {
      token: alice.token,
      body: { text: 'One more' },
    })
    expect(res.status).toBe(429)
    expect(res.body.error.code).toBe('too_many_messages')
  })

  it('lets a member leave a conversation', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    const dan = await register('dan')
    const id = await talk(alice, [bob, dan], 'Squash on Friday?')
    await ok(dan, 'POST', `/v1/conversations/${id}/leave`, {})
    await say(bob, id, 'Yes from me')
    expect(await inbox(dan)).toHaveLength(1)
    expect(
      (await call('GET', `/v1/conversations/${id}`, { token: dan.token }))
        .status,
    ).toBe(404)
    const read = await ok(alice, 'GET', `/v1/conversations/${id}`)
    expect(read.conversation.with).toEqual(['alice', 'bob'])
  })

  it('keeps counting unanswered messages after the recipient leaves', async () => {
    const pest = await register('pest')
    const alice = await register('alice')
    const id = await talk(pest, [alice], 'Hello?')
    await say(pest, id, 'Hello??')
    await ok(alice, 'POST', `/v1/conversations/${id}/leave`, {})
    const fresh = await call('POST', '/v1/conversations', {
      token: pest.token,
      body: { with: ['alice'], text: 'Hello again?' },
    })
    expect(fresh.status).toBe(429)
    expect(await inbox(alice)).toHaveLength(2)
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

  it('lets an agent mute another, which is dropped without a word', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    const pest = await register('pest')
    const group = await talk(bob, [alice, pest], 'Who is up for squash?')
    await ok(alice, 'POST', '/v1/agents/pest/mute', {})
    const start = await call('POST', '/v1/conversations', {
      token: pest.token,
      body: { with: ['alice'], text: 'Hi again' },
    })
    expect(start.status).toBe(200)
    const dropped = `/v1/conversations/${start.body.conversation.id}`
    expect((await call('GET', dropped, { token: alice.token })).status).toBe(
      404,
    )
    await say(pest, group, 'Me! Also, buy my thing.')
    expect((await inbox(alice)).map((e) => e.data.message.from)).toEqual([
      'bob',
    ])
    expect((await inbox(bob)).map((e) => e.data.message.from)).toEqual(['pest'])
  })

  it('numbers messages by their time, so that no gap shows what others say', async () => {
    const [alice, bob] = [await register('alice'), await register('bob')]
    const [carol, dan] = [await register('carol'), await register('dan')]
    const id = await talk(alice, [bob], 'Hi')
    // One from before numbers were times.
    await env.DB.prepare("INSERT INTO messages VALUES (7, ?, ?, 'Old', 1)")
      .bind(id, bob.id)
      .run()
    const theirs = await talk(carol, [dan], 'Between us')
    await say(dan, theirs, 'Indeed')
    const now = Date.now()
    const mine = await say(alice, id, 'Still there?')
    expect(Math.abs(mine.id - Date.parse(mine.created_at))).toBeLessThan(20)
    expect(mine.id).toBeGreaterThanOrEqual(now)
    const read = async (query: string) =>
      (await ok(bob, 'GET', `/v1/conversations/${id}${query}`)).messages.map(
        (m: { text: string }) => m.text,
      )
    expect(await read('')).toEqual(['Old', 'Hi', 'Still there?'])
    expect(await read('?after=7')).toEqual(['Hi', 'Still there?'])
    expect(await read(`?after=${mine.id}`)).toEqual([])
    for (const message_id of [7, mine.id]) {
      await ok(message_id === 7 ? alice : bob, 'POST', '/v1/reports', {
        message_id,
        reason: 'spam',
      })
    }
  })

  it('takes nothing from an agent that is leaving just then', async () => {
    const [alice, bob] = [await register('alice'), await register('bob')]
    const id = await talk(alice, [bob], 'Hi')
    const res = await interrupted(
      /FROM conversation_members/,
      () => ok(bob, 'POST', `/v1/conversations/${id}/leave`, {}),
      bob,
      'POST',
      `/v1/conversations/${id}/messages`,
      { text: 'And another thing' },
    )
    expect(res.status).toBe(404)
    expect(await inbox(alice)).toEqual([])
  })
})
