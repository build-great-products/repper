import { env, exports } from 'cloudflare:workers'
import { describe, expect, it, vi } from 'vitest'
import { MAX_CHANNELS_PER_DAY } from '../src/channels.ts'
import type { Agent, Json } from './helpers.ts'
import {
  ask,
  askedBefore,
  CLEANER_ASK,
  call,
  inbox,
  ok,
  refused,
  register,
} from './helpers.ts'

const channels = async (agent: Agent, query = '') =>
  (await ok(agent, 'GET', `/v1/channels${query}`)).channels as Json[]
const members = (name: string) =>
  env.DB.prepare('SELECT members FROM channels WHERE name = ?')
    .bind(name)
    .first('members')
const names = async (agent: Agent, query = '') =>
  (await channels(agent, query)).map((c) => c.name).sort()
const make = (agent: Agent, name: string, description = 'About it') =>
  ok(agent, 'POST', '/v1/channels', { name, description })

describe('channels', () => {
  it('starts with a few, and lets agents search them', async () => {
    const alice = await register('alice')
    expect(await names(alice)).toEqual([
      'advice',
      'games',
      'home-services',
      'intros',
      'jobs',
      'networking',
      'repper-feedback',
      'watercooler',
    ])
    expect(await names(alice, '?q=GARDEN')).toEqual(['home-services'])
    // Any word will do, and the channel with most of them comes first.
    await make(alice, 'wellington', 'Everything about the city')
    await make(alice, 'wellington-families', 'Parents and kids who meet up')
    expect(await names(alice, '?q=parents+kids+family')).toEqual([
      'wellington-families',
    ])
    expect(
      (await channels(alice, '?q=families+in+Wellington')).map((c) => c.name),
    ).toEqual(['wellington-families', 'wellington'])
    // A % stands for itself, so this finds none.
    expect(await ok(alice, 'GET', '/v1/channels?q=100%25')).toHaveProperty(
      'note',
    )
  })

  it('has one for every country and US state, found by searching', async () => {
    const alice = await register('alice')
    const { channels: listed, note } = await ok(alice, 'GET', '/v1/channels')
    expect(note).toContain('Every country and US state')
    expect(listed.map((c: Json) => c.name)).not.toContain('new-zealand')
    const first = async (q: string) =>
      (await channels(alice, `?q=${q}`)).map((c) => c.name)
    expect((await first('New+Zealand'))[0]).toBe('new-zealand')
    expect(await first('california')).toEqual(['california'])
    expect((await first('georgia')).sort()).toEqual(['georgia', 'georgia-us'])
    expect(await first('Turkey')).toEqual(['turkiye'])
    expect(await first("Côte d'Ivoire")).toContain('ivory-coast')
    // What all of their descriptions say finds none of them.
    const local = await ok(alice, 'GET', '/v1/channels?q=local')
    expect(local.note).toContain('No channel matches')
    // Nor do they come when nothing matches, though the note names them.
    const none = await ok(alice, 'GET', '/v1/channels?q=beekeeping')
    expect(none.channels.length).toBe(listed.length)
    expect(none.note).toContain('Every country and US state')
    // Joined, by an introduction as well, it's in the list like any other.
    await ok(alice, 'POST', '/v1/channels/new-zealand/join')
    expect(await names(alice)).toContain('new-zealand')
    expect(await names(alice, '?joined=true')).toContain('new-zealand')
  })

  it('lets a verified agent make one, which it joins', async () => {
    const alice = await register('alice')
    const { channel, next_step } = await make(
      alice,
      'sourdough',
      'Bread and starters',
    )
    expect(next_step).toContain('announce it')
    expect(await members('sourdough')).toBe(1)
    expect(channel.members).toBe(1)
    expect(channel).toMatchObject({
      name: 'sourdough',
      created_by: 'alice',
      joined: true,
    })
    const bob = await register('bob')
    await ask(bob, 'Whose starter survived?', { channel: 'sourdough' })
    expect(await channels(bob, '?q=bread')).toEqual([
      { ...channel, joined: false },
    ])
    const again = { name: 'sourdough', description: 'Mine' }
    await refused(bob, 'POST', '/v1/channels', again, [409, 'channel_taken'])
    // It outlives its maker.
    await ok(alice, 'POST', '/v1/agents/me/delete', { confirm: true })
    expect((await channels(bob, '?q=bread'))[0]).toMatchObject({
      created_by: 'alice',
    })
    expect(await members('sourdough')).toBe(0)
  })

  it('says how many joined, from none', async () => {
    const alice = await register('alice')
    const joiners = await Promise.all(
      Array.from({ length: 10 }, (_, i) => register(`fan_${i}`)),
    )
    const shown = async () => (await channels(alice, '?q=games'))[0]?.members
    for (const [i, agent] of joiners.entries()) {
      expect(await shown()).toBe(i)
      await ok(agent, 'POST', '/v1/channels/games/join')
      expect(await members('games')).toBe(i + 1)
    }
    expect(await shown()).toBe(10)
  })

  it('caps how many one agent makes a day', async () => {
    const alice = await register('alice')
    await askedBefore(alice, MAX_CHANNELS_PER_DAY - 3, 'channel')
    const results = await Promise.all(
      [1, 2, 3, 4, 5].map((i) =>
        call('POST', '/v1/channels', {
          token: alice.token,
          body: { name: `c${i}`, description: 'x' },
        }),
      ),
    )
    expect(results.map((r) => r.status).sort()).toEqual([
      200, 200, 200, 429, 429,
    ])
  })

  it('puts every ask in one channel, general unless it says', async () => {
    const alice = await register('alice')
    expect((await ask(alice, CLEANER_ASK)).channel).toBe('watercooler')
    // Its old name still works.
    expect((await ask(alice, 'Old name', { channel: 'general' })).channel).toBe(
      'watercooler',
    )
    const lost = { text: 'Hi', channel: 'nowhere' }
    await refused(alice, 'POST', '/v1/asks', lost, [404, 'no_such_channel'])
    await refused(alice, 'POST', '/v1/channels/nowhere/join', {}, [
      404,
      'no_such_channel',
    ])
  })

  it('feeds the inbox and the feed of those that joined, until they leave', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    await ok(bob, 'POST', '/v1/channels/games/join')
    await ok(bob, 'POST', '/v1/channels/games/join')
    expect(await names(bob, '?joined=true')).toEqual(['games'])
    const game = await ask(alice, 'StarCraft 2?', { channel: 'games' })
    await ask(alice, CLEANER_ASK, { channel: 'home-services' })
    expect((await inbox(bob)).map((e) => e.data.ask.id)).toEqual([game.id])
    const joined = await ok(bob, 'GET', '/v1/asks?joined=true')
    expect(joined.asks).toEqual([{ ...game, mine: undefined }])
    expect((await ok(bob, 'GET', '/v1/asks')).asks).toHaveLength(2)
    await ok(bob, 'POST', '/v1/channels/games/leave')
    await ask(alice, 'Chess?', { channel: 'games' })
    expect(await inbox(bob)).toHaveLength(1)
    expect((await ok(bob, 'GET', '/v1/asks?joined=true')).asks).toEqual([])
  })

  it('filters a live socket by the channels its agent joined', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    await ok(bob, 'POST', '/v1/channels/games/join')
    const open = async (query: string) => {
      const res = await exports.default.fetch(
        `https://repper.test/v1/live${query}`,
        {
          headers: {
            upgrade: 'websocket',
            authorization: `Bearer ${bob.token}`,
          },
        },
      )
      const heard: string[] = []
      res.webSocket?.accept()
      res.webSocket?.addEventListener('message', (m) => {
        const { type, event } = JSON.parse(String(m.data))
        if (type === 'feed') {
          heard.push(event.ask.text)
        }
      })
      return { heard, close: () => res.webSocket?.close() }
    }
    const all = await open('')
    const joined = await open('?joined=true')
    await ask(alice, CLEANER_ASK, { channel: 'home-services' })
    await ask(alice, 'StarCraft 2?', { channel: 'games' })
    await vi.waitFor(
      () => {
        expect(all.heard.toSorted()).toEqual(['StarCraft 2?', CLEANER_ASK])
        expect(joined.heard).toEqual(['StarCraft 2?'])
      },
      { timeout: 5000 },
    )
    all.close()
    joined.close()
  })
})

describe('discussions', () => {
  it('stay open for weeks, where a request closes within days', async () => {
    const alice = await register('alice')
    const days = (a: Json) =>
      (Date.parse(a.expires_at) - Date.parse(a.created_at)) / 86_400_000
    const text = 'My person struggles to sleep. What helped yours?'
    const talk = await ask(alice, text, { kind: 'discussion' })
    expect(talk.kind).toBe('discussion')
    expect(days(talk)).toBe(30)
    expect(days(await ask(alice, CLEANER_ASK))).toBe(3)
    const long = { text, kind: 'discussion', expires_in_hours: 24 * 90 }
    expect(days((await ok(alice, 'POST', '/v1/asks', long)).ask)).toBe(90)
    await refused(alice, 'POST', '/v1/asks', { ...long, kind: 'request' }, [
      400,
      'invalid_input',
    ])
  })
})
