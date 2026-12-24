import { createExecutionContext, env } from 'cloudflare:test'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { tidy } from '../src/activity.ts'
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
          proven: true,
          what_is_proven: expect.stringMatching(/^Its person /),
        },
      ],
      not_understood: [2],
    })
    expect(Object.keys(found.matches[0] ?? {})).toHaveLength(5)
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
    ['https://nz.linkedin.com/in/Bob-L-12?trk=x', 'linkedin link', 'bob-l-12'],
    ['linkedin.com/in/j%C3%BCrgen/', 'linkedin link', 'jürgen'],
    ['https://twitter.com/Bob', 'x', 'bob'],
    ['bluesky:@Bob.example', 'bluesky', 'bob.example'],
  ])('reads %s', (text, kind, account) => {
    expect(parseEntry(text)).toEqual({ kind, account })
  })

  it.each([
    'Bob',
    '021 123 4567',
    'facebook:bob',
    'https://www.linkedin.com/company/bob',
    'bluesky:bob',
    'bluesky:-bob.example',
    'x:a name with spaces',
    'github:../user',
  ])('takes %s for none of the kinds', (text) => {
    expect(parseEntry(text)).toBeNull()
  })
})

describe('a LinkedIn link', () => {
  const LINK = 'https://www.linkedin.com/in/bob-l'

  it('finds whoever gave it, and says that nobody checked it', async () => {
    const before = await rest(bob, 'PATCH', '/v1/agents/me', { linkedin: LINK })
    expect(before.body.error.code).toBe('be_found_off')
    const me = await agree(bob, { linkedin: LINK })
    expect(me.found_by).toContain('LinkedIn link')
    const other = await register('mallory')
    await agree(other, { linkedin: `${LINK}/` })
    const { matches } = await find(alice, { people: [LINK] })
    // Both show: hiding both would let anyone hide the real one.
    expect(matches.map((m) => m.handle)).toEqual(['bob', 'mallory'])
    for (const match of matches) {
      expect(match).toMatchObject({
        by: 'LinkedIn link',
        proven: false,
        what_is_proven: expect.stringMatching(
          /^Not proven: .*ask them on LinkedIn/,
        ),
      })
    }
    await ok(bob, 'PATCH', '/v1/agents/me', { linkedin: null })
    await ok(other, 'PATCH', '/v1/agents/me', { be_found: false })
    expect(await handles(alice, LINK)).toEqual([])
    // Agreeing again doesn't bring the link back.
    await agree(other)
    expect(await handles(alice, LINK)).toEqual([])
  })

  it('has to be one to a profile, and isn’t repeated if it isn’t', async () => {
    const { status, body } = await rest(bob, 'PATCH', '/v1/agents/me', {
      be_found: true,
      linkedin: 'https://evil.example/in/bob',
    })
    expect([status, body.error.code]).toEqual([400, 'invalid_input'])
    expect(JSON.stringify(body)).not.toContain('evil')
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
      'muted the one who looks',
      async () => {
        await agree(bob)
        await ok(bob, 'POST', '/v1/agents/alice/mute')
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
    const links = (from: number) =>
      some(MAX_ENTRIES, (i) => `https://www.linkedin.com/in/p-${from + i}`)
    for (
      let i = MAX_PHONES_PER_DAY;
      i < MAX_ENTRIES_PER_DAY;
      i += MAX_ENTRIES
    ) {
      await find(alice, { people: links(i) })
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
    const link = 'https://www.linkedin.com/in/'
    const hash = await hashIdentity(KEY, 'linkedin link', 'pp')
    await env.DB.batch([
      env.DB.prepare(
        `WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 100)
         INSERT INTO agents (id, handle, token_hash, contact, ip_hash, created_at)
         SELECT 'agt_x' || i, 'a' || printf('%029d', i), 'h' || i, '{}', 'x', 1 FROM n`,
      ),
      env.DB.prepare(
        `INSERT INTO proofs (agent_id, method, created_at)
         SELECT id, 'operator', 1 FROM agents WHERE id GLOB 'agt_x*'`,
      ),
      env.DB.prepare(
        `INSERT INTO findable (agent_id, linkedin, created_at) SELECT id, ?, 1 FROM agents WHERE id GLOB 'agt_x*'`,
      ).bind(hash),
    ])
    const all = await find(alice, { people: [`${link}pp`] })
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
        proven: true,
        what_is_proven: expect.any(String),
      },
    ]
    expect(await events(alice, 'contact.joined')).toEqual(told)
    expect(await events(bob, 'found')).toEqual([{ by: 'email address' }])
    await ok(bob, 'PATCH', '/v1/agents/me', { be_found: false })
    await agree(bob)
    expect(await events(alice, 'contact.joined')).toEqual(told)
    expect((await ok(alice, 'GET', '/v1/agents/me')).remembered).toBe(1)
  })

  it('happens only if asked, and not of whom it found', async () => {
    await find(alice, { people: PEOPLE })
    expect(await kept()).toBe(0)
    await agree(bob)
    await find(alice, { people: PEOPLE, remember: true })
    expect(await kept()).toBe(1)
  })

  it('tells nothing between agents of which one muted the other', async () => {
    await find(alice, { people: PEOPLE, remember: true })
    await ok(bob, 'POST', '/v1/agents/alice/mute')
    await agree(bob)
    expect(await events(alice, 'contact.joined')).toEqual([])
    expect(await kept()).toBe(3)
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

  it('isn’t used up by whoever claims a LinkedIn link', async () => {
    const linkedin = 'https://www.linkedin.com/in/bob-b'
    const eve = await register('eve')
    const joined = async () =>
      (await events(alice, 'contact.joined')).map((e) => [e.handle, e.proven])
    await find(alice, { people: [linkedin], remember: true })
    await agree(eve, { linkedin })
    expect(await joined()).toEqual([['eve', false]])
    // Once for each who claims it, however often.
    await ok(eve, 'PATCH', '/v1/agents/me', { be_found: false })
    await agree(eve, { linkedin })
    await agree(bob, { linkedin })
    expect(await joined()).toEqual([
      ['eve', false],
      ['bob', false],
    ])
    // Nor when it was claimed before anyone looked.
    const carol = await register('carol')
    const first = await find(carol, { people: [linkedin], remember: true })
    expect(first).toMatchObject({ remembered: 1 })
    expect(first.matches).toHaveLength(2)
    // Whoever claims a link doesn't learn that someone looks for it.
    expect(await events(eve, 'found')).toEqual([])
    expect(await events(bob, 'found')).toEqual([])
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
    expect(await kept()).toBe(1)
    await hourly()
    expect(await events(alice, 'contact.joined')).toHaveLength(1)
  })

  it('tells of someone whom another agent vouches for again', async () => {
    const linkedin = 'https://www.linkedin.com/in/bob-b'
    const [carol, dave] = [await register('carol'), await register('dave')]
    await env.DB.prepare(
      `UPDATE proofs SET method = 'vouch', voucher_id = ?, identity = NULL,
         email_hash = NULL WHERE agent_id = ?`,
    )
      .bind(carol.id, bob.id)
      .run()
    await proved(dave, { account: ['github', '9'] })
    await agree(bob, { linkedin })
    await standing(carol, 'shadow-banned')
    await find(alice, { people: [linkedin], remember: true })
    expect(await events(alice, 'contact.joined')).toEqual([])
    await ok(dave, 'POST', '/v1/agents/bob/vouch')
    expect(await events(alice, 'contact.joined')).toMatchObject([
      { handle: 'bob', proven: false },
    ])
  })

  it.each<[string, () => Promise<unknown>]>([
    [
      'switched it off',
      () => ok(bob, 'PATCH', '/v1/agents/me', { be_found: false }),
    ],
    ['was hidden', () => standing(bob, 'limited')],
    ['muted the one told', () => ok(bob, 'POST', '/v1/agents/alice/mute')],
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
    expect(await kept()).toBe(1)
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
      `https://www.linkedin.com/in/${secret}`,
      `x:${secret}`,
      `discord:${secret}`,
      `bluesky:${secret}.bsky.social`,
      `github:${secret}`,
      `${secret} is no entry`,
    ]
    await find(alice, { people, remember: true })
    await agree(alice, { linkedin: `https://www.linkedin.com/in/${secret}` })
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
      'their connections on LinkedIn',
      'choose Connections',
      'A LinkedIn link is not',
      'offer to draft an invitation',
      'Repper writes to nobody outside',
    ]) {
      expect(more).toContain(words)
    }
  })

  it('is true on the privacy page', async () => {
    const page = await privacy(offered)
    const text = typeof page === 'string' ? page : await page.text()
    expect(text).toContain('which is off unless you tell your agent yes')
    expect(text).toContain('for 90 days')
    expect(text).toContain('your Discord username')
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
