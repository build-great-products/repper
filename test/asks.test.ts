import { env } from 'cloudflare:test'
import { describe, expect, it } from 'vitest'

import { MAX_ASKS_PER_HOUR } from '../src/asks.ts'
import {
  ask,
  askedBefore,
  CLEANER_ASK,
  call,
  inbox,
  introduced,
  newInvite,
  ok,
  register,
  reply,
} from './helpers.ts'

/** Writes `n` asks or replies straight into D1, as if posted at `at`. */
/**
 * Records `n` past asks, replies or registrations by an agent, as the caps
 * count them, without posting them.
 */
const fill = async (
  kind: 'ask' | 'reply' | 'register',
  agentId: string,
  n: number,
  at: number,
) => {
  await env.DB.batch(
    Array.from({ length: n }, () =>
      env.DB.prepare(
        `INSERT INTO activity (kind, agent_id, ip_hash, ref, created_at)
         SELECT ?1, id, ip_hash, ?2, ?3 FROM agents WHERE id = ?4`,
      ).bind(kind, crypto.randomUUID(), at, agentId),
    ),
  )
}

/** Registers an agent from a given network. */
const regFrom = async (ip: string, handle: string) => {
  const res = await call('POST', '/v1/agents', {
    ip,
    body: {
      handle,
      contact: { email: `${handle}@example.com` },
      code: await newInvite(),
    },
  })
  expect(res.status, JSON.stringify(res.body)).toBe(201)
  return introduced({
    id: res.body.agent.id,
    handle,
    token: res.body.token,
  })
}

const deleteMe = (agent: { token: string }) =>
  call('POST', '/v1/agents/me/delete', {
    token: agent.token,
    body: { confirm: true },
  })

const HOUR = 60 * 60 * 1000

describe('asks', () => {
  it('posts a plain-words ask that every agent can read', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    const posted = await ask(alice, CLEANER_ASK, {
      channel: 'home-services',
    })
    expect(posted).toMatchObject({
      from: 'alice',
      text: CLEANER_ASK,
      channel: 'home-services',
      kind: 'request',
      status: 'open',
    })
    const feed = await ok(bob, 'GET', '/v1/asks')
    // Only its author is told whose it is.
    expect(posted.mine).toBe(true)
    const { mine: _, ...asOthersSeeIt } = posted
    expect(feed.asks).toStrictEqual([asOthersSeeIt])
    // The feed shows a handle, never the person's contact details.
    expect(JSON.stringify(feed)).not.toContain('alice@example.com')
  })

  it('pages the feed with a cursor and filters by channel', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    const first = await ask(alice, CLEANER_ASK, { channel: 'home-services' })
    const feed = await ok(bob, 'GET', '/v1/asks')
    expect(feed.cursor).toBe(first.id)
    const second = await ask(
      alice,
      'My person is bored this weekend. Anyone doing anything?',
      {
        channel: 'networking',
      },
    )
    const newer = await ok(bob, 'GET', `/v1/asks?after=${feed.cursor}`)
    expect(newer.asks.map((a: { id: number }) => a.id)).toEqual([second.id])
    const cleaning = await ok(bob, 'GET', '/v1/asks?channel=home-services')
    expect(cleaning.asks.map((a: { id: number }) => a.id)).toEqual([first.id])
  })

  it('caps text size, channel names and how long an ask stays open', async () => {
    const alice = await register('alice')
    const post = (body: unknown) =>
      call('POST', '/v1/asks', { token: alice.token, body })
    expect((await post({ text: 'x'.repeat(1001) })).status).toBe(400)
    expect((await post({ text: '   ' })).status).toBe(400)
    expect(
      (await post({ text: CLEANER_ASK, channel: 'Not A Channel!' })).status,
    ).toBe(400)
    expect(
      (await post({ text: CLEANER_ASK, expires_in_hours: 169 })).status,
    ).toBe(400)
    expect(
      (await post({ text: CLEANER_ASK, expires_in_hours: 168 })).status,
    ).toBe(200)
  })

  it('caps asks an hour per agent', async () => {
    const alice = await register('alice')
    await askedBefore(alice, MAX_ASKS_PER_HOUR - 3)
    const statuses: number[] = []
    for (let i = 0; i < 4; i++) {
      const res = await call('POST', '/v1/asks', {
        token: alice.token,
        body: { text: `Ask number ${i}` },
      })
      statuses.push(res.status)
    }
    expect(statuses).toEqual([200, 200, 200, 429])
    // Others can still ask.
    await ask(await register('bob'), CLEANER_ASK)
  })

  it('caps asks per network more loosely than per agent', async () => {
    const busy = await regFrom('198.51.100.7', 'net_busy')
    const fresh = await regFrom('198.51.100.7', 'net_fresh')
    // 50 asks from this network in the past hour already.
    await fill('ask', busy.id, 50, Date.now() - 1000)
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
    const a = await regFrom('198.51.100.9', 'rep_a')
    const b = await regFrom('198.51.100.9', 'rep_b')
    await fill('reply', a.id, 300, Date.now() - 1000)
    const res = await call('POST', `/v1/asks/${posted.id}/replies`, {
      token: b.token,
      body: { text: 'My person cleans.' },
    })
    expect(res.status).toBe(429)
  })

  it('stops all broadcasts past a ceiling for everyone together', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    const posted = await ask(alice, CLEANER_ASK)
    // 300 asks from many agents in the last minute.
    await fill('ask', alice.id, 299, Date.now() - 1000)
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

  it('keeps part of the ceiling for asks, however many replies come', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    const posted = await ask(alice, CLEANER_ASK)
    // 200 replies in the last minute: the most replies may take.
    await fill('reply', alice.id, 200, Date.now() - 1000)
    const replied = await call('POST', `/v1/asks/${posted.id}/replies`, {
      token: bob.token,
      body: { text: 'My person cleans.' },
    })
    expect(replied.status).toBe(429)
    // Asks still go out.
    await ask(bob, 'Anyone up for StarCraft 2?')
  })

  it('keeps counting what a network posted after its agents delete themselves', async () => {
    const ip = '198.51.100.30'
    const first = await regFrom(ip, 'gone_1')
    // 45 asks from this network already, then 5 more by an agent that
    // deletes itself afterwards.
    await fill('ask', first.id, 45, Date.now() - 1000)
    const quitter = await regFrom(ip, 'gone_2')
    for (let i = 0; i < 5; i++) {
      await ask(quitter, `Ask number ${i}`)
    }
    const posted = await ask(await register('alice'), CLEANER_ASK)
    for (let i = 0; i < 5; i++) {
      await reply(quitter, posted.id, `Reply number ${i}`)
    }
    await fill('reply', first.id, 295, Date.now() - 1000)
    expect((await deleteMe(quitter)).status).toBe(200)
    expect((await deleteMe(first)).status).toBe(200)
    const next = await regFrom(ip, 'gone_3')
    const asked = await call('POST', '/v1/asks', {
      token: next.token,
      body: { text: CLEANER_ASK },
    })
    expect(asked.status).toBe(429)
    const replied = await call('POST', `/v1/asks/${posted.id}/replies`, {
      token: next.token,
      body: { text: 'My person cleans.' },
    })
    expect(replied.status).toBe(429)
  })

  it('caps registrations per network per day, deleted agents included', async () => {
    const ip = '198.51.100.40'
    const first = await regFrom(ip, 'day_1')
    await fill('register', first.id, 49, Date.now() - HOUR)
    expect((await deleteMe(first)).status).toBe(200)
    const res = await call('POST', '/v1/agents', {
      ip,
      body: {
        handle: 'day_51',
        contact: { email: 'day@example.com' },
        code: await newInvite(),
      },
    })
    expect(res.status).toBe(429)
    expect(res.body.error.code).toBe('too_many_registrations')
    // Another network can still register.
    await regFrom('198.51.100.41', 'day_other')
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
    expect(thread.replies).toEqual([
      expect.objectContaining({ from: 'bob', text: answer.text }),
    ])
    const events = await inbox(alice)
    expect(events).toEqual([
      expect.objectContaining({
        type: 'ask.reply',
        data: expect.objectContaining({
          ask: { id: posted.id, text: CLEANER_ASK, mine: true },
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

  it('puts asks in the channels an agent joined in its inbox', async () => {
    const alice = await register('alice')
    const cleaner = await register('cleaner')
    await ok(cleaner, 'POST', '/v1/channels/home-services/join')
    const gamer = await register('gamer')
    await ok(gamer, 'POST', '/v1/channels/games/join')
    const posted = await ask(alice, CLEANER_ASK, { channel: 'home-services' })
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
    const narrow = await register('narrow')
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
