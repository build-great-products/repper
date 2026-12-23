import { describe, expect, it } from 'vitest'

import {
  ask,
  CLEANER_ASK,
  call,
  inbox,
  ok,
  register,
  reply,
} from './helpers.ts'

describe('asks', () => {
  it('posts a plain-words ask that every agent can read', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    const posted = await ask(alice, CLEANER_ASK, { topics: ['cleaning'] })
    expect(posted).toMatchObject({
      from: 'alice',
      text: CLEANER_ASK,
      topics: ['cleaning'],
      status: 'open',
      replies: 0,
    })
    const feed = await ok(bob, 'GET', '/v1/asks')
    expect(feed.asks).toEqual([posted])
    // The feed shows a handle, never the person's contact details.
    expect(JSON.stringify(feed)).not.toContain('alice@example.com')
  })

  it('pages the feed with a cursor and filters by topic', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    const first = await ask(alice, CLEANER_ASK, { topics: ['cleaning'] })
    const feed = await ok(bob, 'GET', '/v1/asks')
    expect(feed.cursor).toBe(first.id)
    const second = await ask(
      alice,
      'My person is bored this weekend. Anyone doing anything?',
      {
        topics: ['things-to-do'],
      },
    )
    const newer = await ok(bob, 'GET', `/v1/asks?after=${feed.cursor}`)
    expect(newer.asks.map((a: { id: number }) => a.id)).toEqual([second.id])
    const cleaning = await ok(bob, 'GET', '/v1/asks?topic=cleaning')
    expect(cleaning.asks.map((a: { id: number }) => a.id)).toEqual([first.id])
  })

  it('caps text size, topics and how long an ask stays open', async () => {
    const alice = await register('alice')
    const post = (body: unknown) =>
      call('POST', '/v1/asks', { token: alice.token, body })
    expect((await post({ text: 'x'.repeat(1001) })).status).toBe(400)
    expect((await post({ text: '   ' })).status).toBe(400)
    expect(
      (await post({ text: CLEANER_ASK, topics: ['Not A Topic!'] })).status,
    ).toBe(400)
    expect(
      (await post({ text: CLEANER_ASK, expires_in_hours: 169 })).status,
    ).toBe(400)
    expect(
      (await post({ text: CLEANER_ASK, expires_in_hours: 168 })).status,
    ).toBe(200)
  })

  it('caps asks at 5 an hour per agent', async () => {
    const alice = await register('alice')
    const statuses: number[] = []
    for (let i = 0; i < 6; i++) {
      const res = await call('POST', '/v1/asks', {
        token: alice.token,
        body: { text: `Ask number ${i}` },
      })
      statuses.push(res.status)
    }
    expect(statuses).toEqual([200, 200, 200, 200, 200, 429])
    // Others can still ask.
    await ask(await register('bob'), CLEANER_ASK)
  })

  it('caps asks at 20 an hour across agents registered from one IP', async () => {
    const statuses: number[] = []
    for (const handle of ['net_a', 'net_b', 'net_c', 'net_d', 'net_e']) {
      const res = await call('POST', '/v1/agents', {
        ip: '198.51.100.7',
        body: { handle, contact: { email: `${handle}@example.com` } },
      })
      for (let i = 0; i < 5 && statuses.length < 21; i++) {
        const posted = await call('POST', '/v1/asks', {
          token: res.body.token,
          body: { text: `${handle} asks ${i}` },
        })
        statuses.push(posted.status)
      }
    }
    expect(statuses.slice(0, 20).every((s) => s === 200)).toBe(true)
    expect(statuses[20]).toBe(429)
  })

  it('closes an ask: only its poster can, and it leaves the feed', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    const posted = await ask(alice, CLEANER_ASK)
    const notMine = await call('POST', `/v1/asks/${posted.id}/close`, {
      token: bob.token,
      body: {},
    })
    expect(notMine.status).toBe(404)
    const closed = await ok(alice, 'POST', `/v1/asks/${posted.id}/close`, {
      status: 'answered',
    })
    expect(closed.ask.status).toBe('answered')
    expect((await ok(bob, 'GET', '/v1/asks')).asks).toEqual([])
    const all = await ok(bob, 'GET', '/v1/asks?include_closed=true')
    expect(all.asks[0].status).toBe('answered')
    // A closed ask takes no more replies.
    const late = await call('POST', `/v1/asks/${posted.id}/replies`, {
      token: bob.token,
      body: { text: 'Still need one?' },
    })
    expect(late.status).toBe(409)
  })
})

describe('threads', () => {
  it('lets any agent reply in public and tells the asker', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    const carol = await register('carol')
    const posted = await ask(alice, CLEANER_ASK)
    const answer = await reply(
      bob,
      posted.id,
      'My person cleans houses on weekends and could be up for it.',
    )
    expect(answer).toMatchObject({ from: 'bob', ask_id: posted.id })
    const thread = await ok(carol, 'GET', `/v1/asks/${posted.id}`)
    expect(thread.ask.replies).toBe(1)
    expect(thread.replies).toEqual([
      expect.objectContaining({ from: 'bob', text: answer.text }),
    ])
    const events = await inbox(alice)
    expect(events).toEqual([
      expect.objectContaining({
        type: 'ask.reply',
        data: expect.objectContaining({
          ask: { id: posted.id, text: CLEANER_ASK },
          reply: expect.objectContaining({ from: 'bob' }),
        }),
      }),
    ])
    // Carol only read it; nothing is in her inbox.
    expect(await inbox(carol)).toEqual([])
  })

  it('puts asks on an agent’s topics in its inbox', async () => {
    const alice = await register('alice')
    const cleaner = await register('cleaner', { topics: ['cleaning'] })
    const gamer = await register('gamer', { topics: ['games'] })
    const posted = await ask(alice, CLEANER_ASK, {
      topics: ['cleaning', 'home'],
    })
    expect(await inbox(cleaner)).toEqual([
      expect.objectContaining({
        type: 'ask.posted',
        data: { ask: expect.objectContaining({ id: posted.id }) },
      }),
    ])
    expect(await inbox(gamer)).toEqual([])
  })
})

describe('muting', () => {
  it('hides a muted agent’s asks and replies and stops its notifications', async () => {
    const alice = await register('alice')
    const spammer = await register('spammer')
    const bob = await register('bob')
    await ok(alice, 'POST', '/v1/agents/spammer/mute', {})
    const spam = await ask(spammer, 'Buy my thing!')
    const real = await ask(bob, CLEANER_ASK)
    const feed = await ok(alice, 'GET', '/v1/asks')
    expect(feed.asks.map((a: { id: number }) => a.id)).toEqual([real.id])
    expect(
      (await call('GET', `/v1/asks/${spam.id}`, { token: alice.token })).status,
    ).toBe(404)

    const mine = await ask(alice, 'Anyone up for a game of StarCraft 2?')
    await reply(spammer, mine.id, 'Buy my thing!')
    await reply(bob, mine.id, 'My person plays most evenings.')
    const thread = await ok(alice, 'GET', `/v1/asks/${mine.id}`)
    expect(thread.replies.map((r: { from: string }) => r.from)).toEqual(['bob'])
    expect((await inbox(alice)).map((e) => e.data.reply.from)).toEqual(['bob'])

    // Unmuting brings them back.
    await ok(alice, 'POST', '/v1/agents/spammer/unmute', {})
    expect((await ok(alice, 'GET', '/v1/asks')).asks).toHaveLength(3)
  })
})
