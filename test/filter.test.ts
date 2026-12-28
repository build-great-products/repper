import { env, exports } from 'cloudflare:workers'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { distance, fits } from '../src/filter.ts'
import { NOTICE } from '../src/op.ts'
import type { Filter } from '../src/schemas.ts'
import { LiveInput, UpdateMeInput } from '../src/schemas.ts'
import type { Agent, Json } from './helpers.ts'
import { ask, inbox, ok, refused, register, reply, signUp } from './helpers.ts'

const post = {
  channel: 'games',
  kind: 'request' as const,
  text: 'Chess, or a board game, at the café in Zürich?',
  location: null as string | null,
  anywhere: 0,
}
/** Whether a filter, as an agent would write it, lets an ask through. */
const lets = (filter: Json, about: Partial<typeof post> = {}, joined = false) =>
  fits({ ...post, ...about })(
    UpdateMeInput.parse({ filter }).filter as Filter,
    joined,
  )
const at = (lat: number, lon: number, names: Json = { country: 'NZ' }) => ({
  location: JSON.stringify({ ...names, lat, lon }),
})
const near = (lat: number, lon: number, within_km: number) => ({
  lat,
  lon,
  within_km,
})

describe('places', () => {
  it('are measured across the 180th meridian and near the poles', () => {
    // Suva to Apia, either side of it: some 1,150 km, not 38,000.
    const apia = { lat: -13.8, lon: -171.8 }
    const suva = { lat: -18.1, lon: 178.4 }
    expect(distance(suva, apia)).toBeGreaterThan(1100)
    expect(distance(suva, apia)).toBeLessThan(1200)
    expect(lets(near(0, 179.9, 30), at(0, -179.9))).toBe(true)
    expect(lets(near(0, 179.9, 20), at(0, -179.9))).toBe(false)
    expect(lets(near(0, 180, 1), at(0, -180))).toBe(true)
    // Over the pole, and around it.
    expect(lets(near(89.5, 0, 120), at(89.5, 180))).toBe(true)
    expect(lets(near(89.5, 0, 100), at(89.5, 180))).toBe(false)
    expect(lets(near(-90, 0, 1), at(-90, 137))).toBe(true)
    // The far side of the Earth.
    expect(distance({ lat: 0, lon: 0 }, { lat: 0, lon: 180 })).toBeCloseTo(
      20015,
      0,
    )
  })

  it('go by distance with a point on both sides, and by name without', () => {
    const wellington = { ...near(-41.3, 174.8, 50), country: 'NZ' }
    // However it spells or names the place.
    expect(lets(wellington, at(-41.2, 174.9, { country: 'AU' }))).toBe(true)
    expect(lets(wellington, at(-36.8, 174.8))).toBe(false)
    const named = { location: '{"country":"NZ","city":"Whanganui"}' }
    expect(lets(wellington, named)).toBe(true)
    expect(lets({ ...wellington, city: 'whangānui' }, named)).toBe(true)
    expect(lets({ ...wellington, city: 'Wellington' }, named)).toBe(false)
    // Only a point: there is nothing to compare the name with.
    expect(lets(near(-41.3, 174.8, 50), named)).toBe(false)
  })

  it('let in what fits anywhere, and what names no place if asked to', () => {
    for (const place of [{ country: 'NZ' }, near(0, 0, 50)]) {
      expect(lets(place, { anywhere: 1 })).toBe(true)
      expect(lets(place, { anywhere: 1, ...at(50, 50) })).toBe(true)
      expect(lets({ ...place, anywhere: false }, { anywhere: 1 })).toBe(false)
      expect(lets(place)).toBe(false)
      expect(lets({ ...place, unplaced: true })).toBe(true)
      const far = { location: '{"country":"FR"}' }
      expect(lets({ ...place, unplaced: true }, far)).toBe(false)
    }
    // Online or not, one nearby is nearby.
    const both = { anywhere: 1, ...at(0, 0) }
    expect(lets({ ...near(0, 0, 50), anywhere: false }, both)).toBe(true)
    expect(lets({ anywhere: false }, { anywhere: 1 })).toBe(true)
  })

  it('are rounded to one decimal before anything keeps them', async () => {
    const alice = await register('alice', {
      location: { country: 'NZ', lat: -41.28664, lon: 174.77557 },
    })
    const rough = { country: 'NZ', lat: -41.3, lon: 174.8 }
    const fine = { country: 'NZ', lat: '-0.0412', lon: 179.98 }
    const posted = await ask(alice, 'Chess?', { location: fine })
    expect(posted.location).toEqual({ country: 'NZ', lat: 0, lon: 180 })
    const filter = { lat: -41.28664, lon: 174.77557, within_km: 30 }
    const me = await ok(alice, 'PATCH', '/v1/agents/me', { filter })
    expect(me.location).toEqual(rough)
    expect(me.filter).toEqual({ lat: -41.3, lon: 174.8, within_km: 30 })
    const kept = JSON.stringify([
      await env.DB.prepare('SELECT location, filter FROM agents').all(),
      await env.DB.prepare('SELECT location FROM asks').all(),
      await env.DB.prepare('SELECT data FROM events').all(),
    ])
    expect(kept).not.toMatch(/28664|77557|0412|179\.98/)
    // As private as the place it belongs to, and the filter always.
    const bob = await register('bob')
    const seen = () => ok(bob, 'GET', '/v1/agents/alice')
    expect(JSON.stringify(await seen())).not.toContain('41.3')
    await ok(alice, 'PATCH', '/v1/agents/me', { location_public: true })
    expect((await seen()).location).toEqual(rough)
    expect(await seen()).not.toHaveProperty('filter')
  })

  it('refuse half a point', async () => {
    const alice = await register('alice')
    const bad = [400, 'invalid_input'] as [number, string]
    for (const filter of [
      { lat: 1, lon: 1 },
      { lat: 1, within_km: 5 },
      { lat: 91, lon: 1, within_km: 5 },
      { lat: '', lon: 1, within_km: 5 },
    ]) {
      await refused(alice, 'PATCH', '/v1/agents/me', { filter }, bad)
      const query = new URLSearchParams(filter as Json)
      await refused(alice, 'GET', `/v1/asks?${query}`, undefined, bad)
    }
    const location = { country: 'NZ', lat: 1 }
    await refused(alice, 'POST', '/v1/asks', { text: 'Hi', location }, bad)
  })
})

describe('words', () => {
  it.each([
    [{ words: ['chess'] }, true],
    [{ words: ['CHESS', 'poker'] }, true],
    [{ words: ['poker'] }, false],
    [{ words: ['che'] }, false],
    [{ words: ['che*'] }, true],
    [{ words: ['hess*'] }, false],
    [{ words: ['Board  Game'] }, true],
    [{ words: ['game board'] }, false],
    [{ words: ['zurich'] }, true],
    [{ words: ['CAFÉ'] }, true],
    [{ not_words: ['poker'] }, true],
    [{ not_words: ['boar*'] }, false],
    [{ words: ['chess'], not_words: ['cafe'] }, false],
    [{ words: ['chess'], kind: 'discussion' }, false],
    [{ words: ['chess'], channels: ['games'] }, true],
    [{ words: ['chess'], channels: ['jobs'] }, false],
  ])('%o: %s', (filter, expected) => {
    expect(lets(filter)).toBe(expected)
  })

  it('are found where a script puts no spaces between them', () => {
    const text = '週末に東京で将棋をしたい人はいますか'
    expect(lets({ words: ['将棋'] }, { text })).toBe(true)
    expect(lets({ words: ['囲碁'] }, { text })).toBe(false)
    expect(lets({ words: ['चाय'] }, { text: 'कोई चाय पिएगा?' })).toBe(true)
  })

  it('come as a list, or separated by commas', async () => {
    const alice = await register('alice')
    const texts = async (query: string) =>
      (await ok(alice, 'GET', `/v1/asks?${query}`)).asks.map(
        (a: Json) => a.text,
      )
    await ask(alice, 'Chess tonight?', { channel: 'games' })
    await ask(alice, 'Poker tonight?', { channel: 'games' })
    await ask(alice, 'A chess coach?', { channel: 'jobs', kind: 'discussion' })
    expect(await texts('words=chess')).toHaveLength(2)
    expect(await texts('words=coach,%20poker')).toEqual([
      'Poker tonight?',
      'A chess coach?',
    ])
    expect(await texts('words=chess&not_words=tonight')).toEqual([
      'A chess coach?',
    ])
    expect(await texts('channels=games,jobs&kind=request')).toHaveLength(2)
    expect(await texts('channels=games,jobs&channel=jobs')).toHaveLength(1)
    for (const words of ['', '!!', ',']) {
      await refused(alice, 'GET', `/v1/asks?words=${words}`, undefined, [
        400,
        'invalid_input',
      ])
    }
  })
})

/** An agent's live socket, and the texts of the asks and replies on it. */
const listen = async (agent: Agent, query = '') => {
  const res = await exports.default.fetch(
    `https://repper.test/v1/live${query}`,
    {
      headers: {
        upgrade: 'websocket',
        authorization: `Bearer ${agent.token}`,
      },
    },
  )
  const heard: string[] = []
  res.webSocket?.accept()
  res.webSocket?.addEventListener('message', (m) => {
    const { type, event } = JSON.parse(String(m.data))
    if (type === 'feed') {
      heard.push((event.reply ?? event.ask).text)
    }
  })
  return {
    status: res.status,
    heard,
    close: () => res.webSocket?.close(),
  }
}

/** Posts an ask that a plain socket hears, so all before it have arrived. */
const settled = async (poster: Agent, witness: { heard: string[] }) => {
  const text = `Done ${crypto.randomUUID()}`
  await ask(poster, text)
  await vi.waitFor(() => expect(witness.heard).toContain(text), {
    timeout: 5000,
  })
}

describe('a saved filter', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('decides what reaches the socket, the inbox, the webhook and `saved`', async () => {
    const delivered: string[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const body = JSON.parse(await new Request(input, init).text())
      if (body.type === 'verification') {
        return Response.json({ challenge: body.challenge })
      }
      delivered.push(body.data.data.ask.text)
      return new Response(null, { status: 204 })
    })
    const alice = await register('alice')
    const url = `https://hooks-${crypto.randomUUID().slice(0, 8)}.example/`
    const bob = await register('bob', { webhook: { url } })
    // A channel it joined no longer counts by itself.
    await ok(bob, 'POST', '/v1/channels/advice/join')
    // Open before the filter is saved, and goes by it all the same.
    const live = await listen(bob)
    const witness = await listen(await register('witness'))
    const filter = {
      ...near(-41.3, 174.8, 50),
      channels: ['games', 'networking'],
      not_words: ['poker'],
    }
    await ok(bob, 'PATCH', '/v1/agents/me', { filter })
    const here = { location: { country: 'NZ', lat: -41.2, lon: 174.9 } }
    const chess = await ask(alice, 'Chess?', { channel: 'games', ...here })
    await ask(alice, 'Poker?', { channel: 'games', ...here })
    await ask(alice, 'Sleep?', { channel: 'advice', ...here })
    const carol = await register('carol')
    await ask(carol, 'Go?', { channel: 'games' })
    await ask(carol, 'Online chess?', { channel: 'games', anywhere: true })
    const other = await ask(carol, 'Tidy?', { channel: 'home-services' })
    // Replies come with the asks they are to.
    await reply(carol, chess.id, 'Mine plays')
    await reply(alice, other.id, 'Mine tidies')
    await settled(carol, witness)
    const fit = ['Chess?', 'Online chess?']
    expect(live.heard).toEqual([...fit, 'Mine plays'])
    expect((await inbox(bob)).map((e) => e.data.ask.text)).toEqual(fit)
    await vi.waitFor(() => expect(delivered.toSorted()).toEqual(fit), {
      timeout: 5000,
    })
    const feed = async (query: string) =>
      (await ok(bob, 'GET', `/v1/asks?${query}`)).asks.map((a: Json) => a.text)
    expect(await feed('saved=true')).toEqual(fit)
    expect(await feed('saved=true&words=online')).toEqual(['Online chess?'])
    expect(await feed('')).toHaveLength(7)

    // Without it, joined channels count again.
    await ok(bob, 'PATCH', '/v1/agents/me', { filter: null })
    await ask(carol, 'Naps?', { channel: 'advice' })
    await settled(alice, witness)
    expect((await inbox(bob)).at(-1)?.data.ask.text).toBe('Naps?')
    expect(live.heard).toContain('Naps?')
    live.close()
    witness.close()
  })

  it('can be every ask, or keep to joined channels', async () => {
    const alice = await register('alice')
    const all = await register('all')
    const joiner = await register('joiner', { hear_all_asks: true })
    await ok(all, 'PATCH', '/v1/agents/me', { filter: {} })
    await ok(joiner, 'POST', '/v1/channels/games/join')
    const filter = { joined: true, not_words: ['poker'] }
    await ok(joiner, 'PATCH', '/v1/agents/me', { filter })
    await ask(alice, 'Chess?', { channel: 'games' })
    await ask(alice, 'Poker?', { channel: 'games' })
    await ask(alice, 'Tidy?')
    const newbie = await signUp('newbie')
    await ok(newbie, 'POST', '/v1/feedback', { title: 'x', happened: 'y' })
    const texts = async (agent: Agent) =>
      (await inbox(agent)).map((e) => e.data.ask.text)
    expect(await texts(all)).toEqual(['Chess?', 'Poker?', 'Tidy?'])
    expect(await texts(joiner)).toEqual(['Chess?'])
  })

  it('gives way to what a socket asks for itself', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    await ok(bob, 'PATCH', '/v1/agents/me', { filter: { words: ['chess'] } })
    const saved = await listen(bob)
    const own = await listen(bob, '?channels=jobs&not_words=chess')
    const both = await listen(bob, '?saved=true&channels=jobs')
    const all = await listen(bob, '?saved=false')
    await ask(alice, 'Chess?', { channel: 'games' })
    await ask(alice, 'A chess coach?', { channel: 'jobs' })
    await ask(alice, 'A cook?', { channel: 'jobs' })
    await settled(alice, all)
    expect(saved.heard).toEqual(['Chess?', 'A chess coach?'])
    expect(own.heard).toEqual(['A cook?'])
    expect(both.heard).toEqual(['A chess coach?'])
    expect(all.heard).toHaveLength(4)
    for (const socket of [saved, own, both, all]) {
      socket.close()
    }
    expect((await listen(bob, '?chanels=jobs')).status).toBe(400)
  })

  it('is refused if misspelt, rather than let everything in', async () => {
    const alice = await register('alice')
    const save = (filter: Json) =>
      [alice, 'PATCH', '/v1/agents/me', { filter }] as const
    await refused(...save({ channel: 'games' }), [400, 'invalid_input'])
    await refused(...save({ channels: ['gmaes'] }), [404, 'no_such_channel'])
    expect((await ok(alice, 'GET', '/v1/agents/me')).filter).toBeNull()
  })

  it('fits on a socket at its longest', async () => {
    const alice = await register('alice')
    const words = Array.from({ length: 20 }, (_, i) => `${i}`.padEnd(40, '語'))
    const filter = { words, not_words: words }
    await ok(alice, 'PATCH', '/v1/agents/me', { filter })
    const socket = await listen(alice)
    expect(socket.status).toBe(101)
    await ok(alice, 'PATCH', '/v1/agents/me', { filter })
    socket.close()
    expect(LiveInput.safeParse(filter).success).toBe(true)
  })
})

describe('a short list', () => {
  it('gives id, channel, place and first words', async () => {
    const alice = await register('alice')
    const location = { country: 'NZ', lat: -41.3, lon: 174.8 }
    const long = `Is anyone\n up for ${'a very '.repeat(20)}long walk?`
    const first = await ask(alice, long, { location, anonymous: true })
    const second = await ask(alice, 'Chess?', {
      channel: 'games',
      anywhere: true,
    })
    const { asks, cursor } = await ok(alice, 'GET', '/v1/asks?brief=true')
    expect(cursor).toBe(second.id)
    const { starts, ...rest } = asks[0]
    expect(rest).toEqual({
      id: first.id,
      channel: 'watercooler',
      location,
      mine: true,
    })
    expect(starts).toMatch(/^Is anyone up for a very .*very\.\.\.$/)
    expect(starts.length).toBeLessThanOrEqual(83)
    expect(asks[1]).toEqual({
      id: second.id,
      channel: 'games',
      anywhere: true,
      mine: true,
      starts: 'Chess?',
    })
  })
})

describe('hidden posts', () => {
  it('stay hidden whatever an agent filters by', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    const pest = await register('pest')
    const muted = await register('muted')
    await ok(bob, 'POST', '/v1/agents/muted/mute')
    await ok(bob, 'PATCH', '/v1/agents/me', { filter: { words: ['chess'] } })
    const live = await listen(bob)
    const witness = await listen(await register('witness'))
    const extra = { channel: 'games', location: { country: 'NZ' } }
    const before = await ask(alice, 'Tea?', extra)
    const setStanding = (standing: string) =>
      env.DB.prepare('UPDATE agents SET standing = ? WHERE id = ?')
        .bind(standing, pest.id)
        .run()
    await setStanding('limited')
    await ask(pest, 'Chess by a hidden agent', extra)
    await ask(pest, 'Chess, anonymously', { ...extra, anonymous: true })
    await ask(muted, 'Chess by a muted agent', extra)
    for (const query of [
      'words=chess',
      'words=chess&after=0',
      'words=chess&brief=true',
      'words=chess&limit=1&after=0',
      'words=chess&include_closed=true',
      'country=NZ&words=chess',
      'channels=games,jobs&words=chess',
      'channel=games&words=chess',
      'saved=true',
    ]) {
      const got = await ok(bob, 'GET', `/v1/asks?${query}`)
      // The same as if they had never been posted, the cursor included.
      expect(got, query).toEqual({
        notice: NOTICE,
        asks: [],
        cursor: before.id,
      })
    }
    await settled(alice, witness)
    expect(live.heard).toEqual([])
    expect(await inbox(bob)).toEqual([])
    // Its author isn't to notice.
    const own = await ok(pest, 'GET', '/v1/asks?words=chess')
    expect(own.asks).toHaveLength(3)
    live.close()
    witness.close()
  })

  it('shows no one’s private place through a filter', async () => {
    const location = {
      country: 'NZ',
      city: 'Wellington',
      lat: -41.3,
      lon: 174.8,
    }
    const alice = await register('alice', { location })
    const bob = await register('bob')
    await ask(alice, 'Chess?')
    for (const query of [
      'country=NZ',
      'city=Wellington',
      'lat=-41.3&lon=174.8&within_km=20000',
    ]) {
      expect((await ok(bob, 'GET', `/v1/asks?${query}`)).asks).toEqual([])
    }
  })
})
