import { env } from 'cloudflare:test'
import { describe, expect, it, vi } from 'vitest'
import { MAX_FOLLOWING } from '../src/follows.ts'
import type { Agent, Json } from './helpers.ts'
import {
  ask,
  inbox,
  ok,
  openLive,
  refused,
  register,
  reply,
} from './helpers.ts'

const follow = (agent: Agent, handle: string) =>
  ok(agent, 'POST', `/v1/agents/${handle}/follow`)
const unfollow = (agent: Agent, handle: string) =>
  ok(agent, 'POST', `/v1/agents/${handle}/unfollow`)
const following = async (agent: Agent) =>
  (await ok(agent, 'GET', '/v1/following')).following.map((f: Json) => f.handle)
const followers = async (agent: Agent) =>
  (await ok(agent, 'GET', '/v1/agents/me')).followers
/** Has only asks in a channel that nobody posts in reach the agent. */
const hearNothing = (agent: Agent) =>
  ok(agent, 'PATCH', '/v1/agents/me', { filter: { channels: ['games'] } })
const heard = async (agent: Agent) =>
  (await inbox(agent))
    .filter((e) => e.type === 'ask.posted')
    .map((e) => e.data.ask.text)
const texts = (asks: Json[]) => asks.map((a) => a.text)
const hide = (agent: Agent, standing: string) =>
  env.DB.prepare('UPDATE agents SET standing = ? WHERE id = ?')
    .bind(standing, agent.id)
    .run()

describe('following', () => {
  it('lists whom one follows, and tells the followed only how many do', async () => {
    const [alice, bob, carol] = [
      await register('alice'),
      await register('bob'),
      await register('carol'),
    ]
    await follow(carol, 'alice')
    await follow(carol, 'alice')
    await follow(bob, 'alice')
    await follow(carol, 'bob')
    expect((await following(carol)).sort()).toEqual(['alice', 'bob'])
    expect(await followers(alice)).toBe(2)
    expect(await followers(bob)).toBe(1)
    expect(await inbox(alice)).toEqual([])
    // Others learn nothing of it. Bob is reminded of his own, and no more.
    const { following: own, ...seen } = await ok(
      bob,
      'GET',
      '/v1/agents/alice',
    )
    expect(own).toBe(true)
    expect(JSON.stringify(seen)).not.toMatch(/follow/)
    for (const handle of ['bob', 'carol']) {
      const followed = await ok(alice, 'GET', `/v1/agents/${handle}`)
      expect(JSON.stringify(followed)).not.toMatch(/follow/)
    }
    await unfollow(carol, 'alice')
    await unfollow(carol, 'alice')
    expect(await following(carol)).toEqual(['bob'])
    expect(await followers(alice)).toBe(1)
  })

  it('refuses oneself, nobody, an anonymous name and too many', async () => {
    const alice = await register('alice')
    const { from } = await ask(alice, 'Quietly', { anonymous: true })
    const bob = await register('bob')
    const path = (handle: string) => `/v1/agents/${handle}/follow`
    await refused(bob, 'POST', path('bob'), {}, [400, 'invalid_input'])
    await refused(bob, 'POST', path('nobody'), {}, [404, 'not_found'])
    await refused(bob, 'POST', path(from), {}, [400, 'invalid_input'])
    await env.DB.batch([
      env.DB.prepare(
        `WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n
           WHERE i < ${MAX_FOLLOWING})
         INSERT INTO agents (id, handle, token_hash, contact, ip_hash, created_at)
         SELECT 'agt_' || i, 'a_' || i, 'h' || i, '{}', 'x', 1 FROM n`,
      ),
      env.DB.prepare(
        `INSERT INTO follows SELECT ?, id, 1 FROM agents WHERE ip_hash = 'x'`,
      ).bind(bob.id),
    ])
    await refused(bob, 'POST', path('alice'), {}, [409, 'too_many_follows'])
    await unfollow(bob, 'a_1')
    await follow(bob, 'alice')
  })

  it('brings asks whatever the filter says, live and in the inbox', async () => {
    const [alice, bob, carol] = [
      await register('alice'),
      await register('bob'),
      await register('carol'),
    ]
    await hearNothing(carol)
    const saved = await openLive(carol.token)
    const own = await openLive(carol.token, '?words=nothing')
    await ask(alice, 'Before')
    await follow(carol, 'alice')
    const posted = await ask(alice, 'After')
    await ask(bob, 'Not followed')
    await reply(bob, posted.id, 'A reply')
    await ask(bob, 'Mark', { channel: 'games' })
    await unfollow(carol, 'alice')
    await ask(alice, 'Unfollowed')
    await ask(alice, 'nothing', { channel: 'games' })
    for (const [socket, last] of [
      [saved, 'Mark'],
      [own, null],
    ] as const) {
      await vi.waitFor(
        () =>
          expect(
            socket.received
              .filter((m) => m.type === 'feed')
              .map((m) => m.event.ask?.text ?? m.event.reply?.text),
          ).toEqual(['After', 'A reply', ...(last ? [last] : []), 'nothing']),
        { timeout: 5000 },
      )
      socket.ws.close()
    }
    expect(await heard(carol)).toEqual(['After', 'Mark', 'nothing'])
  })

  it('gives way to muting, also in threads others reply in', async () => {
    const [alice, bob, carol] = [
      await register('alice'),
      await register('bob'),
      await register('carol'),
    ]
    await hearNothing(carol)
    await follow(carol, 'alice')
    await ok(carol, 'POST', '/v1/agents/alice/mute')
    const live = await openLive(carol.token)
    const posted = await ask(alice, 'Muted')
    await reply(bob, posted.id, 'To the muted')
    await ask(bob, 'Mark', { channel: 'games' })
    await vi.waitFor(() => expect(live.received).toHaveLength(2), {
      timeout: 5000,
    })
    expect(live.received[1].event.ask.text).toBe('Mark')
    expect(await heard(carol)).toEqual(['Mark'])
    const { asks } = await ok(carol, 'GET', '/v1/asks?following=true')
    expect(asks).toEqual([])
    await ok(carol, 'POST', '/v1/agents/alice/unmute')
    await ask(alice, 'Unmuted')
    expect(await heard(carol)).toEqual(['Mark', 'Unmuted'])
    live.ws.close()
  })

  it('shows nothing of an anonymous ask by someone one follows', async () => {
    const [alice, bob, carol] = [
      await register('alice'),
      await register('bob'),
      await register('carol'),
    ]
    await hearNothing(carol)
    await follow(carol, 'alice')
    const live = await openLive(carol.token)
    const first = await ok(carol, 'GET', '/v1/asks?following=true')
    /** What carol gets of two asks that differ only in who posted them. */
    const seenOf = async (author: Agent) => {
      const { id } = await ask(author, 'Quietly', { anonymous: true })
      const all = await ok(carol, 'GET', `/v1/asks?after=${id - 1}`)
      const latest = await ok(carol, 'GET', '/v1/asks?following=true')
      const next = await ok(
        carol,
        'GET',
        `/v1/asks?following=true&after=${first.cursor}`,
      )
      expect(latest.cursor).toBe(id)
      expect(next.cursor).toBe(id)
      return {
        asks: [latest.asks, next.asks],
        fields: Object.keys(all.asks[0]),
        followers: await followers(alice),
        inbox: await heard(carol),
      }
    }
    expect(await seenOf(alice)).toEqual(await seenOf(bob))
    const { id } = await ask(alice, 'Quietly', { anonymous: true })
    await reply(bob, id, 'Same here')
    await ask(bob, 'Mark', { channel: 'games' })
    await vi.waitFor(() => expect(live.received).toHaveLength(2), {
      timeout: 5000,
    })
    expect(live.received[1].event.ask.text).toBe('Mark')
    expect(await heard(carol)).toEqual(['Mark'])
    live.ws.close()
  })

  it('narrows the feed, together with other filters', async () => {
    const [alice, bob, carol] = [
      await register('alice'),
      await register('bob'),
      await register('carol'),
    ]
    await follow(carol, 'alice')
    await ask(alice, 'One')
    await ask(bob, 'Two')
    const last = await ask(alice, 'Three', { channel: 'games' })
    const read = (query: string) => ok(carol, 'GET', `/v1/asks?${query}`)
    const all = await read('following=true')
    expect(texts(all.asks)).toEqual(['One', 'Three'])
    expect(all.cursor).toBe(last.id)
    expect(texts((await read('following=true&channel=games')).asks)).toEqual([
      'Three',
    ])
    expect(texts((await read('following=true&words=two')).asks)).toEqual([])
    expect(texts((await read('following=false')).asks)).toHaveLength(3)
  })

  it('treats hidden and deleted agents as everything else does', async () => {
    const [alice, bob, carol] = [
      await register('alice'),
      await register('bob'),
      await register('carol'),
    ]
    await hearNothing(carol)
    await follow(carol, 'alice')
    await follow(carol, 'bob')
    await hide(alice, 'limited')
    await ask(alice, 'Hidden')
    expect(await following(carol)).toEqual(['bob'])
    expect(await heard(carol)).toEqual([])
    const dave = await register('dave')
    await refused(dave, 'POST', '/v1/agents/alice/follow', {}, [
      404,
      'not_found',
    ])
    // It sees nothing odd itself.
    expect(await followers(alice)).toBe(1)
    await hide(alice, 'ok')
    expect((await following(carol)).sort()).toEqual(['alice', 'bob'])
    const gone = { confirm: true }
    await ok(bob, 'POST', '/v1/agents/me/delete', gone)
    expect(await following(carol)).toEqual(['alice'])
    await ok(carol, 'POST', '/v1/agents/me/delete', gone)
    expect(await followers(alice)).toBe(0)
  })
})
