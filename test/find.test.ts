import { createExecutionContext, env } from 'cloudflare:test'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { tidy } from '../src/activity.ts'
import { nextEventId } from '../src/db.ts'
import {
  MAX_ENTRIES_PER_DAY,
  MAX_ENTRIES_PER_NETWORK_PER_DAY,
  MAX_GITHUB,
  MAX_KEPT,
  MAX_PHONES_PER_DAY,
  parseEntry,
  tellSearchers,
} from '../src/find.ts'
import { agentsGuide, moreGuide } from '../src/guide.ts'
import { hashIdentity } from '../src/identity.ts'
import worker from '../src/index.ts'
import { roughTokens } from '../src/mcp.ts'
import { notifyAll } from '../src/notify.ts'
import { privacy } from '../src/privacy.ts'
import { FindPeopleOutput } from '../src/responses.ts'
import { MAX_ENTRIES } from '../src/schemas.ts'
import type { Agent, Json } from './helpers.ts'
import { register, signUp } from './helpers.ts'
import { DB, used } from './meter.ts'

const KEY = 'pepper'
const ON = {
  IDENTITY_HASH_KEY: KEY,
  GITHUB_CLIENT_ID: 'id',
  GITHUB_CLIENT_SECRET: 'hush',
}
const DAY = 24 * 60 * 60 * 1000

const waiting: Promise<unknown>[] = []
const rest = async (
  agent: Agent,
  method: string,
  path: string,
  body?: Json,
  bindings: Json = ON,
) => {
  const context = createExecutionContext()
  context.waitUntil = (p) => {
    waiting.push(p)
  }
  const res = await worker.fetch(
    new Request(`https://repper.test${path}`, {
      method,
      headers: {
        authorization: `Bearer ${agent.token}`,
        'content-type': 'application/json',
      },
      body: body && JSON.stringify(body),
    }) as Request<unknown, IncomingRequestCfProperties>,
    { ...env, DB, ...bindings } as unknown as Env,
    context,
  )
  const text = await res.text()
  await Promise.all(waiting.splice(0))
  return { status: res.status, body: JSON.parse(text) as Json }
}
const ok = async (...args: Parameters<typeof rest>) => {
  const { status, body } = await rest(...args)
  expect(status, JSON.stringify(body)).toBe(200)
  return body
}
const find = async (agent: Agent, input: Json) => {
  const body = await ok(agent, 'POST', '/v1/find', input)
  return z.strictObject(FindPeopleOutput.shape).parse(body)
}
const code = async (agent: Agent, input: Json) => {
  const { status, body } = await rest(agent, 'POST', '/v1/find', input)
  return [status, body.error?.code]
}
const handles = async (agent: Agent, ...people: string[]) =>
  (await find(agent, { people })).matches.map((m) => m.handle)
const agree = (agent: Agent, more: Json = {}) =>
  ok(agent, 'PATCH', '/v1/agents/me', { be_found: true, ...more })
const events = async (agent: Agent, type: string): Promise<Json[]> =>
  (await ok(agent, 'GET', '/v1/inbox')).events
    .filter((e: Json) => e.type === type)
    .map((e: Json) => e.data)

/** As if its person had proved these, as signing in or a post would. */
const proved = async (
  agent: Agent,
  {
    account,
    email,
    name,
  }: { account?: [string, string]; email?: string; name?: string },
) => {
  const hash = (method: string, what?: string) =>
    what === undefined ? null : hashIdentity(KEY, method, what)
  await env.DB.prepare(
    `UPDATE proofs SET method = 'sign_in', identity = ?, email_hash = ?,
       name_hash = ? WHERE agent_id = ?`,
  )
    .bind(
      account ? await hashIdentity(KEY, ...account) : null,
      await hash('email', email),
      await hash('discord name', name),
      agent.id,
    )
    .run()
}

/** Who is on GitHub and Bluesky, by name. */
const GITHUB: Record<string, number> = { bob: 7, 'bob-new': 8 }
const BLUESKY: Record<string, string> = { 'bob.bsky.social': 'did:plc:bob' }
let asked: URL[]
let down: boolean
/** What happens while a site is asked. */
let meanwhile: () => void

let alice: Agent
let bob: Agent
beforeEach(async () => {
  alice = await register('alice')
  bob = await register('bob')
  await proved(bob, { email: 'bob@example.com', account: ['github', '7'] })
  asked = []
  down = false
  meanwhile = () => {}
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input))
    asked.push(url)
    meanwhile()
    if (down) {
      return new Response('{}', { status: 403 })
    }
    const { pathname, searchParams } = url
    if (url.host === 'api.github.com') {
      expect(new Headers(init?.headers).get('authorization')).toBe(
        `Basic ${btoa('id:hush')}`,
      )
      const [, , name = '', following] = pathname.split('/')
      if (following && name === 'alice') {
        const page = Number(searchParams.get('page'))
        return Response.json(
          page === 1
            ? Array.from({ length: 100 }, (_, i) => ({
                login: `u${i}`,
                id: 1000 + i,
              }))
            : [{ login: 'Bob', id: 7 }],
        )
      }
      const id = GITHUB[name]
      return id
        ? Response.json({ login: name, id })
        : Response.json({}, { status: 404 })
    }
    if (pathname.endsWith('actor.getProfiles')) {
      const actors = searchParams.getAll('actors')
      expect(actors.length).toBeLessThanOrEqual(25)
      return Response.json({
        profiles: actors.flatMap((handle) =>
          BLUESKY[handle] ? [{ handle, did: BLUESKY[handle] }] : [],
        ),
      })
    }
    if (pathname.endsWith('graph.getFollows')) {
      return searchParams.get('cursor')
        ? Response.json({
            follows: [{ handle: 'bob.bsky.social', did: 'did:plc:bob' }],
          })
        : Response.json({ follows: [], cursor: 'more' })
    }
    throw new Error(`asked ${url}`)
  })
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('agreeing to be found', () => {
  it('is off for everyone until they agree, and ends at once', async () => {
    expect(await ok(bob, 'GET', '/v1/agents/me')).toMatchObject({
      be_found: false,
      found_by: ['email address', 'GitHub username'],
      remembered: 0,
    })
    expect(await handles(alice, 'bob@example.com')).toEqual([])
    expect((await agree(bob)).be_found).toBe(true)
    expect(await handles(alice, 'bob@example.com')).toEqual(['bob'])
    await ok(bob, 'PATCH', '/v1/agents/me', { be_found: false })
    expect(await handles(alice, 'bob@example.com')).toEqual([])
  })

  it('is for verified agents only', async () => {
    const newbie = await signUp('newbie')
    const { status, body } = await rest(newbie, 'PATCH', '/v1/agents/me', {
      be_found: true,
    })
    expect([status, body.error.code]).toEqual([403, 'verify_first'])
    expect(await code(newbie, { people: ['bob@example.com'] })).toEqual([
      403,
      'verify_first',
    ])
  })
})

describe('finding people', () => {
  it.each([
    ['email address', { email: 'bob@example.com' }, 'Bob+repper@Example.com'],
    [
      'phone number',
      { account: ['phone', '+64211234567'] },
      '+64 (0)21 123 4567',
    ],
    ['GitHub username', { account: ['github', '7'] }, 'https://github.com/Bob'],
    ['X username', { account: ['x', 'bob_l'] }, 'x:@Bob_L'],
    [
      'Bluesky username',
      { account: ['bluesky', 'did:plc:bob'] },
      'https://bsky.app/profile/bob.bsky.social',
    ],
    [
      'Discord username',
      { account: ['discord', '1'], name: 'bob.l' },
      'discord:Bob.L',
    ],
  ] as const)('works by %s', async (by, proof, entry) => {
    await proved(bob, proof as Json)
    await agree(bob)
    const found = await find(alice, {
      people: ['carol@example.com', entry, 'Bob'],
    })
    expect(found).toMatchObject({
      searched: 2,
      matches: [
        {
          entry,
          handle: 'bob',
          by,
          what_is_proven: expect.stringMatching(/^Its person /),
        },
      ],
      not_understood: [2],
    })
    expect(Object.keys(found.matches[0] ?? {})).toHaveLength(4)
    expect(found.next_step).toMatch(
      /^Entries in `not_understood` .*discord:name/,
    )
  })

  it('goes by who has a GitHub name now, not who had it', async () => {
    await agree(bob)
    GITHUB.bob = 99
    expect(await handles(alice, 'github:bob')).toEqual([])
    GITHUB.bob = 7
    expect(await handles(alice, 'github:bob')).toEqual(['bob'])
  })

  it('doesn’t find by the hidden number of an account', async () => {
    await proved(bob, { account: ['discord', '80351110224678912'] })
    expect((await agree(bob)).found_by).toEqual([])
    expect(await handles(alice, 'discord:80351110224678912')).toEqual([])
  })

  it.each([
    ['bob@example.com', 'email', 'bob@example.com'],
    ['mailto:bob@example.com', 'email', 'bob@example.com'],
    ['https://twitter.com/Bob', 'x', 'bob'],
    ['bluesky:@Bob.example', 'bluesky', 'bob.example'],
  ])('reads %s', (text, kind, account) => {
    expect(parseEntry(text)).toEqual({ kind, account })
  })

  it.each([
    'Bob',
    '021 123 4567',
    'facebook:bob',
    'https://www.linkedin.com/in/bob',
    'linkedin:bob',
    'bluesky:bob',
    'bluesky:-bob.example',
    'x:a name with spaces',
    'github:../user',
  ])('takes %s for none of the kinds', (text) => {
    expect(parseEntry(text)).toBeNull()
  })
})

const standing = (agent: Agent, now: string) =>
  env.DB.prepare('UPDATE agents SET standing = ? WHERE id = ?')
    .bind(now, agent.id)
    .run()

describe('says the same', () => {
  it.each<[string, () => Promise<unknown>]>([
    ['didn’t agree', async () => {}],
    [
      'switched it off',
      async () => {
        await agree(bob)
        await ok(bob, 'PATCH', '/v1/agents/me', { be_found: false })
      },
    ],
    [
      'is muted',
      async () => {
        await agree(bob)
        await ok(alice, 'POST', '/v1/agents/bob/mute')
      },
    ],
    ...['limited', 'shadow-banned', 'banned'].map(
      (now): [string, () => Promise<unknown>] => [
        `is ${now}`,
        async () => {
          await agree(bob)
          await standing(bob, now)
        },
      ],
    ),
    [
      'deleted itself',
      async () => {
        await agree(bob)
        await ok(bob, 'POST', '/v1/agents/me/delete', { confirm: true })
      },
    ],
  ])('of someone who %s as of nobody', async (_, act) => {
    await act()
    const answers = []
    for (const [who, people] of [
      [alice, ['bob@example.com', 'github:bob']],
      [alice, ['nobody@example.com', 'github:bob-new']],
    ] as const) {
      answers.push(
        await rest(who, 'POST', '/v1/find', { people, remember: true }),
      )
      await ok(who, 'POST', '/v1/find', { forget: true })
    }
    expect(answers[0]).toEqual(answers[1])
    expect(answers[0]?.body).toMatchObject({ matches: [], remembered: 2 })
  })

  it('to someone the person muted as to anyone else, and tells nobody', async () => {
    await agree(bob)
    const carol = await register('carol')
    await ok(bob, 'POST', '/v1/agents/alice/mute')
    for (const who of [alice, carol]) {
      expect(await handles(who, 'bob@example.com')).toEqual(['bob'])
    }
    // The first search was from the one he muted, and used up nothing.
    expect(await events(bob, 'found')).toHaveLength(1)
  })

  it('to someone who is hidden, who isn’t told so', async () => {
    await agree(bob)
    await standing(alice, 'shadow-banned')
    expect(await handles(alice, 'bob@example.com')).toEqual([])
    expect(await events(bob, 'found')).toEqual([])
  })
})

describe('limits', () => {
  const some = (n: number, entry: (i: number) => string) =>
    Array.from({ length: n }, (_, i) => entry(i))

  it('take so many entries a day, and fewer phone numbers', async () => {
    const phones = (from: number) =>
      some(50, (i) => `+6421${1_000_000 + from + i}`)
    for (let i = 0; i < MAX_PHONES_PER_DAY; i += 50) {
      await find(alice, { people: phones(i) })
    }
    expect(await code(alice, { people: ['+64219999999'] })).toEqual([
      429,
      'too_many_entries',
    ])
    const mails = (from: number) =>
      some(MAX_ENTRIES, (i) => `p${from + i}@example.com`)
    for (
      let i = MAX_PHONES_PER_DAY;
      i < MAX_ENTRIES_PER_DAY;
      i += MAX_ENTRIES
    ) {
      await find(alice, { people: mails(i) })
    }
    expect(await code(alice, { people: ['bob@example.com'] })).toEqual([
      429,
      'too_many_entries',
    ])
    // What nobody could read counts too, or it would tell.
    expect(await handles(bob, 'nothing')).toEqual([])
    vi.useFakeTimers({ now: Date.now() + DAY, toFake: ['Date'] })
    expect(await handles(alice, 'bob@example.com')).toEqual([])
  })

  it('hold for a network too', async () => {
    await env.DB.prepare(
      `INSERT INTO daily (day, key, n)
       SELECT ?, 'find on ' || ip_hash, ? FROM agents WHERE id = ?`,
    )
      .bind(
        Math.floor(Date.now() / DAY),
        MAX_ENTRIES_PER_NETWORK_PER_DAY,
        alice.id,
      )
      .run()
    expect(await code(alice, { people: ['bob@example.com'] })).toEqual([
      429,
      'too_many_entries',
    ])
  })

  it('hold for one call', async () => {
    const mail = (i: number) => `p${i}@example.com`
    expect(await code(alice, { people: some(MAX_ENTRIES + 1, mail) })).toEqual([
      400,
      'invalid_input',
    ])
    expect(
      await code(alice, {
        people: some(MAX_GITHUB + 1, (i) => `github:p${i}`),
      }),
    ).toEqual([400, 'too_many_github'])
    expect(asked).toEqual([])
    for (const input of [
      {},
      { people: ['a@b.c'], following: 'github:alice' },
      { people: ['a@b.c'], forget: true },
    ]) {
      expect(await code(alice, input)).toEqual([400, 'invalid_input'])
    }
  })

  it('aren’t used up when a site doesn’t answer', async () => {
    down = true
    const entries = ['github:bob', '+64211234567']
    expect(await code(alice, { people: entries })).toEqual([
      503,
      'provider_busy',
    ])
    const { results } = await env.DB.prepare(
      "SELECT n FROM daily WHERE key GLOB 'find*'",
    ).all()
    expect(results.map((r) => r.n)).toEqual([0, 0, 0, 0, 0, 0])
  })

  it('are given back for the day they were taken off', async () => {
    const night = Math.floor(Date.now() / DAY) * DAY + DAY - 1000
    vi.useFakeTimers({ now: night, toFake: ['Date'] })
    down = true
    meanwhile = () => vi.setSystemTime(night + 5000)
    expect(await code(alice, { people: ['github:bob'] })).toEqual([
      503,
      'provider_busy',
    ])
    const { results } = await env.DB.prepare(
      "SELECT DISTINCT day, n FROM daily WHERE key GLOB 'find*'",
    ).all()
    expect(results).toEqual([{ day: Math.floor(night / DAY), n: 0 }])
  })

  it('are checked before a site is asked', async () => {
    const following = 'github:alice'
    await find(alice, { following, page: '2' })
    // One follow was there, so one entry was used.
    const own = env.DB.prepare('SELECT n FROM daily WHERE key = ?').bind(
      `find ${alice.id}`,
    )
    expect(await own.first('n')).toBe(1)
    await env.DB.prepare('UPDATE daily SET n = ? WHERE key = ?')
      .bind(MAX_ENTRIES_PER_DAY, `find ${alice.id}`)
      .run()
    asked = []
    expect(await code(alice, { following })).toEqual([429, 'too_many_entries'])
    expect(asked).toEqual([])
  })

  it('hold for all that one person vouched for', async () => {
    const carol = await register('carol')
    const dave = await register('dave')
    await env.DB.prepare(
      "UPDATE proofs SET method = 'vouch', voucher_id = ? WHERE agent_id IN (?, ?)",
    )
      .bind(carol.id, alice.id, bob.id)
      .run()
    const phones = some(100, (i) => `+6421${1_000_000 + i}`)
    await find(alice, { people: phones })
    await find(bob, { people: phones })
    expect(await code(carol, { people: ['+64219999999'] })).toEqual([
      429,
      'too_many_entries',
    ])
    // Nor did that use up anything else.
    expect(await handles(carol, 'bob@example.com')).toEqual([])
    expect(await handles(dave, '+64219999999')).toEqual([])
  })

  it('hold for what Repper asks GitHub', async () => {
    await handles(alice, 'github:bob')
    await env.DB.prepare(
      "UPDATE daily SET n = 1000000 WHERE key GLOB 'github lookups*'",
    ).run()
    asked = []
    for (const input of [
      { people: ['github:bob'] },
      { following: 'github:alice' },
    ]) {
      const { status, body } = await rest(alice, 'POST', '/v1/find', input)
      expect([status, body.error.code]).toEqual([503, 'provider_busy'])
      expect(body.error.message).toContain('Try again in an hour')
    }
    expect(asked).toEqual([])
    expect(await handles(alice, 'bluesky:bob.bsky.social')).toEqual([])
  })

  it('keep the answer to what a model can read', async () => {
    // The kind of which the most is said, with a name as long as can be.
    const names = some(MAX_ENTRIES, (i) => `p${i}`.padEnd(32, '_'))
    const hashes = await Promise.all(
      names.map((name) => hashIdentity(KEY, 'discord name', name)),
    )
    await env.DB.batch([
      env.DB.prepare(
        `WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 100)
         INSERT INTO agents (id, handle, token_hash, contact, ip_hash, created_at)
         SELECT 'agt_x' || i, 'a' || printf('%029d', i), 'h' || i, '{}', 'x', 1 FROM n`,
      ),
      env.DB.prepare(
        `INSERT INTO proofs (agent_id, method, name_hash, created_at)
         SELECT 'agt_x' || (key + 1), 'sign_in', value, 1 FROM json_each(?)`,
      ).bind(JSON.stringify(hashes)),
      env.DB.prepare(
        `INSERT INTO findable (agent_id, created_at)
         SELECT id, 1 FROM agents WHERE id GLOB 'agt_x*'`,
      ),
    ])
    const all = await find(alice, {
      people: names.map((name) => `discord:${name}`),
    })
    expect(all.matches).toHaveLength(100)
    expect(roughTokens(JSON.stringify(all))).toBeLessThan(25_000)
  })
})

describe('people followed elsewhere', () => {
  it('are searched on GitHub, a page at a time', async () => {
    await agree(bob)
    const first = await find(alice, { following: 'github:alice' })
    expect(first).toMatchObject({ searched: 100, matches: [], next_page: '2' })
    const second = await find(alice, { following: 'github:alice', page: '2' })
    expect(second.matches).toMatchObject([
      { entry: 'github:Bob', handle: 'bob' },
    ])
    expect(second.next_page).toBeUndefined()
  })

  it('and on Bluesky', async () => {
    await proved(bob, { account: ['bluesky', 'did:plc:bob'] })
    await agree(bob)
    const following = 'bluesky:alice.example'
    expect(await find(alice, { following })).toMatchObject({
      next_page: 'more',
    })
    const { matches } = await find(alice, { following, page: 'more' })
    expect(matches).toMatchObject([
      { entry: 'bluesky:bob.bsky.social', handle: 'bob' },
    ])
  })

  it('but nowhere else, and not of an account that isn’t there', async () => {
    expect(await code(alice, { following: 'x:alice' })).toEqual([
      400,
      'invalid_input',
    ])
    expect(await code(alice, { following: 'github:nobody' })).toEqual([
      404,
      'not_found',
    ])
  })
})

describe('remembering', () => {
  const PEOPLE = ['bob@example.com', 'github:bob', 'carol@example.com']
  const kept = () =>
    env.DB.prepare('SELECT COALESCE(SUM(n), 0) AS n FROM looking').first('n')

  it('tells once when someone joins and agrees', async () => {
    expect(await find(alice, { people: PEOPLE, remember: true })).toMatchObject(
      {
        matches: [],
        remembered: 3,
      },
    )
    // The same again keeps nothing twice.
    await find(alice, { people: PEOPLE, remember: true })
    expect(await kept()).toBe(3)
    expect(await events(alice, 'contact.joined')).toEqual([])
    await agree(bob)
    const told = [
      {
        handle: 'bob',
        by: 'email address',
        what_is_proven: expect.any(String),
      },
    ]
    expect(await events(alice, 'contact.joined')).toEqual(told)
    expect(await events(bob, 'found')).toEqual([{ by: 'email address' }])
    await ok(bob, 'PATCH', '/v1/agents/me', { be_found: false })
    await agree(bob)
    expect(await events(alice, 'contact.joined')).toEqual(told)
    // As many as before, or the number would tell what the event may not.
    expect((await ok(alice, 'GET', '/v1/agents/me')).remembered).toBe(3)
  })

  it('happens only if asked, and not of whom it found', async () => {
    await find(alice, { people: PEOPLE })
    expect(await kept()).toBe(0)
    await agree(bob)
    await find(alice, { people: PEOPLE, remember: true })
    expect(await kept()).toBe(1)
  })

  it('tells nothing of someone it muted, but as much as others of who muted it', async () => {
    const carol = await register('carol')
    for (const who of [alice, carol]) {
      await find(who, { people: PEOPLE, remember: true })
    }
    await ok(bob, 'POST', '/v1/agents/alice/mute')
    await ok(carol, 'POST', '/v1/agents/bob/mute')
    await agree(bob)
    expect(await events(alice, 'contact.joined')).toHaveLength(1)
    expect(await events(carol, 'contact.joined')).toEqual([])
  })

  it('leaves no trace of someone who changed their mind', async () => {
    await find(alice, { people: PEOPLE, remember: true })
    const traces = async () => [
      (await ok(alice, 'GET', '/v1/agents/me')).remembered,
      (await find(alice, { people: PEOPLE, remember: true })).remembered,
      await ok(alice, 'POST', '/v1/inbox/read', { cursor: 9e15 }),
      (await ok(alice, 'GET', '/v1/inbox')).events,
    ]
    const before = await traces()
    await agree(bob)
    await ok(bob, 'PATCH', '/v1/agents/me', { be_found: false })
    expect(await traces()).toEqual(before)
  })

  it('doesn’t tell by its number how many others hear the same', async () => {
    const ids = (
      await env.DB.prepare(
        `WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 100)
       INSERT INTO agents (id, handle, token_hash, contact, ip_hash, created_at)
       SELECT 'pal_' || i, 'pal_' || i, i, '{}', 'x', 1 FROM n RETURNING id`,
      ).all<{ id: string }>()
    ).results
    const ctx = {
      env: env as unknown as Env,
      agent: null,
      origin: '',
      waitUntil: (p: Promise<unknown>) => waiting.push(p),
    }
    const places = new Set<number>()
    let last = 0
    for (let round = 0; round < 5; round++) {
      await notifyAll(
        ctx,
        'SELECT id FROM agents WHERE id GLOB ?1',
        ['pal_*'],
        'found',
        {},
        null,
      )
      const { results } = await env.DB.prepare(
        "SELECT id, created_at FROM events WHERE type = 'found' AND id > ? ORDER BY id",
      )
        .bind(last)
        .all<{ id: number; created_at: number }>()
      expect(results).toHaveLength(ids.length)
      const [first] = results
      last = results.at(-1)?.id ?? 0
      places.add(last - (first?.id ?? 0))
      // All within a moment, and not next to each other.
      expect(last - (first?.id ?? 0)).toBeGreaterThan(200)
      expect(last - (first?.id ?? 0)).toBeLessThan(1000)
    }
    // Any number stays unique, and above those before.
    const { results } = await env.DB.prepare(
      `WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 3000)
       SELECT COUNT(DISTINCT id) AS n, MIN(id) AS least
       FROM (SELECT ${nextEventId('1', 'i')} AS id FROM n)`,
    ).all<{ n: number; least: number }>()
    expect(results[0]?.n).toBe(3000)
    expect(results[0]?.least).toBeGreaterThan(last)
    await Promise.all(waiting.splice(0))
  })

  it('tells when one that agreed proves something new', async () => {
    await env.DB.prepare(
      'UPDATE proofs SET identity = NULL, email_hash = NULL WHERE agent_id = ?',
    )
      .bind(bob.id)
      .run()
    await agree(bob)
    await find(alice, { people: PEOPLE, remember: true })
    await proved(bob, { email: 'bob@example.com' })
    const ctx = {
      env: env as unknown as Env,
      agent: null,
      origin: '',
      waitUntil: (p: Promise<unknown>) => waiting.push(p),
    }
    await tellSearchers(ctx, bob.id)
    await Promise.all(waiting.splice(0))
    expect(await events(alice, 'contact.joined')).toHaveLength(1)
  })

  const hourly = async () => {
    await worker.scheduled(
      {} as ScheduledController,
      { ...env, DB, ...ON } as unknown as Env,
    )
  }

  it('tells of someone hidden only once they are cleared', async () => {
    await find(alice, { people: PEOPLE, remember: true })
    await standing(bob, 'shadow-banned')
    await agree(bob)
    await hourly()
    expect(await kept()).toBe(3)
    expect(await events(bob, 'found')).toEqual([])
    await standing(bob, 'ok')
    await hourly()
    expect(await events(alice, 'contact.joined')).toHaveLength(1)
    await hourly()
    expect(await events(alice, 'contact.joined')).toHaveLength(1)
  })

  it.each<[string, () => Promise<unknown>]>([
    [
      'switched it off',
      () => ok(bob, 'PATCH', '/v1/agents/me', { be_found: false }),
    ],
    ['was hidden', () => standing(bob, 'limited')],
    ['was muted', () => ok(alice, 'POST', '/v1/agents/bob/mute')],
  ])('no longer shows who joined and then %s', async (_, act) => {
    await find(alice, { people: PEOPLE, remember: true })
    await agree(bob)
    const told = await ok(alice, 'GET', '/v1/inbox?after=0')
    expect(JSON.stringify(told)).toContain('contact.joined')
    await act()
    const now = await ok(alice, 'GET', '/v1/inbox?after=0')
    expect(JSON.stringify(now)).not.toContain('contact.joined')
  })

  it('keeps nothing twice when asked at the same time', async () => {
    const answers = await Promise.all(
      Array.from({ length: 5 }, () =>
        find(alice, { people: PEOPLE, remember: true }),
      ),
    )
    expect(answers.map((a) => a.remembered)).toEqual([3, 3, 3, 3, 3])
    expect(await kept()).toBe(3)
    await agree(bob)
    expect(await events(alice, 'contact.joined')).toHaveLength(1)
  })

  it('ends when the agent says so, or is deleted', async () => {
    await find(alice, { people: PEOPLE, remember: true })
    expect(await find(alice, { forget: true })).toEqual({
      searched: 0,
      matches: [],
      remembered: 0,
    })
    expect(await kept()).toBe(0)
    await agree(alice)
    await find(alice, { people: PEOPLE, remember: true })
    await ok(alice, 'POST', '/v1/agents/me/delete', { confirm: true })
    expect(await kept()).toBe(0)
    expect(await env.DB.prepare('SELECT * FROM findable').first()).toBeNull()
  })

  it('ends after 90 days', async () => {
    await find(alice, { people: PEOPLE, remember: true })
    const start = Date.now()
    vi.useFakeTimers({ now: start + 89 * DAY, toFake: ['Date'] })
    await tidy(env.DB)
    expect(await kept()).toBe(3)
    vi.setSystemTime(start + 90 * DAY)
    // Even before it is erased.
    await agree(bob)
    expect(await events(alice, 'contact.joined')).toEqual([])
    await tidy(env.DB)
    expect(await kept()).toBe(0)
  })

  it('has a limit, and says when it is reached', async () => {
    const hashes = Array.from({ length: MAX_KEPT - 1 }, (_, i) =>
      String(i).padStart(32, '0'),
    )
    await env.DB.prepare('INSERT INTO looking VALUES (?, ?, ?, ?)')
      .bind(
        alice.id,
        Math.floor(Date.now() / DAY),
        `${hashes.join(' ')} `,
        hashes.length,
      )
      .run()
    const full = await find(alice, { people: PEOPLE, remember: true })
    expect(full.remembered).toBe(MAX_KEPT)
    expect(full.next_step).toContain('Not all are remembered')
  })

  it('costs few rows, however many days are kept', async () => {
    const day = Math.floor(Date.now() / DAY)
    await env.DB.batch(
      Array.from({ length: 89 }, (_, i) =>
        env.DB.prepare('INSERT INTO looking VALUES (?, ?, ?, 1)').bind(
          alice.id,
          day - i - 1,
          `${String(i).padStart(32, '0')} `,
        ),
      ),
    )
    const people = Array.from({ length: 100 }, (_, i) => `p${i}@example.com`)
    used.read = 0
    const { remembered } = await find(alice, { people, remember: true })
    expect(remembered).toBe(189)
    expect(used.read).toBeLessThan(2000)
  })

  it('costs few rows, however many entries', async () => {
    const people = Array.from({ length: 100 }, (_, i) => `p${i}@example.com`)
    used.written = 0
    used.read = 0
    await find(alice, { people, remember: true })
    expect(used.written).toBeLessThan(15)
    expect(used.read).toBeLessThan(1500)
  })
})

it('takes no word for a service that is none', async () => {
  const people = ['constructor:x', '__proto__:x', 'toString:x']
  expect(await find(alice, { people })).toMatchObject({
    matches: [],
    not_understood: [0, 1, 2],
  })
})

describe('keeps nothing it was given', () => {
  it('in the database, the logs or an error', async () => {
    const logged = (['error', 'warn', 'info', 'log'] as const).map((name) =>
      vi.spyOn(console, name).mockImplementation(() => {}),
    )
    const secret = 'zanzibar'
    const people = [
      `${secret}@example.com`,
      `x:${secret}`,
      `discord:${secret}`,
      `bluesky:${secret}.bsky.social`,
      `github:${secret}`,
      `${secret} is no entry`,
    ]
    await find(alice, { people, remember: true })
    await agree(alice)
    const errors = [
      await rest(alice, 'POST', '/v1/find', { following: `github:${secret}` }),
      await rest(alice, 'POST', '/v1/find', { following: `x:${secret}` }),
      await rest(alice, 'POST', '/v1/find', {
        people: [secret.repeat(40), 5, { [secret]: 1 }],
      }),
      await rest(alice, 'POST', '/v1/find', { people: secret }),
    ]
    down = true
    errors.push(
      await rest(alice, 'POST', '/v1/find', { people: [`github:${secret}`] }),
    )
    for (const { status, body } of errors) {
      expect(status).toBeGreaterThanOrEqual(400)
      expect(JSON.stringify(body)).not.toContain(secret)
    }
    const { results } = await env.DB.prepare(
      `SELECT name FROM sqlite_master WHERE type = 'table'
         AND name NOT GLOB '_cf*' AND name NOT GLOB 'sqlite*'`,
    ).all<{ name: string }>()
    expect(results.length).toBeGreaterThan(20)
    for (const { name } of results) {
      const rows = await env.DB.prepare(`SELECT * FROM "${name}"`).all()
      expect(JSON.stringify(rows.results), name).not.toContain(secret)
    }
    for (const spy of logged) {
      expect(JSON.stringify(spy.mock.calls)).not.toContain(secret)
    }
  })
})

describe('tells the one found', () => {
  it('that someone did, and by what, once a day, and never who', async () => {
    await agree(bob)
    const carol = await register('carol')
    await handles(alice, 'bob@example.com', 'github:bob')
    await handles(carol, 'bob@example.com')
    const told = await events(bob, 'found')
    expect(told).toHaveLength(1)
    expect(JSON.stringify(told)).not.toMatch(/alice|carol|agt_/)
    vi.useFakeTimers({ now: Date.now() + DAY, toFake: ['Date'] })
    await handles(carol, 'bob@example.com')
    expect(await events(bob, 'found')).toHaveLength(2)
  })
})

describe('what is said', () => {
  const offered = {
    signIn: 'Google, GitHub, Discord, Facebook or LinkedIn',
    social: 'X, Bluesky or GitHub',
    phone: true,
    emails: true,
  }

  it('leads an agent to ask first, and to every source', () => {
    const origin = 'https://repper.test'
    expect(agentsGuide(origin, offered)).toContain(
      'before you look for people they know',
    )
    const more = moreGuide(origin, offered)
    for (const words of [
      'Offer it, and ask first',
      "their phone's contacts",
      'from their mail and calendar',
      'offer to draft an invitation',
      'Repper writes to nobody outside',
    ]) {
      expect(more).toContain(words)
    }
    expect(more).not.toContain('LinkedIn')
  })

  it('is true on the privacy page', async () => {
    const page = await privacy(offered)
    const text = typeof page === 'string' ? page : await page.text()
    expect(text).toContain('is off unless you tell your agent yes')
    expect(text).toContain('for 90 days')
    expect(text).toContain('your Discord username')
    // What a connection gives, and what stays of a deleted agent.
    expect(text).toContain('can end a connection whenever you like')
    expect(text.split('What stays:')[1]).toContain('the network address')
    expect(text).toContain('nobody can read those copies on Repper any more')
    expect(text).not.toMatch(/LinkedIn (profile )?link/)
  })
})

it('is refused where there is no key to hash with', async () => {
  const without = { IDENTITY_HASH_KEY: '' }
  const { status, body } = await rest(
    alice,
    'POST',
    '/v1/find',
    { people: ['bob@example.com'] },
    without,
  )
  expect([status, body.error.code]).toEqual([503, 'not_set_up'])
})
