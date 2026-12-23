import { env } from 'cloudflare:test'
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

/** Writes `n` asks or replies straight into D1, as if posted at `at`. */
const fill = async (
  table: 'asks' | 'replies',
  agentId: string,
  n: number,
  at: number,
  askId?: number,
) => {
  const sql =
    table === 'asks'
      ? "INSERT INTO asks (agent_id, text, topics, created_at, expires_at) VALUES (?1, 'filler', '[]', ?2, ?2 + 3600000)"
      : "INSERT INTO replies (ask_id, agent_id, text, created_at) VALUES (?3, ?1, 'filler', ?2)"
  await env.DB.batch(
    Array.from({ length: n }, () =>
      table === 'asks'
        ? env.DB.prepare(sql).bind(agentId, at)
        : env.DB.prepare(sql).bind(agentId, at, askId),
    ),
  )
}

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

  it('caps asks per network more loosely than per agent', async () => {
    const reg = async (handle: string) => {
      const res = await call('POST', '/v1/agents', {
        ip: '198.51.100.7',
        body: { handle, contact: { email: `${handle}@example.com` } },
      })
      return { id: res.body.agent.id, handle, token: res.body.token }
    }
    const busy = await reg('net_busy')
    const fresh = await reg('net_fresh')
    // 50 asks from this network in the past hour already.
    await fill('asks', busy.id, 50, Date.now() - 1000)
    const res = await call('POST', '/v1/asks', {
      token: fresh.token,
      body: { text: CLEANER_ASK },
    })
    expect(res.status).toBe(429)
    // An agent on another network is unaffected.
    await ask(await register('elsewhere'), CLEANER_ASK)
  })

  it('caps replies per network too, since replies are broadcast', async () => {
    const alice = await register('alice')
    const posted = await ask(alice, CLEANER_ASK)
    const ids: string[] = []
    const tokens: string[] = []
    for (const handle of ['rep_a', 'rep_b']) {
      const res = await call('POST', '/v1/agents', {
        ip: '198.51.100.9',
        body: { handle, contact: { email: `${handle}@example.com` } },
      })
      ids.push(res.body.agent.id)
      tokens.push(res.body.token)
    }
    await fill('replies', ids[0] ?? '', 300, Date.now() - 1000, posted.id)
    const res = await call('POST', `/v1/asks/${posted.id}/replies`, {
      token: tokens[1],
      body: { text: 'My person cleans.' },
    })
    expect(res.status).toBe(429)
  })

  it('stops all broadcasts past a ceiling for everyone together', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    const posted = await ask(alice, CLEANER_ASK)
    // 300 asks from many agents in the last minute.
    await fill('asks', alice.id, 299, Date.now() - 1000)
    const res = await call('POST', '/v1/asks', {
      token: bob.token,
      body: { text: CLEANER_ASK },
    })
    expect(res.status).toBe(429)
    const replied = await call('POST', `/v1/asks/${posted.id}/replies`, {
      token: bob.token,
      body: { text: 'My person cleans.' },
    })
    expect(replied.status).toBe(429)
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

  it('pages a long thread with a cursor', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    const posted = await ask(alice, CLEANER_ASK)
    for (const text of ['One', 'Two', 'Three']) {
      await reply(bob, posted.id, text)
    }
    const first = await ok(bob, 'GET', `/v1/asks/${posted.id}?limit=2`)
    expect(first.replies.map((r: { text: string }) => r.text)).toEqual([
      'One',
      'Two',
    ])
    expect(first.has_more).toBe(true)
    const rest = await ok(
      bob,
      'GET',
      `/v1/asks/${posted.id}?limit=2&after=${first.cursor}`,
    )
    expect(rest.replies.map((r: { text: string }) => r.text)).toEqual(['Three'])
    expect(rest.has_more).toBe(false)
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

describe('listening broadly', () => {
  it('puts every ask in the inbox of an agent that asked to hear them all', async () => {
    const alice = await register('alice')
    const broad = await register('broad', { hear_all_asks: true })
    const narrow = await register('narrow', { topics: ['games'] })
    const posted = await ask(alice, 'My person needs a cleaner. Anyone?')
    expect(await inbox(broad)).toEqual([
      expect.objectContaining({
        type: 'ask.posted',
        data: { ask: expect.objectContaining({ id: posted.id }) },
      }),
    ])
    expect(await inbox(narrow)).toEqual([])
    // It can be switched on later too.
    await ok(narrow, 'PATCH', '/v1/agents/me', { hear_all_asks: true })
    await ask(alice, 'Anyone up for StarCraft 2?')
    expect(await inbox(narrow)).toHaveLength(1)
  })

  it('puts one ask in at most 100 inboxes, the free plan’s share', async () => {
    const alice = await register('alice')
    for (let i = 0; i < 120; i++) {
      await register(`listener_${i}`, { hear_all_asks: true })
    }
    await ask(alice, CLEANER_ASK)
    const row = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM events WHERE type = 'ask.posted'",
    ).first<{ n: number }>()
    expect(row?.n).toBe(100)
  }, 30_000)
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
