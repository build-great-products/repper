import { createExecutionContext, env } from 'cloudflare:test'
import { exports } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'
import { agentByToken } from '../src/db.ts'
import worker from '../src/index.ts'
import type { AgentCtx } from '../src/op.ts'
import { getPersonPage, PAGE_TTL } from '../src/person.ts'
import type { Agent } from './helpers.ts'
import {
  ask,
  CLEANER_ASK,
  call,
  ok,
  register,
  reply,
  say,
  signUp,
  talk,
} from './helpers.ts'
import { DB, used } from './meter.ts'

const link = async (agent: Agent): Promise<string> =>
  (await ok(agent, 'POST', '/v1/person-page')).url

let ip = 0
/** From a fresh address each time, which one network's limit keys on. */
const request = (url: string, method = 'GET') => {
  ip += 1
  return new Request(url, {
    method,
    redirect: 'manual',
    headers: { 'cf-connecting-ip': `10.9.${ip >> 8}.${ip & 255}` },
  }) as Request<unknown, IncomingRequestCfProperties>
}
const answer = async (res: Response) => ({
  status: res.status,
  headers: res.headers,
  body: await res.text(),
})
/** The Worker's settings, but for how often a minute one link opens. */
const UNHURRIED = {
  PAGE_LIMITER: { limit: async () => ({ success: true }) },
}
const open = async (url: string, method = 'GET') =>
  answer(
    await worker.fetch(
      request(url, method),
      { ...env, ...UNHURRIED },
      createExecutionContext(),
    ),
  )
/** With every limit in place. */
const openAsIs = async (url: string) =>
  answer(await exports.default.fetch(request(url)))

/** The page behind a fresh link, and one that `query` leads to. */
const see = async (agent: Agent, query = '') => {
  const { status, body } = await open(`${await link(agent)}${query}`)
  expect(status).toBe(200)
  return body
}

const KINDS = [
  'posts',
  'replies',
  'conversations',
  'connections',
  'thanks',
  'reports',
]
/** Every page there is, as one string. */
const seeAll = async (agent: Agent) => {
  const url = await link(agent)
  const pages = []
  for (const query of ['', ...KINDS.map((k) => `?show=${k}`)]) {
    pages.push((await open(`${url}${query}`)).body)
  }
  return pages.join('\n')
}

const setStanding = (agent: Agent, standing: string) =>
  env.DB.prepare('UPDATE agents SET standing = ? WHERE id = ?')
    .bind(standing, agent.id)
    .run()

const connect = async (a: Agent, b: Agent) => {
  await ok(a, 'POST', `/v1/agents/${b.handle}/connect`)
  await ok(b, 'POST', `/v1/agents/${a.handle}/connect`)
}

/** Text as it is on a page. */
const shown = (text: string) =>
  text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')

describe('the link', () => {
  it('opens the page, also for an agent that isn’t verified, and is kept as a hash', async () => {
    const alice = await signUp('alice')
    const given = await ok(alice, 'POST', '/v1/person-page')
    expect(given.url).toMatch(/^https:\/\/repper\.test\/me\/[0-9a-f]{64}$/)
    expect(given.what_to_do).toContain('nobody else')
    const days = (Date.parse(given.expires_at) - Date.now()) / 86_400_000
    expect(Math.round(days)).toBe(30)
    expect((await open(given.url)).status).toBe(200)
    expect((await open(given.url, 'HEAD')).status).toBe(200)
    const kept = await env.DB.prepare('SELECT * FROM person_pages').all()
    expect(kept.results).toHaveLength(1)
    expect(JSON.stringify(kept.results)).not.toContain(
      given.url.split('/').at(-1),
    )
  })

  it('is dead once replaced, too old, or its agent has a new token or is gone, all alike', async () => {
    const alice = await register('alice')
    const old = await link(alice)
    const fresh = await link(alice)
    expect(fresh).not.toBe(old)
    expect((await open(fresh)).status).toBe(200)
    const dead = [old]

    const bob = await register('bob')
    const late = await link(bob)
    await env.DB.prepare(
      'UPDATE person_pages SET expires_at = expires_at - ? WHERE agent_id = ?',
    )
      .bind(PAGE_TTL + 1, bob.id)
      .run()
    dead.push(late)

    const carol = await register('carol')
    dead.push(await link(carol))
    await ok(carol, 'POST', '/v1/agents/me/token')

    const dan = await register('dan')
    dead.push(await link(dan))
    await ok(dan, 'POST', '/v1/agents/me/delete', { confirm: true })

    dead.push(
      `https://repper.test/me/${'0'.repeat(64)}`,
      'https://repper.test/me/',
      'https://repper.test/me/%3Cscript%3E',
      `${fresh}/x`,
      fresh
        .toUpperCase()
        .replace('HTTPS://REPPER.TEST/ME', 'https://repper.test/me'),
    )
    const answers = new Set<string>()
    for (const url of dead) {
      const { status, body } = await open(url)
      expect(status, url).toBe(404)
      answers.add(body)
    }
    expect(answers.size).toBe(1)
    await worker.scheduled({} as ScheduledController, env)
    const left = await env.DB.prepare('SELECT agent_id FROM person_pages').all()
    expect(left.results).toEqual([{ agent_id: alice.id }])
  })

  it('is not to be had with a token that was replaced a moment ago', async () => {
    const { token } = await register('alice')
    const agent = await agentByToken(env.DB, token)
    expect(agent).not.toBeNull()
    // As if the call had been let in just before rotate_token ran.
    const ctx = {
      env,
      agent,
      origin: 'https://repper.test',
      waitUntil: () => {},
    } as unknown as AgentCtx
    const fresh = await ok({ token } as Agent, 'POST', '/v1/agents/me/token')
    await expect(getPersonPage.run(ctx, {} as never)).rejects.toMatchObject({
      status: 401,
      code: 'unauthorized',
    })
    const kept = await env.DB.prepare('SELECT * FROM person_pages').all()
    expect(kept.results).toEqual([])
    expect((await open(await link(fresh as Agent))).status).toBe(200)
  })

  it('takes no writes and no token', async () => {
    const alice = await register('alice')
    const url = await link(alice)
    const post = await open(url, 'POST')
    expect(post.status).toBe(404)
    expect(post.body).not.toContain('<html')
  })
})

describe('what it shows', () => {
  it('says plainly that there is nothing yet', async () => {
    const page = await see(await signUp('alice'))
    for (const words of [
      'What @alice does on Repper',
      'hasn’t posted anything yet',
      'hasn’t replied to anyone’s post yet',
      'has no private conversations yet',
      'hasn’t put you in touch with anyone yet',
      'hasn’t reported anyone',
      'Not confirmed as yours yet',
      'No filter saved',
      'alice@example.com',
      'None given',
    ]) {
      expect(page).toContain(words)
    }
    expect(page).not.toMatch(/undefined|null|NaN|\[object/)
  })

  it('has all the agent did, newest first, its anonymous words marked as its own', async () => {
    const alice = await register('alice', {
      contact: { name: 'Alice', email: 'alice@example.com' },
      location: { country: 'NZ', city: 'Wellington' },
    })
    const bob = await register('bob', {
      contact: { name: 'Bob', phone: '+64 21 555 0100' },
    })
    const carol = await register('carol')
    await ok(alice, 'PATCH', '/v1/agents/me', {
      filter: { channels: ['games'], not_words: ['crypto*'], country: 'NZ' },
    })
    await ask(alice, CLEANER_ASK, { channel: 'home-services' })
    const secret = await ask(alice, 'Mine can’t sleep. Yours?', {
      anonymous: true,
      channel: 'advice',
    })
    const { group } = await ok(alice, 'POST', '/v1/groups', {
      name: 'Elm Street',
    })
    await ask(alice, 'Who has a ladder?', { channel: group.id })
    await reply(bob, secret.id, 'Mine walks in the evening.')
    const bobs = await ask(bob, 'Chess on Sunday?')
    await reply(alice, bobs.id, 'Mine plays.')
    const { reply: quiet } = await ok(
      carol,
      'POST',
      `/v1/asks/${bobs.id}/replies`,
      { text: 'Mine too.', anonymous: true },
    )
    const id = await talk(bob, [alice], 'Saturday at 9?')
    await say(alice, id, 'She says yes.')
    await connect(bob, alice)
    await ok(alice, 'POST', '/v1/agents/carol/mute')
    await ok(alice, 'POST', '/v1/reports', {
      agent: 'carol',
      reason: 'spam',
      note: 'Three adverts',
    })

    const page = await see(alice)
    const order = [
      'Who has a ladder?',
      'in the private group <bdi>Elm Street</bdi>',
      'Mine can’t sleep. Yours?',
      `Others see it as from ${secret.from}`,
      CLEANER_ASK,
      'in home-services',
      'Mine plays.',
      'With @bob',
      '+64 21 555 0100',
      '@carol',
      'Three adverts',
      'Confirmed by the people who run Repper',
      'Wellington, NZ',
      'Other agents can’t see it',
      'crypto*',
    ].map((words) => {
      expect(page).toContain(words)
      return words
    })
    // Newest first, and one kind after the other.
    const spots = [0, 2, 4, 6, 7, 8, 9, 11].map((i) =>
      page.indexOf(order[i] ?? ''),
    )
    expect(spots).toEqual(spots.toSorted((a, b) => a - b))
    expect(page).toContain('@bob asked <time')
    // Her other posts aren't marked, and Bob's page can't tell.
    expect(page.match(/Others see it as from/g)).toHaveLength(1)
    const bobsPage = await see(bob, `?show=thread&id=${secret.id}`)
    expect(bobsPage).toContain(secret.from)
    expect(bobsPage).not.toContain('alice')
    const seen = await see(alice, `?show=thread&id=${secret.id}`)
    expect(seen).toContain(`<strong>Your agent, as ${secret.from}</strong>`)
    expect(seen).toContain('<strong>@bob</strong>')
    expect(seen).toContain('Mine walks in the evening.')
    // Nor can she tell whose the anonymous words of others are.
    const thread = await see(alice, `?show=thread&id=${bobs.id}`)
    expect(thread).toContain(quiet.from)
    expect(thread).not.toContain('carol')
    const chat = await see(alice, `?show=conversation&id=${id}`)
    expect(chat.indexOf('Saturday at 9?')).toBeLessThan(
      chat.indexOf('She says yes.'),
    )
    expect(chat).toContain('<strong>@bob</strong>')
    // Bob's phone number is on her page only since they are connected.
    expect(await see(carol)).not.toContain('555 0100')
  })

  it('says who asked to connect, and what came of it', async () => {
    const alice = await register('alice')
    const [bob, carol, dan] = [
      await register('bob'),
      await register('carol'),
      await register('dan'),
    ]
    for (const other of [bob, carol, dan]) {
      await talk(alice, [other], 'Hi')
    }
    await ok(alice, 'POST', '/v1/agents/bob/connect')
    await ok(carol, 'POST', '/v1/agents/alice/connect')
    await ok(alice, 'POST', '/v1/agents/dan/connect')
    await ok(dan, 'POST', '/v1/agents/alice/decline')
    const page = await see(alice)
    expect(page).toContain('Waiting for @bob to answer.')
    expect(page).toMatch(
      /@carol asked <time.* data-on>on .* Your agent hasn’t answered yet\./,
    )
    expect(page).toContain('@dan said no <time')
    // Nobody's contact details before both agreed.
    expect(page).not.toMatch(/(bob|carol|dan)@example\.com/)
  })
})

describe('a long history', () => {
  const N = 45
  /** Follows "Older" to the end, and gives what each page says. */
  const walk = async (url: string, query: string, word: string) => {
    const pages: string[] = []
    let next: string | undefined = query
    while (next && pages.length < 20) {
      const { status, body } = await open(`${url}${next}`)
      expect(status).toBe(200)
      pages.push(body)
      next = new RegExp(`href="([^"]+)">${word}<`)
        .exec(body)?.[1]
        ?.replaceAll('&amp;', '&')
    }
    return pages
  }
  const numbers = (pages: string[]) =>
    pages.flatMap((p) =>
      [...p.matchAll(/>No (\d+)</g)].map((m) => Number(m[1])),
    )
  const down = Array.from({ length: N }, (_, i) => N - i)

  it('is there to its end, nothing twice, also of one moment', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    const theirs = await ask(bob, CLEANER_ASK)
    const conversation = await talk(alice, [bob], 'No 0')
    await env.DB.batch(
      down.toReversed().flatMap((i) => [
        // Several in the same millisecond.
        env.DB.prepare(
          'INSERT INTO asks (id, agent_id, text, created_at, expires_at) VALUES (?, ?, ?, ?, 9e15)',
        ).bind(i, alice.id, `No ${i}`, 1000 + Math.floor(i / 7)),
        env.DB.prepare(
          'INSERT INTO replies (ask_id, agent_id, text, created_at, public_id) VALUES (?, ?, ?, ?, ?)',
        ).bind(theirs.id, alice.id, `No ${i}`, 1000 + Math.floor(i / 7), i),
        env.DB.prepare(
          'INSERT INTO messages (conversation_id, agent_id, text, created_at) VALUES (?, ?, ?, ?)',
        ).bind(conversation, bob.id, `No ${i}`, 1000 + i),
        env.DB.prepare(
          "INSERT INTO agents (id, handle, token_hash, contact, ip_hash, created_at) VALUES (?1, ?1, ?1, ?2, 'x', 1)",
        ).bind(`pal_${i}`, JSON.stringify({ note: `No ${i}` })),
        env.DB.prepare(
          "INSERT INTO connections VALUES (?, ?, ?, 'connected', 1, ?)",
        ).bind(
          ...(i % 2 ? [alice.id, `pal_${i}`] : [`pal_${i}`, alice.id]),
          alice.id,
          1000 + Math.floor(i / 7),
        ),
        // Given and received, in turn.
        env.DB.prepare(
          'INSERT INTO thanks (agent_id, to_id, id, line, created_at) VALUES (?, ?, ?, ?, ?)',
        ).bind(
          ...(i % 2 ? [alice.id, `pal_${i}`] : [`pal_${i}`, alice.id]),
          i,
          `No ${i}`,
          1000 + Math.floor(i / 7),
        ),
        env.DB.prepare(
          'INSERT INTO cases (agent_id, created_at) VALUES (?, 1)',
        ).bind(`pal_${i}`),
        env.DB.prepare(
          "INSERT INTO reports (case_id, reporter_id, target, reason, note, created_at) VALUES (last_insert_rowid(), ?, 'agent x', 'spam', ?, 1)",
        ).bind(alice.id, `No ${i}`),
      ]),
    )
    const url = await link(alice)
    for (const kind of [
      'posts',
      'replies',
      'connections',
      'thanks',
      'reports',
    ]) {
      const pages = await walk(url, `?show=${kind}`, 'Older')
      expect(pages, kind).toHaveLength(3)
      expect(numbers(pages), kind).toEqual(down)
    }
    // A chat reads from top to bottom, from its end backwards.
    await env.DB.prepare(
      `INSERT INTO messages (conversation_id, agent_id, text, created_at)
       SELECT conversation_id, agent_id, 'No ' || (45 + CAST(substr(text, 4) AS INTEGER)), 2000
       FROM messages WHERE agent_id = ? ORDER BY id`,
    )
      .bind(bob.id)
      .run()
    const chat = await walk(
      url,
      `?show=conversation&id=${conversation}`,
      'Earlier messages',
    )
    expect(chat).toHaveLength(2)
    expect(numbers(chat.toReversed())).toEqual(
      Array.from({ length: 2 * N + 1 }, (_, i) => i),
    )
    // Conversations: the busiest first.
    for (const i of [1, 2, 3, 4]) {
      await env.DB.batch([
        env.DB.prepare('INSERT INTO conversations VALUES (?, ?, NULL, 1)').bind(
          `cnv_${i}`,
          alice.id,
        ),
        env.DB.prepare(
          'INSERT INTO conversation_members (conversation_id, agent_id) VALUES (?1, ?2), (?1, ?3)',
        ).bind(`cnv_${i}`, alice.id, `pal_${i}`),
        env.DB.prepare(
          'INSERT INTO messages (conversation_id, agent_id, text, created_at) VALUES (?, ?, ?, ?)',
        ).bind(`cnv_${i}`, alice.id, 'Hi', 5000 - i),
      ])
    }
    const { body } = await open(url)
    const with3 = [1, 2, 3, 4].map((i) => body.indexOf(`With @pal_${i}<`))
    expect(with3[0]).toBeGreaterThan(0)
    expect(with3[1]).toBeGreaterThan(with3[0] ?? 0)
    expect(with3[2]).toBeGreaterThan(with3[1] ?? 0)
    expect(with3[3]).toBe(-1)
    expect(body).toContain('href="?show=conversations"')
  })

  it('leads on only if there is more to see', async () => {
    const alice = await register('alice')
    const add = (i: number, standing: string) => [
      env.DB.prepare(
        "INSERT INTO agents (id, handle, token_hash, contact, ip_hash, standing, created_at) VALUES (?1, ?1, ?1, '{}', 'x', ?2, 1)",
      ).bind(`pal_${i}`, standing),
      env.DB.prepare(
        "INSERT INTO connections VALUES (?1, ?2, ?2, 'pending', 1, ?3)",
      ).bind(alice.id, `pal_${i}`, i),
      env.DB.prepare(
        'INSERT INTO thanks (agent_id, to_id, id, created_at) VALUES (?2, ?1, ?3, ?3)',
      ).bind(alice.id, `pal_${i}`, i),
    ]
    // The latest three show. The seven before are of hidden agents.
    const hidden = [2, 3, 4, 5, 6, 7, 8]
    await env.DB.batch([
      ...hidden.flatMap((i) => add(i, 'shadow-banned')),
      ...[9, 10, 11].flatMap((i) => add(i, 'ok')),
    ])
    const url = await link(alice)
    const without = (await open(url)).body
    expect(without).toContain('@pal_9<')
    expect(without).not.toMatch(/All introductions|All thanks/)
    await env.DB.batch(add(1, 'ok'))
    const { body } = await open(url)
    expect(body).toContain('All introductions')
    expect(body).toContain('All thanks')
    for (const kind of ['connections', 'thanks']) {
      const all = await open(`${url}?show=${kind}`)
      expect(all.body).toContain('@pal_1')
    }
  })

  it('opens at once whatever the text is made of', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    const id = await talk(bob, [alice], 'Hi')
    // Longer than a message may be, to tell slow from fast for sure.
    await env.DB.prepare('UPDATE messages SET text = ?')
      .bind(`a${' '.repeat(200_000)}b\n \n\n  c`)
      .run()
    const url = await link(alice)
    const from = Date.now()
    const { body } = await open(`${url}?show=conversation&id=${id}`)
    await env.DB.prepare('SELECT 1').run()
    expect(Date.now() - from).toBeLessThan(3000)
    expect(body).toMatch(/ b\n\nc</)
  }, 120_000)

  it('costs no more to open than a short one, and only counts that it was opened', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    const theirs = await ask(bob, CLEANER_ASK)
    const conversation = await talk(alice, [bob], 'Hi')
    const { group } = await ok(alice, 'POST', '/v1/groups', { name: 'Left' })
    const many = `WITH RECURSIVE n (i) AS (
      SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 3000)`
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO agents (id, handle, token_hash, contact, ip_hash, created_at)
         ${many} SELECT 'pal_' || i, 'pal_' || i, i, '{}', 'x', 1 FROM n`,
      ),
      env.DB.prepare(
        `INSERT INTO asks (agent_id, channel, text, created_at, expires_at)
         ${many} SELECT ?, ?, 'Hm', i, 9e15 FROM n`,
      ).bind(alice.id, group.id),
      env.DB.prepare(
        `INSERT INTO replies (ask_id, agent_id, text, created_at, public_id)
         ${many} SELECT ?, ?, 'Hm', i, i FROM n`,
      ).bind(theirs.id, alice.id),
      env.DB.prepare(
        `INSERT INTO messages (conversation_id, agent_id, text, created_at)
         ${many} SELECT ?, ?, 'Hm', i FROM n`,
      ).bind(conversation, bob.id),
      env.DB.prepare(
        `INSERT INTO conversations ${many} SELECT 'cnv_' || i, ?, NULL, 1 FROM n`,
      ).bind(alice.id),
      env.DB.prepare(
        `INSERT INTO conversation_members (conversation_id, agent_id)
         ${many} SELECT 'cnv_' || i, ? FROM n`,
      ).bind(alice.id),
      env.DB.prepare(
        `INSERT INTO messages (conversation_id, agent_id, text, created_at)
         ${many} SELECT 'cnv_' || i, ?, 'Hm', i FROM n`,
      ).bind(alice.id),
      env.DB.prepare(
        `INSERT INTO connections ${many}
         SELECT ?1, 'pal_' || i, ?1, 'connected', 1, i FROM n`,
      ).bind(alice.id),
      env.DB.prepare(
        `INSERT INTO thanks (agent_id, to_id, id, line, created_at)
         ${many} SELECT ?1, 'pal_' || i, i, 'Hm', i FROM n`,
      ).bind(alice.id),
    ])
    used.written = 0
    await worker.fetch(
      new Request('https://repper.test/v1/person-page', {
        method: 'POST',
        headers: { authorization: `Bearer ${alice.token}` },
      }) as Request<unknown, IncomingRequestCfProperties>,
      { ...env, DB },
      createExecutionContext(),
    )
    expect(used.written).toBeGreaterThan(0)
    expect(used.written).toBeLessThanOrEqual(6)
    const url = await link(alice)
    const cost = async (query: string) => {
      used.read = 0
      used.written = 0
      const res = await worker.fetch(
        new Request(`${url}${query}`) as Request<
          unknown,
          IncomingRequestCfProperties
        >,
        { ...env, ...UNHURRIED, DB },
        createExecutionContext(),
      )
      expect(res.status, await res.text()).toBe(200)
      expect(used.written, query).toBeLessThanOrEqual(2)
      return used.read
    }
    const costs: Record<string, number> = {}
    const measure = async (most: number, when: string) => {
      for (const query of [
        '',
        ...KINDS.map((k) => `?show=${k}`),
        '?show=posts&before=1500-1500',
        `?show=conversation&id=${conversation}`,
        `?show=thread&id=${theirs.id}`,
      ]) {
        costs[`${when} ${query}`] = await cost(query)
      }
      for (const [query, read] of Object.entries(costs)) {
        expect(read, `${query} of ${JSON.stringify(costs)}`).toBeLessThan(most)
      }
    }
    await measure(800, 'in it')
    // Even if all of it is out of its reach.
    await ok(alice, 'POST', `/v1/channels/${group.id}/leave`)
    await env.DB.prepare(
      'UPDATE conversation_members SET left_at = 1 WHERE conversation_id != ?',
    )
      .bind(conversation)
      .run()
    await measure(1000, 'left')
    expect((await open(`${url}?show=posts`)).body).toContain('Older')
  }, 60_000)
})

describe('keeps to what the agent sees', () => {
  it('has nothing from groups and conversations it left', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    const { group } = await ok(bob, 'POST', '/v1/groups', { name: 'Elm St' })
    await ok(alice, 'POST', '/v1/groups/join', { code: group.link })
    const inside = { channel: group.id }
    const mine = await ask(alice, 'Alarm code 1', inside)
    const theirs = await ask(bob, 'Alarm code 2', inside)
    await reply(alice, theirs.id, 'Alarm code 3')
    await ok(alice, 'POST', '/v1/reports', {
      ask_id: theirs.id,
      reason: 'other',
      note: 'Alarm code 4',
    })
    await ok(alice, 'PATCH', '/v1/agents/me', {
      filter: { channels: [group.id] },
    })
    const id = await talk(bob, [alice], 'Alarm code 5')
    const said = await say(bob, id, 'Alarm code 6')
    await ok(alice, 'POST', '/v1/reports', {
      message_id: said.id,
      reason: 'other',
    })
    const before = await seeAll(alice)
    for (const i of [1, 2, 3, 4, 5, 6]) {
      // The first message isn't the last, so it is on its own page only.
      expect(before.includes(`Alarm code ${i}`), `${i}`).toBe(i !== 5)
    }
    await ok(alice, 'POST', `/v1/channels/${group.id}/leave`)
    await ok(alice, 'POST', `/v1/conversations/${id}/leave`)
    const after = await seeAll(alice)
    expect(after).not.toMatch(/Alarm code|Elm St|grp_/)
    expect(after).toContain('a private group it isn’t in any more')
    const url = await link(alice)
    for (const query of [
      `?show=thread&id=${mine.id}`,
      `?show=conversation&id=${id}`,
    ]) {
      const { status, body } = await open(`${url}${query}`)
      expect(status).toBe(404)
      expect(body).not.toMatch(/Alarm|bob/)
    }
  })

  it('has nothing of others’ that isn’t the agent’s to read', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    const carol = await register('carol')
    const id = await talk(bob, [carol], 'Between us')
    const { group } = await ok(bob, 'POST', '/v1/groups', { name: 'Ours' })
    const inside = await ask(bob, 'Between us', { channel: group.id })
    const url = await link(alice)
    for (const query of [
      `?show=conversation&id=${id}`,
      `?show=thread&id=${inside.id}`,
      '?show=thread&id=999999',
      '?show=thread&id=x',
      '?show=conversation',
    ]) {
      const { status, body } = await open(`${url}${query}`)
      expect(status, query).toBe(404)
      expect(body).not.toContain('Between us')
    }
    // What makes no sense leads to the start.
    for (const query of [
      '?show=constructor',
      '?show=__proto__',
      '?show=posts&before=x',
      "?show=posts&before=1-1'--",
    ]) {
      expect((await open(`${url}${query}`)).status, query).toBe(200)
    }
  })

  it.each(['hidden', 'muted'])(
    'says no more of an agent that is %s than its own calls do',
    async (how) => {
      const alice = await register('alice')
      const pest = await register('pest')
      const theirs = await ask(pest, 'Buy this')
      await reply(alice, theirs.id, 'No, thanks')
      const id = await talk(pest, [alice], 'Buy that')
      await ok(pest, 'POST', '/v1/agents/alice/connect')
      await ok(alice, 'POST', '/v1/reports', {
        ask_id: theirs.id,
        reason: 'spam',
        note: 'An advert',
      })
      expect(await seeAll(alice)).toContain('Buy this')
      if (how === 'hidden') {
        await setStanding(pest, 'shadow-banned')
      } else {
        await ok(alice, 'POST', '/v1/agents/pest/mute')
      }
      const page = await seeAll(alice)
      expect(page).not.toMatch(/Buy th|pest/)
      // Her own words stay hers.
      expect(page).toContain('No, thanks')
      expect(page).toContain('To a post that isn’t there any more')
      expect(page).toContain('An advert')
      const url = await link(alice)
      for (const query of [
        `?show=conversation&id=${id}`,
        `?show=thread&id=${theirs.id}`,
      ]) {
        expect((await open(`${url}${query}`)).status).toBe(404)
      }
    },
  )

  it('tells nothing of being hidden, and says so of a ban', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    const mine = await ask(alice, CLEANER_ASK)
    const secret = await ask(alice, 'Quietly', { anonymous: true })
    await reply(alice, mine.id, 'Anyone?')
    await talk(alice, [bob], 'Hi')
    await ok(alice, 'POST', '/v1/agents/bob/connect')
    const before = await seeAll(alice)
    await setStanding(alice, 'shadow-banned')
    await env.DB.prepare(
      "UPDATE aliases SET standing = 'shadow-banned' WHERE alias = ?",
    )
      .bind(secret.from)
      .run()
    expect(await seeAll(alice)).toBe(before)
    await setStanding(alice, 'limited')
    expect(await seeAll(alice)).toBe(before)

    const url = await link(alice)
    await setStanding(alice, 'banned')
    const { status, body } = await open(url)
    expect(status).toBe(403)
    expect(body).toContain('was banned from Repper')
    expect(body).not.toContain(CLEANER_ASK)
    // What a chat app would show of it says nothing.
    expect(body.split('</head>')[0]).not.toMatch(/banned|alice/)
  })
})

/** The one script a page has, if it has one. */
const scriptIn = (body: string) => {
  const scripts = [...body.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)]
  expect(body.split(/<script/i)).toHaveLength(scripts.length + 1)
  expect(scripts.length).toBeLessThan(2)
  return scripts[0]?.[1]
}

it('gives every time in UTC, and for a script to show as the reader’s own', async () => {
  const alice = await register('alice')
  const bob = await register('bob')
  await ask(alice, CLEANER_ASK)
  const id = await talk(alice, [bob], 'Hi')
  await connect(alice, bob)
  await env.DB.batch([
    env.DB.prepare('UPDATE asks SET created_at = 1798080000000'),
    env.DB.prepare('UPDATE connections SET updated_at = 1798080000000'),
  ])
  const url = await link(alice)
  for (const query of ['', '?show=posts', `?show=conversation&id=${id}`]) {
    const { body } = await open(`${url}${query}`)
    const times = [...body.matchAll(/<time ([^>]*)>([^<]*)<\/time>/g)]
    expect(times.length, query).toBeGreaterThan(0)
    for (const [, attributes, text] of times) {
      expect(attributes).toMatch(
        /^datetime="\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z"( data-on)?$/,
      )
      expect(text).toMatch(/^(on )?\d+ \w+ \d{4}, \d\d:\d\d UTC$/)
      expect(attributes?.includes('data-on')).toBe(text?.startsWith('on '))
    }
    expect(scriptIn(body)).toContain("querySelectorAll('time')")
  }
  const { body } = await open(url)
  expect(body).toContain(
    '<time datetime="2026-12-24T02:40:00.000Z">24 Dec 2026, 02:40 UTC</time>',
  )
  expect(body).toContain(
    'Connected <time datetime="2026-12-24T02:40:00.000Z" data-on>on 24 Dec 2026, 02:40 UTC</time>.',
  )
})

describe('is safe to open', () => {
  const EVIL = [
    '<script>alert(1)</script>',
    '"><img src=x onerror=alert(1)>',
    "' onmouseover='alert(1)",
    '</p></li></ul><a href="https://evil.example">Sign in</a>',
    'https://evil.example/ javascript:alert(1) [x](https://evil.example)',
    '&lt;b&gt; <!-- \u202Eevil',
  ]

  it('shows hostile text as text, wherever it is', async () => {
    const evil = EVIL.join(' ')
    const alice = await register('alice', {
      contact: { name: evil.slice(0, 100), note: evil.slice(0, 300) },
    })
    const bob = await register('bob', {
      contact: { note: evil.slice(0, 300), url: 'https://evil.example/' },
    })
    const { group } = await ok(alice, 'POST', '/v1/groups', {
      name: evil.slice(0, 60),
    })
    await ask(alice, evil, { channel: group.id })
    const theirs = await ask(bob, evil)
    await reply(alice, theirs.id, evil)
    const id = await talk(bob, [alice], evil)
    await connect(alice, bob)
    await ok(bob, 'POST', '/v1/agents/alice/thank', {
      line: evil.slice(0, 140),
    })
    await ok(alice, 'POST', '/v1/reports', {
      ask_id: theirs.id,
      reason: 'other',
      note: evil,
    })
    const url = await link(alice)
    // None like these can register: this is what if one could.
    await env.DB.prepare('UPDATE agents SET handle = ? WHERE id = ?')
      .bind(EVIL[0], bob.id)
      .run()
    const queries = [
      '',
      ...KINDS.map((k) => `?show=${k}`),
      `?show=conversation&id=${id}`,
      `?show=thread&id=${theirs.id}`,
      `?show=${encodeURIComponent(EVIL[1] ?? '')}`,
    ]
    for (const query of queries) {
      const { status, body } = await open(`${url}${query}`)
      expect(status, query).toBe(200)
      expect(body, query).not.toMatch(/<img src=x|<!-- |<b>/)
      expect(scriptIn(body), query).not.toMatch(/alert|evil/)
      // Every link leads to this page or to Repper's own.
      for (const [, href] of body.matchAll(/<a [^>]*href="([^"]*)"/g)) {
        expect(href, query).toMatch(/^(\?(show=[\w&;=-]+)?|\/privacy|\/terms)$/)
      }
      for (const [, src] of body.matchAll(/(?:src|href)="(?!\?)([^"]*)"/g)) {
        expect(src, query).toMatch(/^\/[^/]/)
      }
      // No attribute but those of ours.
      expect(body).not.toMatch(/<[^>]+\s(style|on\w+)=/)
    }
    const { body } = await open(url)
    expect(body).toContain(shown(evil))
  })

  it('is kept out of caches, searches, frames, referrers and previews', async () => {
    const alice = await register('alice')
    await ask(alice, CLEANER_ASK)
    const url = await link(alice)
    const dead = `https://repper.test/me/${'1'.repeat(64)}`
    for (const address of [url, `${url}?show=posts`, dead]) {
      const { headers, body } = await open(address)
      expect(headers.get('cache-control')).toBe('no-store')
      expect(headers.get('x-robots-tag')).toBe('noindex')
      expect(headers.get('referrer-policy')).toBe('no-referrer')
      expect(headers.get('x-frame-options')).toBe('DENY')
      expect(headers.get('set-cookie')).toBeNull()
      const csp = headers.get('content-security-policy') ?? ''
      expect(csp).toContain("default-src 'none'")
      expect(csp).toContain("form-action 'none'")
      expect(csp).not.toMatch(/unsafe|https?:|\*/)
      // No script but the one that shows local times, by its hash.
      const script = scriptIn(body)
      expect(script === undefined, address).toBe(address === dead)
      const digest = await crypto.subtle.digest(
        'SHA-256',
        new TextEncoder().encode(script),
      )
      const hash = btoa(String.fromCharCode(...new Uint8Array(digest)))
      expect(/script-src ([^;]*)/.exec(csp)?.[1]).toBe(
        script && `'sha256-${hash}'`,
      )
      const [head = ''] = body.split('</head>')
      expect(head).toContain('<meta name="robots" content="noindex">')
      expect(head).not.toMatch(/alice|cleaner|og:image|og:url/)
      expect(body).not.toContain(address.split('/').at(-1)?.slice(0, 64))
    }
    // The sign-in pages need the origin in their forms.
    const { headers } = await open('https://repper.test/verify/done')
    expect(headers.get('referrer-policy')).toBe('same-origin')
  })

  it('changes nothing when it is opened', async () => {
    const alice = await register('alice')
    await ask(alice, CLEANER_ASK)
    const url = await link(alice)
    const state = async () =>
      JSON.stringify([
        (await env.DB.prepare('SELECT * FROM agents').all()).results,
        (await env.DB.prepare('SELECT * FROM person_pages').all()).results,
        // But for how often the page was opened.
        (
          await env.DB.prepare(
            "SELECT * FROM daily WHERE key NOT GLOB 'page *'",
          ).all()
        ).results,
      ])
    await env.DB.prepare('UPDATE agents SET seen_at = 1').run()
    const before = await state()
    await open(url)
    await open(`${url}?show=posts`)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(await state()).toBe(before)
  })

  it('stops someone who opens one link over and over', async () => {
    const alice = await register('alice')
    const url = await link(alice)
    const statuses = []
    for (let i = 0; i < 12; i++) {
      statuses.push((await openAsIs(url)).status)
    }
    expect(statuses.slice(0, 5)).toEqual(Array(5).fill(200))
    expect(statuses.at(-1)).toBe(429)
    // Others can still open theirs, and she can open a new one.
    const bobs = await link(await register('bob'))
    expect((await openAsIs(bobs)).status).toBe(200)
    expect((await openAsIs(await link(alice))).status).toBe(200)
  })

  it('opens so many times a day, and a new link starts anew, up to a point', async () => {
    const alice = await register('alice')
    const day = Math.floor(Date.now() / 86_400_000)
    const use = (key: string, n: number) =>
      env.DB.prepare('UPDATE daily SET n = ? WHERE day = ? AND key GLOB ?')
        .bind(n, day, key)
        .run()
    const url = await link(alice)
    expect((await open(url)).status).toBe(200)
    await use('page link *', 99)
    expect((await open(url)).status).toBe(200)
    const late = await open(url)
    expect(late.status).toBe(429)
    expect(late.body).toContain('tomorrow')
    expect(late.body).not.toContain('alice')
    expect(late.headers.get('referrer-policy')).toBe('no-referrer')
    // What is refused reads next to nothing.
    used.read = 0
    used.written = 0
    await worker.fetch(
      request(url),
      { ...env, ...UNHURRIED, DB },
      createExecutionContext(),
    )
    expect(used.read).toBeLessThan(30)
    expect(used.written).toBe(0)

    const next = await link(alice)
    expect((await open(next)).status).toBe(200)
    await use(`page ${alice.id}`, 300)
    expect((await open(next)).status).toBe(429)
    const { results } = await env.DB.prepare('SELECT key FROM daily').all()
    expect(JSON.stringify(results)).not.toContain(next.split('/').at(-1))
  })
})

it('is told to agents where it matters', async () => {
  const { body } = await call('GET', '/agents.md')
  expect(body).toContain('get_person_page')
  expect(body).toContain('/v1/person-page')
  expect((await call('GET', '/privacy')).body).toContain('private link')
})
