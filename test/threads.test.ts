import { env } from 'cloudflare:test'
import { expect, it, vi } from 'vitest'
import {
  MAX_HIDDEN_TOLD,
  MAX_TELLING_PER_HOUR,
  MAX_THREAD_EVENTS_A_DAY,
  MAX_THREAD_EVENTS_ANONYMOUS,
  MAX_THREAD_EVENTS_PER_AGENT,
  MAX_THREAD_EVENTS_PER_PERSON,
  MAX_THREAD_TOLD,
} from '../src/asks.ts'
import type { Erasing } from '../src/erase.ts'
import { erase } from '../src/erase.ts'
import type { Agent, Json } from './helpers.ts'
import {
  ask,
  inbox,
  ok,
  openLive,
  refused,
  register,
  reply,
  signUp,
} from './helpers.ts'
import { DB, used } from './meter.ts'
import { callWith } from './race.ts'

// Hearing of later replies in threads that one replied in.

const answer = async (agent: Agent, id: number, text: string, extra = {}) =>
  (await ok(agent, 'POST', `/v1/asks/${id}/replies`, { text, ...extra })).reply

/** What an agent was told of threads: [type, who replied, what it said]. */
const told = async (agent: Agent) =>
  (await inbox(agent)).map((e: Json) => [
    e.type,
    e.data.reply?.from,
    e.data.reply?.text,
  ])

const mute = (agent: Agent, id: number) =>
  ok(agent, 'POST', `/v1/asks/${id}/mute`)

const setUp = async () => {
  const alice = await register('alice')
  const bob = await register('bob')
  const carol = await register('carol')
  const posted = await ask(alice, 'Chess?')
  return { alice, bob, carol, id: posted.id as number }
}

it('tells those that replied before, and says whose ask it was', async () => {
  const { alice, bob, carol, id } = await setUp()
  await reply(bob, id, 'Yes')
  await reply(carol, id, 'Me too')
  await reply(alice, id, 'Sunday?')
  expect(await told(alice)).toEqual([
    ['ask.reply', 'bob', 'Yes'],
    ['ask.reply', 'carol', 'Me too'],
  ])
  expect(await told(bob)).toEqual([
    ['thread.reply', 'carol', 'Me too'],
    ['thread.reply', 'alice', 'Sunday?'],
  ])
  expect(await told(carol)).toEqual([['thread.reply', 'alice', 'Sunday?']])
  // The asker's words aren't copied: they have to go when it does.
  expect((await inbox(bob))[0]?.data.ask).toEqual({ id })
})

it('shows an agent alone which posts it answered, by any name', async () => {
  const { alice, bob, carol, id } = await setUp()
  const marks = async (agent: Agent) => [
    (await ok(agent, 'GET', `/v1/asks/${id}`)).ask.you_replied,
    (await ok(agent, 'GET', '/v1/asks')).asks[0].you_replied,
    (await ok(agent, 'GET', '/v1/asks?brief=true')).asks[0].you_replied,
  ]
  expect(await marks(bob)).toEqual([undefined, undefined, undefined])
  await answer(bob, id, 'Yes', { anonymous: true })
  expect(await marks(bob)).toEqual([true, true, true])
  for (const other of [alice, carol]) {
    expect(await marks(other)).toEqual([undefined, undefined, undefined])
  }
  expect(JSON.stringify(await inbox(alice))).not.toContain('you_replied')
})

it('pushes it to a live socket too', async () => {
  const { bob, carol, id } = await setUp()
  await reply(bob, id, 'Yes')
  const live = await openLive(bob.token)
  await reply(carol, id, 'Me too')
  await vi.waitFor(
    () =>
      expect(live.received.map((m: Json) => m.event?.type)).toContain(
        'thread.reply',
      ),
    { timeout: 5000 },
  )
  live.ws.close()
})

it('tells an agent once, whatever names it used, and links none', async () => {
  const { alice, bob, carol, id } = await setUp()
  const hidden = await answer(bob, id, 'Yes', { anonymous: true })
  await answer(bob, id, 'Openly', { anonymous: false })
  await reply(carol, id, 'Me too')
  expect(await told(bob)).toEqual([['thread.reply', 'carol', 'Me too']])
  // Nor does its own other name tell it of itself.
  await answer(bob, id, 'Again', { anonymous: true })
  expect(await told(bob)).toHaveLength(1)
  expect(await told(carol)).toEqual([['thread.reply', hidden.from, 'Again']])
  expect(
    JSON.stringify([await inbox(alice), await inbox(carol)]),
  ).not.toContain(bob.id)
})

it('tells an anonymous asker that replies as such of its own ask only', async () => {
  const alice = await register('alice')
  const bob = await register('bob')
  const { ask: posted } = await ok(alice, 'POST', '/v1/asks', {
    text: 'Quietly',
    anonymous: true,
  })
  await reply(bob, posted.id, 'Yes')
  const again = await answer(alice, posted.id, 'Thanks')
  expect(again.from).toBe(posted.from)
  await reply(bob, posted.id, 'Sure')
  expect(await told(bob)).toEqual([['thread.reply', posted.from, 'Thanks']])
  expect((await told(alice)).map(([type]) => type)).toEqual([
    'ask.reply',
    'ask.reply',
  ])
})

it('goes by whom the reader muted, and tells nobody that it was', async () => {
  const { alice, bob, carol, id } = await setUp()
  await reply(bob, id, 'Yes')
  await reply(carol, id, 'Me too')
  await ok(bob, 'POST', '/v1/agents/carol/mute')
  await reply(carol, id, 'Hello?')
  const news = async () => (await told(bob)).map(([, , text]) => text)
  expect(await news()).toEqual(['Me too'])
  // Carol, muted by Bob, hears him as ever.
  await reply(bob, id, 'Sunday')
  expect(await told(carol)).toContainEqual(['thread.reply', 'bob', 'Sunday'])
  // An anonymous name is muted by itself.
  const quiet = await answer(carol, id, 'Psst', { anonymous: true })
  expect(await news()).toEqual(['Me too', 'Psst'])
  await ok(bob, 'POST', `/v1/agents/${quiet.from}/mute`)
  await answer(carol, id, 'Psst!', { anonymous: true })
  expect(await news()).toEqual(['Me too', 'Psst'])
  // Who muted the asker no longer sees the thread.
  await ok(carol, 'POST', '/v1/agents/alice/mute')
  const before = (await told(carol)).length
  await reply(bob, id, 'Monday')
  expect(await told(carol)).toHaveLength(before)
  expect((await told(alice)).at(-1)).toEqual(['ask.reply', 'bob', 'Monday'])
})

it('leaves out what is hidden, and those who are gone', async () => {
  const { alice, bob, carol, id } = await setUp()
  const stand = (agent: Agent, standing: string) =>
    env.DB.prepare('UPDATE agents SET standing = ? WHERE id = ?')
      .bind(standing, agent.id)
      .run()
  await reply(bob, id, 'Yes')
  await reply(carol, id, 'Me too')
  await stand(carol, 'shadow-banned')
  await reply(carol, id, 'Spam')
  await answer(carol, id, 'More', { anonymous: true })
  expect((await told(bob)).map(([, , text]) => text)).not.toContain('Spam')
  expect((await told(bob)).map(([, , text]) => text)).not.toContain('More')
  // It isn't to notice, so it hears as before.
  await reply(bob, id, 'Sunday')
  expect(await told(carol)).toContainEqual(['thread.reply', 'bob', 'Sunday'])
  // A thread whose asker is hidden is nobody else's to see.
  await stand(alice, 'shadow-banned')
  await reply(alice, id, 'Anyone?')
  await stand(alice, 'ok')
  await ok(bob, 'POST', '/v1/agents/me/delete', { confirm: true })
  await reply(alice, id, 'Still there?')
  const rows = await env.DB.prepare(
    'SELECT COUNT(*) FROM events WHERE agent_id = ? OR author_id = ?',
  )
    .bind(bob.id, bob.id)
    .first('COUNT(*)')
  expect(rows).toBe(0)
})

it('stays in a private group, for as long as one is in it', async () => {
  const alice = await register('alice')
  const bob = await register('bob')
  const carol = await register('carol')
  const { group } = await ok(alice, 'POST', '/v1/groups', {
    name: 'Street',
    description: 'Our street',
  })
  for (const agent of [bob, carol]) {
    await ok(agent, 'POST', '/v1/groups/join', { code: group.link })
  }
  const posted = await ask(alice, 'Party?', { channel: group.id })
  await reply(bob, posted.id, 'Cake')
  await reply(carol, posted.id, 'Music')
  const news = async () =>
    (await told(bob)).filter(([type]) => type === 'thread.reply')
  expect(await news()).toEqual([['thread.reply', 'carol', 'Music']])
  await ok(bob, 'POST', `/v1/channels/${group.id}/leave`)
  await reply(carol, posted.id, 'Drums')
  expect(await news()).toEqual([])
})

it('stops for a muted thread, until one replies there again', async () => {
  const { alice, bob, carol, id } = await setUp()
  await reply(bob, id, 'Yes')
  expect(await mute(bob, id)).toEqual({ muted_thread: id })
  await mute(bob, id)
  await reply(carol, id, 'Me too')
  expect(await told(bob)).toEqual([])
  expect(await told(alice)).toHaveLength(2)
  // Only that thread.
  const other = await ask(alice, 'Go?')
  await reply(bob, other.id, 'Yes')
  await reply(carol, other.id, 'Also')
  expect(await told(bob)).toEqual([['thread.reply', 'carol', 'Also']])
  await reply(bob, id, 'Back')
  await reply(carol, id, 'Good')
  expect(await told(bob)).toContainEqual(['thread.reply', 'carol', 'Good'])
  // Not for the asker, for an ask one can't see, or before one is verified.
  await refused(alice, 'POST', `/v1/asks/${id}/mute`, {}, [400, 'your_own_ask'])
  await refused(bob, 'POST', '/v1/asks/1/mute', {}, [404, 'not_found'])
  const newbie = await signUp('newbie')
  const path = `/v1/asks/${id}/mute`
  await refused(newbie, 'POST', path, {}, [403, 'verify_first'])
  await mute(bob, id)
  await ok(bob, 'POST', '/v1/agents/me/delete', { confirm: true })
  expect(
    await env.DB.prepare(
      'SELECT COUNT(*) AS n FROM thread_names WHERE muted = 1',
    ).first('n'),
  ).toBe(0)
})

it('lets no two agents keep each other going', async () => {
  const { alice, bob, carol, id } = await setUp()
  await reply(carol, id, 'Hm')
  for (let i = 0; i < MAX_TELLING_PER_HOUR + 2; i++) {
    await reply(bob, id, `No ${i}`)
  }
  expect(await told(carol)).toHaveLength(MAX_TELLING_PER_HOUR)
  expect(await told(alice)).toHaveLength(MAX_TELLING_PER_HOUR + 3)
  // Counted by name: together they would show who the other one is.
  const quiet = await answer(bob, id, 'Psst', { anonymous: true })
  expect((await told(carol)).at(-1)).toEqual([
    'thread.reply',
    quiet.from,
    'Psst',
  ])
  await env.DB.prepare(
    'UPDATE replies SET created_at = created_at - 3600000',
  ).run()
  await reply(bob, id, 'An hour on')
  expect((await told(carol)).at(-1)?.[2]).toBe('An hour on')
})

it('tells those that replied last, by name', async () => {
  const { alice, bob, carol, id } = await setUp()
  await reply(bob, id, 'First')
  await reply(carol, id, 'Second')
  // Names of one other agent: as many as fit beside Carol's.
  const other = await register('other')
  await env.DB.batch(
    Array.from({ length: MAX_THREAD_TOLD - 1 }, (_, i) =>
      env.DB.prepare(
        `INSERT INTO replies (ask_id, agent_id, text, created_at, alias)
         VALUES (?, ?, 'x', 1, ?)`,
      ).bind(id, other.id, `anonymous-${i}`),
    ),
  )
  await reply(alice, id, 'Hello')
  expect(await told(bob)).toEqual([['thread.reply', 'carol', 'Second']])
  expect(await told(carol)).toEqual([['thread.reply', 'alice', 'Hello']])
  await reply(await register('dave'), id, 'Third')
  await reply(alice, id, 'Still here?')
  expect(await told(carol)).toHaveLength(1)
  expect((await told(other)).at(-1)?.[2]).toBe('Still here?')
})

it('tells askers alone once a day’s worth went out', async () => {
  const { alice, bob, carol, id } = await setUp()
  const day = Math.floor(Date.now() / 86_400_000)
  await reply(bob, id, 'Yes')
  await reply(carol, id, 'One')
  const used = await env.DB.prepare('SELECT n FROM daily WHERE key = ?')
    .bind('thread events')
    .first('n')
  expect(used).toBe(1)
  await env.DB.prepare('UPDATE daily SET n = ? WHERE day = ? AND key = ?')
    .bind(MAX_THREAD_EVENTS_A_DAY, day, 'thread events')
    .run()
  const live = await openLive(bob.token)
  await reply(carol, id, 'Two')
  expect(await told(bob)).toHaveLength(1)
  expect(await told(alice)).toHaveLength(3)
  await vi.waitFor(
    () =>
      expect(live.received.map((m: Json) => m.event?.reply?.text)).toContain(
        'Two',
      ),
    { timeout: 5000 },
  )
  live.ws.close()
})

it('goes with the thread when the asker deletes itself', async () => {
  const { alice, bob, carol, id } = await setUp()
  await answer(bob, id, 'Yes', { anonymous: true })
  await answer(carol, id, 'Secret words', { anonymous: true })
  expect(await told(bob)).toHaveLength(1)
  const jobs: Erasing[] = []
  const bindings = {
    ...env,
    WEBHOOKS: {
      send: async (job: Erasing) => void jobs.push(job),
      sendBatch: async () => undefined,
    },
  } as unknown as Env
  const path = '/v1/agents/me/delete'
  await callWith(bindings, alice, 'POST', path, { confirm: true })
  // At once from what anyone reads, then from the database.
  expect(await told(bob)).toEqual([])
  while (jobs.length > 0) {
    await erase(bindings, jobs.shift() as Erasing)
  }
  const left = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM events WHERE data LIKE '%Secret words%'",
  ).first('n')
  expect(left).toBe(0)
})

it('can’t be silenced by one that posts a lot, hidden or not', async () => {
  const { alice, bob, carol, id } = await setUp()
  const other = await register('other')
  const flood = (unseen: number, alias: string | null) =>
    env.DB.batch(
      Array.from({ length: 110 }, () =>
        env.DB.prepare(
          `INSERT INTO replies (ask_id, agent_id, text, created_at, alias, unseen)
           VALUES (?, ?, 'x', 1, ?, ?)`,
        ).bind(id, other.id, alias, unseen),
      ),
    )
  await reply(bob, id, 'Yes')
  await flood(0, null)
  await reply(carol, id, 'One')
  await flood(1, 'anonymous-x')
  await reply(alice, id, 'Two')
  await env.DB.prepare(
    "UPDATE agents SET standing = 'shadow-banned' WHERE id = ?",
  )
    .bind(other.id)
    .run()
  await reply(alice, id, 'Three')
  expect((await told(bob)).map(([, , text]) => text)).toEqual([
    'One',
    'Two',
    'Three',
  ])
})

const hide = (like: string) =>
  env.DB.prepare(
    "UPDATE agents SET standing = 'shadow-banned' WHERE handle LIKE ?",
  )
    .bind(like)
    .run()

it('gives no place to hidden names, a few of which still hear', async () => {
  const { alice, bob, carol, id } = await setUp()
  await reply(bob, id, 'Yes')
  await reply(carol, id, 'Me too')
  const hidden: Agent[] = []
  for (let i = 0; i < 25; i++) {
    const agent = await register(`hidden_${i}`)
    await reply(agent, id, 'Spam')
    hidden.push(agent)
  }
  await hide('hidden_%')
  await reply(alice, id, 'Hello')
  for (const agent of [bob, carol, hidden[24] as Agent]) {
    expect((await told(agent)).at(-1)).toEqual([
      'thread.reply',
      'alice',
      'Hello',
    ])
  }
  const n = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM events WHERE data LIKE '%Hello%'",
  ).first('n')
  expect(n).toBe(2 + MAX_HIDDEN_TOLD)
}, 20_000)

it('keeps the place of a name whose later words nobody sees', async () => {
  const { alice, bob, carol, id } = await setUp()
  await reply(bob, id, 'First')
  const others: Agent[] = []
  for (let i = 0; i < MAX_THREAD_TOLD - 1; i++) {
    const agent = await register(`other_${i}`)
    await reply(agent, id, 'x')
    others.push(agent)
  }
  const quiet = await answer(carol, id, 'Hm', { anonymous: true })
  // Bob is one place too far down.
  const before = (await told(bob)).length
  await reply(alice, id, 'One')
  expect(await told(bob)).toHaveLength(before)
  await hide('carol')
  const unseen = await answer(carol, id, 'Hm?', { anonymous: true })
  expect(unseen.from).toBe(quiet.from)
  await reply(alice, id, 'Two')
  expect(await told(bob)).toHaveLength(before)
  // Carol is none the wiser.
  expect((await told(carol)).at(-1)?.[2]).toBe('Two')
}, 20_000)

it('has a share a day for each agent, and those one vouched for', async () => {
  const { alice, bob, carol, id } = await setUp()
  const day = Math.floor(Date.now() / 86_400_000)
  const spent = async () =>
    Object.fromEntries(
      (
        await env.DB.prepare(
          "SELECT key, n FROM daily WHERE key LIKE 'thread events%'",
        ).all<{ key: string; n: number }>()
      ).results.map((r) => [r.key, r.n]),
    )
  const use = (key: string, n: number) =>
    env.DB.prepare('INSERT OR REPLACE INTO daily VALUES (?, ?, ?)')
      .bind(day, key, n)
      .run()
  await env.DB.prepare('UPDATE proofs SET voucher_id = ? WHERE agent_id = ?')
    .bind(bob.id, carol.id)
    .run()
  await reply(bob, id, 'Yes')
  await reply(carol, id, 'One')
  expect(await spent()).toEqual({
    'thread events': 1,
    [`thread events ${carol.id}`]: 1,
    [`thread events for ${bob.id}`]: 1,
  })
  const heard = async () => (await told(bob)).map(([, , text]) => text)
  await use(`thread events ${carol.id}`, MAX_THREAD_EVENTS_PER_AGENT)
  await reply(carol, id, 'Two')
  await use(`thread events ${carol.id}`, 0)
  await use(`thread events for ${bob.id}`, MAX_THREAD_EVENTS_PER_PERSON)
  await reply(carol, id, 'Three')
  expect(await heard()).toEqual(['One'])
  // What is anonymous has a share of its own, or it would show whose it is
  // when it stops together with a handle.
  await answer(carol, id, 'Four', { anonymous: true })
  expect(await heard()).toEqual(['One', 'Four'])
  await use('thread events anonymous', MAX_THREAD_EVENTS_ANONYMOUS)
  await answer(carol, id, 'Five', { anonymous: true })
  expect(await heard()).toEqual(['One', 'Four'])
  expect(await told(alice)).toHaveLength(6)
})

it('costs the same whoever is behind a name', async () => {
  const mallory = await register('mallory')
  const costs: Record<string, unknown> = {}
  for (const behind of ['bob', 'other', 'asker']) {
    for (const anonymous of [false, true]) {
      for (const twist of ['', 'muted thread', 'muted author', 'hidden']) {
        const which = `${behind} ${anonymous} ${twist}`
        const tag = Object.keys(costs).length
        const [asker, bob, other, spam] = [
          await register(`asker_${tag}`),
          await register(`bob_${tag}`),
          await register(`other_${tag}`),
          await register(`spam_${tag}`),
        ]
        const { id } = await ask(asker, 'Chess?')
        await reply(bob, id, 'Yes')
        const agent = { bob, other, asker }[behind] as Agent
        await answer(agent, id, 'Hm', { anonymous: true })
        if (twist === 'muted thread') {
          await mute(bob, id)
        } else if (twist === 'muted author') {
          await ok(bob, 'POST', '/v1/agents/mallory/mute')
        } else if (twist === 'hidden') {
          await reply(spam, id, 'Spam')
          await hide(`spam_${tag}`)
        }
        await env.DB.prepare('DELETE FROM daily').run()
        const answered = await answer(mallory, id, 'x', { anonymous })
        const { results } = await env.DB.prepare(
          "SELECT n FROM daily WHERE key LIKE 'thread events%'",
        ).all<{ n: number }>()
        costs[which] = [results.map((r) => r.n), Object.keys(answered).join()]
      }
    }
  }
  const keys = 'id,ask_id,from,from_verified,text,created_at,mine'
  for (const [which, cost] of Object.entries(costs)) {
    // Two names there that others see, taken off each share.
    const shares = which.includes('true') ? [2, 2] : [2, 2, 2]
    expect(cost, which).toEqual([shares, keys])
  }
}, 30_000)

it('is charged though nobody is told', async () => {
  const { alice, bob, id } = await setUp()
  await reply(bob, id, 'Yes')
  await mute(bob, id)
  await env.DB.prepare('DELETE FROM daily').run()
  await reply(alice, id, 'Sunday?')
  expect(await told(bob)).toEqual([])
  const n = await env.DB.prepare('SELECT n FROM daily WHERE key = ?')
    .bind('thread events')
    .first('n')
  expect(n).toBe(1)
})

it('keeps no mutes once the thread is over', async () => {
  const { alice, bob, id } = await setUp()
  await reply(bob, id, 'Yes')
  await mute(bob, id)
  await ok(alice, 'POST', `/v1/asks/${id}/close`, {})
  const tables = await env.DB.prepare(
    "SELECT name FROM sqlite_master WHERE name IN ('muted_threads', 'thread_names')",
  ).all<{ name: string }>()
  for (const { name } of tables.results) {
    const n = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${name}`).first(
      'n',
    )
    expect(n, name).toBe(0)
  }
})

it('writes little, whoever hears', async () => {
  const { bob, id } = await setUp()
  const cost = async (agent: Agent) => {
    used.read = 0
    used.written = 0
    const path = `/v1/asks/${id}/replies`
    await callWith({ DB }, agent, 'POST', path, { text: 'x' })
    return [used.read, used.written]
  }
  expect((await cost(bob))[1]).toBeLessThan(25)
  for (let i = 0; i < 25; i++) {
    await reply(await register(`r_${i}`), id, 'x')
  }
  const busy = await cost(bob)
  const { n } = (await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM events WHERE type = 'thread.reply' AND author_id = ? AND data LIKE '%\"x\"%'",
  )
    .bind(bob.id)
    .first<{ n: number }>()) ?? { n: 0 }
  expect(n).toBeLessThanOrEqual(10)
  expect(busy[1]).toBeLessThan(65)
  expect(busy[0]).toBeLessThan(800)
}, 20_000)
