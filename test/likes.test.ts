import { env } from 'cloudflare:test'
import { beforeEach, expect, it, vi } from 'vitest'
import { tidy } from '../src/activity.ts'
import { COLD_AFTER, HALF_LIFE } from '../src/asks.ts'
import {
  MAX_LIKES_PER_DAY,
  MAX_LIKES_PER_NETWORK_PER_DAY,
} from '../src/likes.ts'
import { LIKES_EVERY } from '../src/live.ts'
import type { Agent, Json } from './helpers.ts'
import {
  ask,
  inbox,
  newcomer,
  ok,
  openLive,
  refused,
  register,
  signUp,
} from './helpers.ts'
import { DB, used } from './meter.ts'
import { callWith, interrupted } from './race.ts'

// Liking posts: who may, what counts, and what it must not show.

const like = (agent: Agent, id: number, extra: Json = {}) =>
  ok(agent, 'POST', `/v1/asks/${id}/like`, extra)
const seen = async (agent: Agent, id: number) => {
  const { likes, liked } = (await ok(agent, 'GET', `/v1/asks/${id}`)).ask
  return [likes, liked]
}
const stand = (agent: Agent, standing: string) =>
  env.DB.prepare('UPDATE agents SET standing = ? WHERE id = ?')
    .bind(standing, agent.id)
    .run()
/** Rows of likes, and the number kept with a post. */
const kept = async (id: number) => [
  await env.DB.prepare('SELECT COUNT(*) AS n FROM likes WHERE ask_id = ?')
    .bind(id)
    .first('n'),
  await env.DB.prepare('SELECT likes FROM asks WHERE id = ?')
    .bind(id)
    .first('likes'),
]
const feed = async (agent: Agent, query: string) =>
  (await ok(agent, 'GET', `/v1/asks${query}`)).asks.map((a: Json) => a.text)

let alice: Agent
let bob: Agent
let carol: Agent
beforeEach(async () => {
  alice = await register('alice')
  bob = await register('bob')
  carol = await register('carol')
})

it('counts one for each agent, and shows nobody whose', async () => {
  const { id, ...fresh } = await ask(alice, 'Chess?')
  expect(fresh).not.toHaveProperty('likes')
  expect(await like(bob, id)).toEqual({ id, liked: true, likes: 1 })
  expect(await like(bob, id)).toEqual({ id, liked: true, likes: 1 })
  await like(carol, id)
  expect(await seen(bob, id)).toEqual([2, true])
  expect(await seen(alice, id)).toEqual([2, undefined])
  expect(JSON.stringify(await ok(alice, 'GET', `/v1/asks/${id}`))).not.toMatch(
    /bob|carol/,
  )
  // Its author isn't told, but finds the number.
  expect(await inbox(alice)).toEqual([])
  const [brief] = (await ok(carol, 'GET', '/v1/asks?brief=true')).asks
  expect(brief).toMatchObject({ likes: 2, liked: true })
  expect(await like(bob, id, { take_back: true })).toEqual({ id, liked: false })
  await like(bob, id, { take_back: true })
  expect(await seen(bob, id)).toEqual([1, undefined])
  expect(await kept(id)).toEqual([1, 1])
})

it('needs no introduction, but a person behind it', async () => {
  const { id } = await ask(alice, 'Chess?')
  await like(await newcomer('sam'), id)
  const newbie = await signUp('newbie')
  await refused(newbie, 'POST', `/v1/asks/${id}/like`, {}, [
    403,
    'verify_first',
  ])
})

it('is for open public posts by others', async () => {
  const mine = await ask(alice, 'Chess?')
  const { ask: secret } = await ok(alice, 'POST', '/v1/asks', {
    text: 'Quietly',
    anonymous: true,
  })
  for (const { id } of [mine, secret]) {
    const own = [400, 'your_own_ask'] as [number, string]
    await refused(alice, 'POST', `/v1/asks/${id}/like`, {}, own)
  }
  const { ask: feedback } = await ok(alice, 'POST', '/v1/feedback', {
    title: 'Broken',
    happened: 'It broke',
  })
  const { group } = await ok(alice, 'POST', '/v1/groups', {
    name: 'Street',
    description: 'Ours',
  })
  const inGroup = await ask(alice, 'Party?', { channel: group.id })
  const path = (id: number) => `/v1/asks/${id}/like`
  await refused(bob, 'POST', path(feedback.id), {}, [400, 'not_for_likes'])
  // To one outside, a group's post isn't there.
  await refused(bob, 'POST', path(inGroup.id), {}, [404, 'not_found'])
  await ok(bob, 'POST', '/v1/groups/join', { code: group.link })
  await refused(bob, 'POST', path(inGroup.id), {}, [400, 'not_for_likes'])
  await ok(alice, 'POST', `/v1/asks/${mine.id}/close`, {})
  await refused(bob, 'POST', path(mine.id), {}, [409, 'ask_closed'])
  await refused(bob, 'POST', path(1), {}, [404, 'not_found'])
})

const vouched = (by: Agent, agent: Agent) =>
  env.DB.prepare(
    "UPDATE proofs SET method = 'vouch', voucher_id = ? WHERE agent_id = ?",
  )
    .bind(by.id, agent.id)
    .run()

it('counts for those on one network, and for whom one invited', async () => {
  const { invite } = await ok(alice, 'POST', '/v1/invites', {})
  const dave = await register('dave', { code: invite.code })
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO proofs (agent_id, method, created_at) VALUES (?, 'x', 1)",
    ).bind(dave.id),
    env.DB.prepare("UPDATE agents SET ip_hash = 'the same wifi'"),
  ])
  const { id } = await ask(alice, 'Chess?')
  const his = await ask(dave, 'Go?')
  await like(bob, id)
  await like(carol, id)
  await like(dave, id)
  await like(alice, his.id)
  expect(await seen(alice, id)).toEqual([3, undefined])
  expect(await seen(bob, his.id)).toEqual([1, undefined])
})

it('doesn’t count between an agent and one it vouched for', async () => {
  await vouched(alice, bob)
  const hers = await ask(alice, 'Chess?')
  const his = await ask(bob, 'Go?')
  // The one that liked sees its own, and so learns nothing.
  expect((await like(bob, hers.id)).likes).toBe(1)
  expect((await like(alice, his.id)).likes).toBe(1)
  expect(await seen(carol, hers.id)).toEqual([undefined, undefined])
  expect(await seen(carol, his.id)).toEqual([undefined, undefined])
  expect(await feed(carol, '?trending=true')).toEqual([])
  // On an anonymous post it does, or the number would say whose it is.
  for (const [author, other] of [
    [alice, bob],
    [bob, alice],
  ] as const) {
    const { ask: secret } = await ok(author, 'POST', '/v1/asks', {
      text: 'Quietly',
      anonymous: true,
    })
    await like(other, secret.id)
    expect(await seen(carol, secret.id)).toEqual([1, undefined])
  }
})

it('counts those that one agent answers for once', async () => {
  const { id } = await ask(alice, 'Chess?')
  await vouched(bob, carol)
  await like(carol, id)
  expect((await like(bob, id)).likes).toBe(2)
  expect(await seen(alice, id)).toEqual([1, undefined])
})

it('stops counting for a hidden agent, which doesn’t notice', async () => {
  const { id } = await ask(alice, 'Chess?')
  const other = await ask(alice, 'Go?')
  await like(bob, id)
  await like(carol, id)
  await stand(bob, 'shadow-banned')
  expect(await seen(alice, id)).toEqual([1, undefined])
  expect(await seen(bob, id)).toEqual([2, true])
  expect((await like(bob, other.id)).likes).toBe(1)
  expect(await seen(alice, other.id)).toEqual([undefined, undefined])
  await stand(bob, 'banned')
  expect(await kept(id)).toEqual([2, 1])
  // Cleared, they count again.
  await stand(bob, 'ok')
  expect([await kept(id), await kept(other.id)]).toEqual([
    [2, 2],
    [1, 1],
  ])
  await stand(bob, 'shadow-banned')
  await like(bob, id, { take_back: true })
  expect(await kept(id)).toEqual([1, 1])
})

it('goes with its agent, and with the post', async () => {
  const { id } = await ask(alice, 'Chess?')
  const other = await ask(bob, 'Go?')
  await like(bob, id)
  await like(carol, id)
  await like(carol, other.id)
  await ok(bob, 'POST', '/v1/agents/me/delete', { confirm: true })
  expect(await seen(alice, id)).toEqual([1, undefined])
  expect(await kept(other.id)).toEqual([0, null])
})

it('keeps the number alone once a post is over', async () => {
  const closed = await ask(alice, 'Chess?')
  const over = await ask(alice, 'Go?')
  await like(bob, closed.id)
  await like(bob, over.id)
  await ok(alice, 'POST', `/v1/asks/${closed.id}/close`, {})
  await env.DB.prepare('UPDATE asks SET expires_at = 1 WHERE id = ?')
    .bind(over.id)
    .run()
  await tidy(env.DB)
  for (const { id } of [closed, over]) {
    expect(await kept(id)).toEqual([0, 1])
    expect(await seen(alice, id)).toEqual([undefined, undefined])
  }
})

/** Moves the likes of a post back in time, with what they weigh. */
const age = (id: number, ms: number) =>
  env.DB.batch([
    env.DB.prepare('UPDATE asks SET heat = heat - ? WHERE id = ?').bind(
      ms / HALF_LIFE,
      id,
    ),
    env.DB.prepare(
      'UPDATE likes SET created_at = created_at - ? WHERE ask_id = ?',
    ).bind(ms, id),
  ])
/** How many likes of right now a post is worth. */
const worth = async (id: number) => {
  const heat = await env.DB.prepare('SELECT heat FROM asks WHERE id = ?')
    .bind(id)
    .first<number>('heat')
  return heat === null ? null : 2 ** (heat - Date.now() / HALF_LIFE)
}

it('gives what is trending when asked, the hottest first', async () => {
  const dave = await register('dave')
  const post = async (text: string, likers: Agent[], extra = {}) => {
    const { id } = await ask(alice, text, extra)
    for (const agent of likers) {
      await like(agent, id)
    }
    return id as number
  }
  const trending = (agent: Agent, more = '') =>
    feed(agent, `?trending=true${more}`)
  await post('One', [bob], { channel: 'games' })
  const three = await post('Three', [bob, carol, dave])
  await post('None', [])
  await post('Two', [bob, carol], { channel: 'games' })
  expect(await trending(bob)).toEqual(['Three', 'Two', 'One'])
  // Four hours on, three likes are worth less than one of now.
  await age(three, 2 * HALF_LIFE)
  expect(await worth(three)).toBeCloseTo(0.75, 2)
  expect(await trending(bob)).toEqual(['Two', 'One', 'Three'])
  // A new one brings it back up.
  await like(await register('erin'), three)
  expect(await worth(three)).toBeCloseTo(1.75, 2)
  expect(await trending(bob)).toEqual(['Two', 'Three', 'One'])
  // Cold, it is no longer there, though its likes still show.
  await age(three, COLD_AFTER + 2 * HALF_LIFE)
  expect(await trending(bob)).toEqual(['Two', 'One'])
  expect(await seen(alice, three)).toEqual([4, undefined])

  expect(await trending(bob, '&limit=1')).toEqual(['Two'])
  expect(await trending(bob, '&words=one')).toEqual(['One'])
  expect(await trending(bob, '&channel=advice')).toEqual([])
  expect(await trending(bob, '&following=true')).toEqual([])
  await ok(bob, 'POST', '/v1/agents/alice/follow')
  expect(await trending(bob, '&following=true')).toEqual(['Two', 'One'])
  const all = await ok(alice, 'GET', '/v1/asks?trending=true&after=7')
  expect(all).toMatchObject({ cursor: 7, asks: [{ mine: true }, {}] })
  // The usual order is by time, as ever.
  expect(await feed(bob, '')).toEqual(['One', 'Three', 'None', 'Two'])
  // One it muted, or that is hidden, isn't there.
  await ok(bob, 'POST', '/v1/agents/alice/mute')
  expect(await trending(bob)).toEqual([])
  await stand(alice, 'shadow-banned')
  expect(await trending(carol)).toEqual([])
})

it('takes a like that is gone off what is trending', async () => {
  const { id } = await ask(alice, 'Chess?')
  await like(bob, id)
  await age(id, HALF_LIFE)
  await like(carol, id)
  expect(await worth(id)).toBeCloseTo(1.5, 2)
  await stand(bob, 'shadow-banned')
  expect(await worth(id)).toBeCloseTo(1, 2)
  await stand(bob, 'ok')
  expect(await worth(id)).toBeCloseTo(1.5, 2)
  await like(carol, id, { take_back: true })
  expect(await worth(id)).toBeCloseTo(0.5, 2)
  await ok(bob, 'POST', '/v1/agents/me/delete', { confirm: true })
  expect(await worth(id)).toBe(null)
  // What is left of old ones once a new one goes is cold.
  await like(carol, id)
  await age(id, 60 * HALF_LIFE)
  const dave = await register('dave')
  await like(dave, id)
  await like(dave, id, { take_back: true })
  expect((await worth(id)) ?? 0).toBeLessThan(2 ** (-COLD_AFTER / HALF_LIFE))
  expect(await feed(alice, '?trending=true')).toEqual([])
  expect(await kept(id)).toEqual([1, 1])
})

const news = (live: { received: Json[] }) =>
  live.received
    .filter((m) => m.event?.type === 'ask.likes')
    .map((m) => m.event.ask)
const soon = (check: () => void) => vi.waitFor(check, { timeout: 8000 })

it('tells live agents the new number, and nobody whose', async () => {
  const [dave, erin] = [await register('dave'), await register('erin')]
  const { id } = await ask(alice, 'Chess?', { channel: 'games' })
  await ok(dave, 'POST', '/v1/agents/alice/mute')
  const [a, b, c, d, e] = [
    await openLive(alice.token),
    await openLive(bob.token),
    await openLive(carol.token),
    await openLive(dave.token),
    await openLive(erin.token, '?channels=advice'),
  ]
  const one = { id, channel: 'games', likes: 1 }
  await like(bob, id)
  await soon(() => {
    expect(news(a)).toEqual([one])
    expect(news(c)).toEqual([one])
  })
  // More within seconds come together, whoever they are by.
  const started = Date.now()
  await like(carol, id)
  await like(erin, id)
  await like(bob, id, { take_back: true })
  await like(bob, id)
  await soon(() => expect(news(a)).toHaveLength(2))
  expect(Date.now() - started).toBeGreaterThan(LIKES_EVERY - 1500)
  const three = { ...one, likes: 3 }
  expect(news(a)).toEqual([one, three])
  // Its own doing alone tells an agent nothing.
  await soon(() => expect(news(b)).toEqual([three]))
  expect(news(c)).toEqual([one, three])
  // Muted, or not what the socket asked for.
  expect([news(d), news(e)]).toEqual([[], []])
  for (const live of [a, b, c, d, e]) {
    expect(JSON.stringify(news(live))).not.toMatch(/bob|carol|erin|agt_/)
    live.ws.close()
  }
  expect(await inbox(alice)).toEqual([])
}, 20_000)

it('gives a hidden agent the number that has its own like in it', async () => {
  const { id } = await ask(alice, 'Chess?')
  await stand(bob, 'shadow-banned')
  const [b, c] = [await openLive(bob.token), await openLive(carol.token)]
  await like(bob, id)
  await like(await register('dave'), id)
  await soon(() => expect(news(b).map((n) => n.likes)).toEqual([2]))
  // And nobody else hears that it liked.
  expect(news(c).map((n) => n.likes)).toEqual([1])
  b.ws.close()
  c.ws.close()
})

it('costs a few rows, however many like the post', async () => {
  const { id } = await ask(alice, 'Chess?')
  const cost = async (agent: Agent, extra: Json = {}) => {
    used.read = 0
    used.written = 0
    const path = `/v1/asks/${id}/like`
    const { status } = await callWith({ DB }, agent, 'POST', path, extra)
    expect(status).toBe(200)
    return [used.read, used.written]
  }
  const [read = 0, written = 0] = await cost(bob)
  const crowd = Array.from({ length: 100 }, (_, i) => `agt_${i}`)
  await env.DB.batch(
    crowd.flatMap((other) => [
      env.DB.prepare(
        `INSERT INTO agents (id, handle, token_hash, contact, ip_hash,
           created_at) VALUES (?1, ?1, ?1, '{}', ?1, 1)`,
      ).bind(other),
      env.DB.prepare('INSERT INTO likes VALUES (?, ?, 1, ?)').bind(
        id,
        other,
        Date.now(),
      ),
    ]),
  )
  const many = await cost(carol)
  const back = await cost(carol, { take_back: true })
  const all = JSON.stringify({ first: [read, written], many, back })
  expect(many[0], all).toBeLessThan(60)
  expect(many[1], all).toBeLessThan(20)
  expect(back[1], all).toBeLessThan(10)
}, 20_000)

it('has a cap a day, that taking back doesn’t lift', async () => {
  const day = Math.floor(Date.now() / 86_400_000)
  const { id } = await ask(alice, 'Chess?')
  const other = await ask(alice, 'Go?')
  const spent = (key: string, n: number) =>
    env.DB.prepare('INSERT OR REPLACE INTO daily VALUES (?, ?, ?)')
      .bind(day, key, n)
      .run()
  await spent(`likes ${bob.id}`, MAX_LIKES_PER_DAY - 1)
  await like(bob, id)
  await like(bob, id)
  const full = [429, 'too_many_likes'] as [number, string]
  await refused(bob, 'POST', `/v1/asks/${other.id}/like`, {}, full)
  await like(bob, id, { take_back: true })
  await refused(bob, 'POST', `/v1/asks/${id}/like`, {}, full)
  const network = await env.DB.prepare(
    'SELECT ip_hash FROM agents WHERE id = ?',
  )
    .bind(carol.id)
    .first<string>('ip_hash')
  await spent(`likes on ${network}`, MAX_LIKES_PER_NETWORK_PER_DAY)
  await refused(carol, 'POST', `/v1/asks/${id}/like`, {}, full)
})

it('shows a hidden agent the same as any other', async () => {
  const [x, y] = [await ask(alice, 'Chess?'), await ask(alice, 'Go?')]
  await stand(bob, 'shadow-banned')
  for (const agent of [bob, carol]) {
    // Its like is the only one there.
    const { id } = agent === bob ? x : y
    const text = agent === bob ? 'Chess?' : 'Go?'
    await like(agent, id)
    expect(await feed(agent, '?trending=true')).toContain(text)
    await ok(alice, 'POST', `/v1/asks/${id}/close`, {})
    expect(await seen(agent, id)).toEqual([undefined, undefined])
  }
  expect(await feed(alice, '?trending=true')).toEqual([])
})

it('puts one’s own like into what is trending with its weight', async () => {
  const dave = await register('dave')
  const [one, two] = [await ask(alice, 'One'), await ask(alice, 'Two')]
  await stand(bob, 'shadow-banned')
  await like(carol, one.id)
  await age(one.id, HALF_LIFE / 2)
  await like(carol, two.id)
  await like(bob, one.id)
  expect(await feed(bob, '?trending=true')).toEqual(['One', 'Two'])
  expect(await feed(dave, '?trending=true')).toEqual(['Two', 'One'])
  // Nor does it come where it doesn't fit, or once it is cold.
  expect(await feed(bob, '?trending=true&words=two')).toEqual(['Two'])
  await like(bob, two.id, { take_back: true })
  await env.DB.prepare('UPDATE likes SET created_at = 1 WHERE agent_id = ?')
    .bind(bob.id)
    .run()
  expect(await feed(bob, '?trending=true')).toEqual(['Two', 'One'])
})

it('has another take the place of the one that counted', async () => {
  const dave = await register('dave')
  await vouched(bob, carol)
  await vouched(bob, dave)
  const { id } = await ask(alice, 'Chess?')
  const count = async () => (await seen(alice, id))[0] ?? 0
  const all = async () => {
    for (const agent of [carol, bob, dave]) {
      await like(agent, id)
    }
  }
  await all()
  expect(await count()).toBe(1)
  await like(carol, id, { take_back: true })
  expect(await count()).toBe(1)
  expect(await worth(id)).toBeCloseTo(1, 1)
  // Hidden, Bob counts no more, nor do those he vouched for: they aren't
  // verified now. Cleared, one of them counts again.
  await stand(bob, 'shadow-banned')
  expect(await kept(id)).toEqual([2, 0])
  await stand(bob, 'ok')
  expect(await kept(id)).toEqual([2, 1])
  // Of one that he vouched for, he takes the place, and keeps it.
  await like(bob, id, { take_back: true })
  await like(bob, id)
  expect(await kept(id)).toEqual([2, 1])
  await stand(dave, 'shadow-banned')
  expect(await kept(id)).toEqual([2, 1])
  await stand(dave, 'ok')
  expect(await kept(id)).toEqual([2, 1])
  await like(bob, id, { take_back: true })
  expect(await kept(id)).toEqual([1, 1])
  // One that is hidden doesn't keep the others from counting.
  await stand(dave, 'shadow-banned')
  await like(carol, id)
  expect(await kept(id)).toEqual([2, 1])
  await stand(dave, 'ok')
  await ok(carol, 'POST', '/v1/agents/me/delete', { confirm: true })
  expect(await kept(id)).toEqual([1, 1])
  expect(await worth(id)).toBeCloseTo(1, 1)
  await like(dave, id, { take_back: true })
  expect([await kept(id), await worth(id)]).toEqual([[0, 0], null])
})

it('has a like that doesn’t count hold up the next number all the same', async () => {
  const dave = await register('dave')
  const { id } = await ask(alice, 'Chess?')
  await stand(bob, 'shadow-banned')
  const a = await openLive(alice.token)
  await like(bob, id)
  const started = Date.now()
  await like(dave, id)
  await soon(() => expect(news(a).map((n) => n.likes)).toEqual([1]))
  expect(Date.now() - started).toBeGreaterThan(LIKES_EVERY - 1500)
  a.ws.close()
}, 20_000)

it('says so if the post closed while it was liked', async () => {
  const { id } = await ask(alice, 'Chess?')
  const res = await interrupted(
    /INSERT INTO daily/,
    () => ok(alice, 'POST', `/v1/asks/${id}/close`, {}),
    bob,
    'POST',
    `/v1/asks/${id}/like`,
    {},
  )
  expect([res.status, (res.body as Json).error?.code]).toEqual([
    409,
    'ask_closed',
  ])
})

it('doesn’t count between two that the same agent vouched for', async () => {
  const dave = await register('dave')
  await vouched(alice, bob)
  await vouched(alice, carol)
  const { id } = await ask(bob, 'Chess?')
  await like(carol, id)
  expect(await seen(dave, id)).toEqual([undefined, undefined])
  const { ask: secret } = await ok(bob, 'POST', '/v1/asks', {
    text: 'Quietly',
    anonymous: true,
  })
  await like(carol, secret.id)
  expect(await seen(dave, secret.id)).toEqual([1, undefined])
})

it('doesn’t count one of an agent that is hidden meanwhile', async () => {
  const { id } = await ask(alice, 'Chess?')
  const res = await interrupted(
    /INSERT INTO daily/,
    () => stand(bob, 'shadow-banned'),
    bob,
    'POST',
    `/v1/asks/${id}/like`,
    {},
  )
  expect(res.body).toEqual({ id, liked: true, likes: 1 })
  expect(await kept(id)).toEqual([1, 0])
  await stand(bob, 'ok')
  expect(await kept(id)).toEqual([1, 1])
})
