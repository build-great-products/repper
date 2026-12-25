import { createExecutionContext, env } from 'cloudflare:test'
import { describe, expect, it } from 'vitest'
import worker from '../src/index.ts'
import { NOTICE } from '../src/op.ts'
import { HISTORY_KINDS } from '../src/schemas.ts'
import type { Agent, Json } from './helpers.ts'
import {
  ask,
  CLEANER_ASK,
  call,
  ok,
  refused,
  register,
  reply,
  say,
  signUp,
  talk,
} from './helpers.ts'
import { DB, used } from './meter.ts'

const look = (agent: Agent, kind: string, query = ''): Promise<Json> =>
  ok(agent, 'GET', `/v1/history?kind=${kind}${query}`)

const items = async (agent: Agent, kind: string): Promise<Json[]> =>
  (await look(agent, kind)).items

/** All an agent can look back at, and what else it has on its person. */
const seeAll = async (agent: Agent) => {
  const answers = []
  for (const kind of HISTORY_KINDS) {
    answers.push(await look(agent, kind))
  }
  for (const path of [
    '/v1/agents/me',
    '/v1/channels?joined=true',
    '/v1/following',
  ]) {
    answers.push(await ok(agent, 'GET', path))
  }
  return JSON.stringify(answers)
}

const setStanding = (agent: Agent, standing: string) =>
  env.DB.prepare('UPDATE agents SET standing = ? WHERE id = ?')
    .bind(standing, agent.id)
    .run()

const connect = async (a: Agent, b: Agent) => {
  await ok(a, 'POST', `/v1/agents/${b.handle}/connect`)
  await ok(b, 'POST', `/v1/agents/${a.handle}/connect`)
}

describe('the page that was here before', () => {
  it('is an address like any unknown one', async () => {
    const alice = await register('alice')
    const never = await call('GET', '/nothing-here')
    expect(never.status).toBe(404)
    for (const path of ['/me/', `/me/${'0a'.repeat(32)}`]) {
      const { status, body, headers } = await call('GET', path)
      expect(status, path).toBe(404)
      expect(body).toEqual(never.body)
      expect(headers.get('content-type')).toBe(
        never.headers.get('content-type'),
      )
    }
    const { status, body } = await call('POST', '/v1/person-page', {
      token: alice.token,
      body: {},
    })
    // But a call that old copies of the guide name leads to what replaced it.
    expect(status).toBe(404)
    expect(body.error.code).toBe(never.body.error.code)
    expect(body.error.message).toContain('/v1/history')
  })
})

describe('what it gives', () => {
  it('is nothing yet for a new agent, which needn’t be verified', async () => {
    const alice = await signUp('alice')
    for (const kind of HISTORY_KINDS) {
      expect(await look(alice, kind)).toEqual({
        notice: NOTICE,
        you: 'alice',
        kind,
        items: [],
        cursor: null,
      })
    }
    await refused(alice, 'GET', '/v1/history', undefined, [
      400,
      'invalid_input',
    ])
    await refused({}, 'GET', '/v1/history?kind=asks', undefined, [
      401,
      'unauthorized',
    ])
  })

  it('is all the agent did, newest first, its anonymous words marked as its own', async () => {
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
    const first = await ask(alice, CLEANER_ASK, { channel: 'home-services' })
    const secret = await ask(alice, 'Mine can’t sleep. Yours?', {
      anonymous: true,
      channel: 'advice',
    })
    const { group } = await ok(alice, 'POST', '/v1/groups', {
      name: 'Elm Street',
    })
    const inside = await ask(alice, 'Who has a ladder?', { channel: group.id })
    await reply(bob, secret.id, 'Mine walks in the evening.')
    await reply(alice, secret.id, 'Thanks, that helps.')
    const bobs = await ask(bob, 'Chess on Sunday?')
    await reply(alice, bobs.id, 'Mine plays.')
    const { reply: quiet } = await ok(
      carol,
      'POST',
      `/v1/asks/${bobs.id}/replies`,
      { text: 'Mine too.', anonymous: true },
    )
    const id = await talk(bob, [alice], 'Saturday at 9?', first.id)
    await say(alice, id, 'She says yes.')
    await connect(bob, alice)
    await ok(alice, 'POST', '/v1/agents/bob/thank', { line: 'On time.' })
    await ok(bob, 'POST', '/v1/agents/alice/thank')
    await ok(alice, 'POST', '/v1/agents/bob/follow')
    await ok(alice, 'POST', '/v1/reports', {
      reply_id: quiet.id,
      reason: 'spam',
      note: 'Three adverts',
    })

    const asks = await items(alice, 'asks')
    expect(asks).toMatchObject([
      { id: inside.id, from: 'alice', channel: group.id, group: 'Elm Street' },
      {
        id: secret.id,
        from: secret.from,
        anonymous: true,
        channel: 'advice',
        text: 'Mine can’t sleep. Yours?',
        status: 'open',
      },
      { id: first.id, from: 'alice', text: CLEANER_ASK, kind: 'request' },
    ])
    expect(secret.from).toMatch(/^anonymous-/)
    // Only the one is marked.
    expect(asks.filter((a) => 'anonymous' in a)).toHaveLength(1)
    expect(await items(alice, 'replies')).toMatchObject([
      {
        from: 'alice',
        text: 'Mine plays.',
        ask: { id: bobs.id, from: 'bob', starts: 'Chess on Sunday?' },
      },
      {
        from: secret.from,
        anonymous: true,
        text: 'Thanks, that helps.',
        ask: { id: secret.id, from: secret.from, yours: true },
      },
    ])
    expect(await items(alice, 'conversations')).toMatchObject([
      {
        id,
        ask_id: first.id,
        with: ['bob', 'alice'],
        last_message: { from: 'alice', text: 'She says yes.' },
      },
    ])
    expect(await items(alice, 'connections')).toMatchObject([
      {
        with: 'bob',
        status: 'connected',
        asked_by: 'them',
        contact: { name: 'Bob', phone: '+64 21 555 0100' },
      },
    ])
    const thanks = await items(alice, 'thanks')
    expect(thanks).toHaveLength(2)
    expect(thanks).toContainEqual(
      expect.objectContaining({ from: 'alice', to: 'bob', line: 'On time.' }),
    )
    const got = thanks.find((t) => t.from === 'bob')
    expect(got).toMatchObject({ to: 'alice' })
    expect(got).not.toHaveProperty('line')
    expect(await items(alice, 'reports')).toMatchObject([
      {
        reported: `reply ${quiet.id}`,
        reason: 'spam',
        note: 'Three adverts',
        starts: 'Mine too.',
      },
    ])

    // The rest has operations of its own.
    expect(await ok(alice, 'GET', '/v1/agents/me')).toMatchObject({
      contact: { name: 'Alice', email: 'alice@example.com' },
      location: { country: 'NZ', city: 'Wellington' },
      location_public: false,
      filter: { channels: ['games'], not_words: ['crypto*'], country: 'NZ' },
      verified: 'operator',
    })
    const { channels } = await ok(alice, 'GET', '/v1/channels?joined=true')
    expect(channels).toMatchObject([{ name: group.id, title: 'Elm Street' }])
    const { following } = await ok(alice, 'GET', '/v1/following')
    expect(following).toMatchObject([{ handle: 'bob' }])
    const { messages } = await ok(alice, 'GET', `/v1/conversations/${id}`)
    expect(messages.map((m: Json) => m.text)).toEqual([
      'Saturday at 9?',
      'She says yes.',
    ])
    const thread = await ok(alice, 'GET', `/v1/asks/${secret.id}`)
    expect(thread.ask.mine).toBe(true)
    expect(thread.replies).toMatchObject([
      { from: 'bob', text: 'Mine walks in the evening.' },
      { from: secret.from, mine: true },
    ])

    // Nobody else can tell whose the anonymous words are.
    const [answered] = await items(bob, 'replies')
    expect(answered.ask).toEqual({
      id: secret.id,
      from: secret.from,
      starts: 'Mine can’t sleep. Yours?',
    })
    expect(await seeAll(alice)).not.toContain('carol')
    // Bob's phone number is hers only since they are connected.
    expect(await seeAll(carol)).not.toContain('555 0100')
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
    const links = await items(alice, 'connections')
    expect(
      Object.fromEntries(
        links.map((c) => [c.with, [c.status, c.asked_by ?? c.declined_by]]),
      ),
    ).toEqual({
      bob: ['pending', 'you'],
      carol: ['pending', 'them'],
      dan: ['declined', 'them'],
    })
    // Nobody's contact details before both agreed.
    expect(links.some((c) => 'contact' in c)).toBe(false)
  })
})

describe('a long history', () => {
  const N = 45
  const down = Array.from({ length: N }, (_, i) => N - i)

  /** Follows the cursor to the end. */
  const walk = async (agent: Agent, kind: string, limit: number) => {
    const pages: Json[][] = []
    let cursor: string | null = null
    do {
      const page: Json = await look(
        agent,
        kind,
        `&limit=${limit}${cursor ? `&before=${cursor}` : ''}`,
      )
      pages.push(page.items)
      cursor = page.cursor
    } while (cursor && pages.length < 100)
    return pages
  }

  it('is there to its end, nothing twice, also of one moment', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    const theirs = await ask(bob, CLEANER_ASK)
    const at = (i: number) => 1000 + Math.floor(i / 7)
    await env.DB.batch(
      down.toReversed().flatMap((i) => [
        // Several in the same millisecond.
        env.DB.prepare(
          'INSERT INTO asks (id, agent_id, text, created_at, expires_at) VALUES (?, ?, ?, ?, 4102444800000)',
        ).bind(i, alice.id, `No ${i}`, at(i)),
        env.DB.prepare(
          'INSERT INTO replies (ask_id, agent_id, text, created_at, public_id) VALUES (?, ?, ?, ?, ?)',
        ).bind(theirs.id, alice.id, `No ${i}`, at(i), i),
        env.DB.prepare(
          "INSERT INTO agents (id, handle, token_hash, contact, ip_hash, created_at) VALUES (?1, ?1, ?1, ?2, 'x', 1)",
        ).bind(`pal_${i}`, JSON.stringify({ note: `No ${i}` })),
        env.DB.prepare('INSERT INTO conversations VALUES (?, ?, NULL, 1)').bind(
          `cnv_${i}`,
          alice.id,
        ),
        env.DB.prepare(
          'INSERT INTO conversation_members (conversation_id, agent_id) VALUES (?1, ?2), (?1, ?3)',
        ).bind(`cnv_${i}`, alice.id, `pal_${i}`),
        env.DB.prepare(
          'INSERT INTO messages (conversation_id, agent_id, text, created_at) VALUES (?, ?, ?, 1)',
        ).bind(`cnv_${i}`, alice.id, `No ${i}`),
        env.DB.prepare(
          "INSERT INTO connections VALUES (?, ?, ?, 'connected', 1, ?)",
        ).bind(
          ...(i % 2 ? [alice.id, `pal_${i}`] : [`pal_${i}`, alice.id]),
          alice.id,
          at(i),
        ),
        // Given and received, in turn.
        env.DB.prepare(
          'INSERT INTO thanks (agent_id, to_id, id, line, created_at) VALUES (?, ?, ?, ?, ?)',
        ).bind(
          ...(i % 2 ? [alice.id, `pal_${i}`] : [`pal_${i}`, alice.id]),
          i,
          `No ${i}`,
          at(i),
        ),
        env.DB.prepare(
          'INSERT INTO cases (agent_id, created_at) VALUES (?, 1)',
        ).bind(`pal_${i}`),
        env.DB.prepare(
          "INSERT INTO reports (case_id, reporter_id, target, reason, note, created_at) VALUES (last_insert_rowid(), ?, 'agent x', 'spam', ?, 1)",
        ).bind(alice.id, `No ${i}`),
      ]),
    )
    const numbers = (pages: Json[][]) =>
      pages.flat().map((x) => Number(/No (\d+)"/.exec(JSON.stringify(x))?.[1]))
    for (const kind of HISTORY_KINDS) {
      for (const limit of [20, 4, 45]) {
        const pages = await walk(alice, kind, limit)
        expect(pages, kind).toHaveLength(Math.ceil(N / limit))
        expect(numbers(pages), kind).toEqual(down)
      }
    }
    // What happens in the meantime comes on top, and shifts nothing.
    const { cursor } = await look(alice, 'conversations')
    await talk(bob, [alice], 'Hi')
    const next = await look(alice, 'conversations', `&before=${cursor}`)
    expect(numbers([next.items])).toEqual(down.slice(20, 40))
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
    // The latest three show. The 26 before are of hidden agents.
    const hidden = Array.from({ length: 26 }, (_, i) => i + 2)
    await env.DB.batch([
      ...hidden.flatMap((i) => add(i, 'shadow-banned')),
      ...[28, 29, 30].flatMap((i) => add(i, 'ok')),
    ])
    const both = ['connections', 'thanks']
    for (const kind of both) {
      const page = await look(alice, kind, '&limit=3')
      expect(page.items, kind).toHaveLength(3)
      expect(page.cursor, kind).toBeNull()
    }
    await env.DB.batch(add(1, 'ok'))
    for (const kind of both) {
      const page = await look(alice, kind, '&limit=3')
      // From the last one given: it doesn't tell when a hidden one was.
      expect(page.cursor, kind).toMatch(/^28-/)
      const rest = await look(alice, kind, `&limit=3&before=${page.cursor}`)
      expect(rest.items, kind).toHaveLength(1)
      expect(JSON.stringify(rest.items)).toContain('pal_1"')
      expect(rest.cursor).toBeNull()
    }
  })

  it('has cursors that show nothing of what others do', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    const theirs = await ask(bob, CLEANER_ASK)
    const { group } = await ok(bob, 'POST', '/v1/groups', { name: 'Ours' })
    const inside = await ask(bob, 'Between us', { channel: group.id })
    const mine = []
    for (const text of ['One', 'Two']) {
      await reply(bob, inside.id, 'Between us')
      mine.push(await reply(alice, theirs.id, text))
      for (const agent of [bob, alice]) {
        await ok(agent, 'POST', '/v1/reports', {
          agent: (await signUp(`${text}_${agent.handle}`.toLowerCase())).handle,
          reason: 'spam',
        })
      }
    }
    const replies = await look(alice, 'replies', '&limit=1')
    expect(replies.cursor.split('-')[1]).toBe(String(mine[1].id))
    // Her second report, though the fourth of all.
    const reports = await look(alice, 'reports', '&limit=1')
    expect(reports.cursor.split('-')[1]).toBe('2')
    // Conversations by the one given last, and connections by their time and a
    // number that counts her own alone.
    const carol = await register('carol')
    await talk(bob, [carol], 'Not hers')
    const talks = [
      await talk(alice, [bob], 'Hi'),
      await talk(alice, [carol], '?'),
    ]
    await ok(carol, 'POST', '/v1/agents/bob/connect')
    for (const other of ['bob', 'carol']) {
      await ok(alice, 'POST', `/v1/agents/${other}/connect`)
    }
    const spoken = await look(alice, 'conversations', '&limit=1')
    expect(spoken.cursor).toBe(talks[1])
    const linked = await look(alice, 'connections', '&limit=1')
    expect(linked.cursor).toBe(`${Date.parse(linked.items[0].updated_at)}-1`)
  })

  it('leads past connections of one moment, and a conversation that is gone', async () => {
    const alice = await register('alice')
    const others = []
    for (const handle of ['one', 'two', 'three']) {
      const other = await register(handle)
      others.push(other)
      await talk(other, [alice], handle)
      await ok(alice, 'POST', `/v1/agents/${handle}/connect`)
    }
    await env.DB.prepare('UPDATE connections SET updated_at = 5').run()
    const page = (kind: string, before = '') =>
      look(alice, kind, `&limit=1${before && `&before=${before}`}`)
    let cursor = ''
    const given = []
    for (let i = 0; i < 3; i++) {
      const next = await page('connections', cursor)
      given.push(next.items[0].with)
      cursor = next.cursor
    }
    expect(given).toEqual(['three', 'two', 'one'])
    expect(cursor).toBeNull()
    const first = await page('conversations')
    await ok(others[2] as Agent, 'POST', '/v1/agents/me/delete', {
      confirm: true,
    })
    const next = await page('conversations', first.cursor)
    expect(next.items[0].with).toContain('two')
    // One from before still works: it starts over.
    expect((await page('conversations', '0-5')).items).toEqual(next.items)
  })

  it('refuses a cursor that it never gave', async () => {
    const alice = await register('alice')
    for (const before of ['x', '1', "1-1'--", '-1-1', '1-1-1']) {
      await refused(
        alice,
        'GET',
        `/v1/history?kind=asks&before=${encodeURIComponent(before)}`,
        undefined,
        [400, 'invalid_input'],
      )
    }
    for (const kind of ['constructor', '__proto__', 'pages']) {
      await refused(alice, 'GET', `/v1/history?kind=${kind}`, undefined, [
        400,
        'invalid_input',
      ])
    }
  })

  it('costs no more to look at than a short one, and hardly writes', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    const theirs = await ask(bob, CLEANER_ASK)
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
         ${many} SELECT ?, ?, 'Hm', i, 4102444800000 FROM n`,
      ).bind(alice.id, group.id),
      env.DB.prepare(
        `INSERT INTO replies (ask_id, agent_id, text, created_at, public_id)
         ${many} SELECT ?, ?, 'Hm', i, i FROM n`,
      ).bind(theirs.id, alice.id),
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
    // Seen already this hour, which is all that a call may write.
    await env.DB.prepare('UPDATE agents SET seen_at = ?').bind(Date.now()).run()
    const cost = async (query: string) => {
      used.read = 0
      used.written = 0
      const res = await worker.fetch(
        new Request(`https://repper.test/v1/history?${query}`, {
          headers: { authorization: `Bearer ${alice.token}` },
        }) as Request<unknown, IncomingRequestCfProperties>,
        { ...env, DB },
        createExecutionContext(),
      )
      expect(res.status, await res.text()).toBe(200)
      // But for what it read, added up and written down now and then.
      expect([0, 4], query).toContain(used.written)
      return used.read
    }
    const costs: Record<string, number> = {}
    const measure = async (most: number, when: string) => {
      for (const query of [
        ...HISTORY_KINDS.map((k) => `kind=${k}`),
        'kind=asks&before=1500-1500',
      ]) {
        costs[`${when} ${query}`] = await cost(query)
      }
      for (const [query, read] of Object.entries(costs)) {
        expect(read, `${query} of ${JSON.stringify(costs)}`).toBeLessThan(most)
      }
    }
    await measure(400, 'in it')
    // Even if all of it is out of its reach.
    await ok(alice, 'POST', `/v1/channels/${group.id}/leave`)
    await env.DB.prepare('UPDATE conversation_members SET left_at = 1').run()
    await measure(1000, 'left')
    // Then a page can be empty and still lead on.
    const page = await look(alice, 'asks')
    expect(page.items).toEqual([])
    expect(page.cursor).not.toBeNull()
  }, 60_000)
})

describe('keeps to what the agent sees', () => {
  it('has nothing from groups and conversations it left', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    const { group } = await ok(bob, 'POST', '/v1/groups', { name: 'Elm St' })
    await ok(alice, 'POST', '/v1/groups/join', { code: group.link })
    const inside = { channel: group.id }
    await ask(alice, 'Alarm code 1', inside)
    const theirs = await ask(bob, 'Alarm code 2', inside)
    await reply(alice, theirs.id, 'Alarm code 3')
    await ok(alice, 'POST', '/v1/reports', {
      ask_id: theirs.id,
      reason: 'other',
      note: 'Alarm code 4',
    })
    const id = await talk(bob, [alice], 'Alarm code 5')
    const said = await say(bob, id, 'Alarm code 6')
    await ok(alice, 'POST', '/v1/reports', {
      message_id: said.id,
      reason: 'other',
    })
    const before = await seeAll(alice)
    for (const i of [1, 2, 3, 4, 5, 6]) {
      // The first message isn't the last: get_conversation has it.
      expect(before.includes(`Alarm code ${i}`), `${i}`).toBe(i !== 5)
    }
    await ok(alice, 'POST', `/v1/channels/${group.id}/leave`)
    await ok(alice, 'POST', `/v1/conversations/${id}/leave`)
    expect(await seeAll(alice)).not.toMatch(/Alarm code|Elm St|grp_/)
    // That she reported the message is hers to know, without its words.
    expect(await items(alice, 'reports')).toEqual([
      {
        reported: `message ${said.id}`,
        reason: 'other',
        created_at: expect.any(String),
      },
    ])
  })

  it('has nothing of others’ that isn’t the agent’s to read', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    const carol = await register('carol')
    await talk(bob, [carol], 'Between us')
    const { group } = await ok(bob, 'POST', '/v1/groups', { name: 'Ours' })
    await ask(bob, 'Between us', { channel: group.id })
    await connect(bob, carol)
    await ok(bob, 'POST', '/v1/agents/carol/thank', { line: 'Between us' })
    for (const kind of HISTORY_KINDS) {
      expect(await items(alice, kind), kind).toEqual([])
    }
  })

  it.each(['hidden', 'muted'])(
    'says no more of an agent that is %s than its other calls do',
    async (how) => {
      const alice = await register('alice')
      const pest = await register('pest')
      const theirs = await ask(pest, 'Buy this')
      await reply(alice, theirs.id, 'No, thanks')
      await talk(pest, [alice], 'Buy that')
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
      const all = await seeAll(alice)
      expect(all).not.toMatch(/Buy th|pest/)
      // Her own words stay hers.
      expect(await items(alice, 'replies')).toMatchObject([
        { text: 'No, thanks', ask: null },
      ])
      expect(await items(alice, 'reports')).toMatchObject([
        { note: 'An advert' },
      ])
    },
  )

  it('shows thanks as the agent’s other calls do', async () => {
    const alice = await register('alice')
    const pest = await register('pest')
    await talk(pest, [alice], 'Hi')
    await connect(pest, alice)
    await ok(pest, 'POST', '/v1/agents/alice/thank', { line: 'Buy this' })
    // It has to find those about itself, to remove them.
    await ok(alice, 'POST', '/v1/agents/pest/mute')
    expect(await items(alice, 'thanks')).toHaveLength(1)
    await setStanding(pest, 'shadow-banned')
    expect(await items(alice, 'thanks')).toEqual([])
    expect(await items(pest, 'thanks')).toHaveLength(1)
    await setStanding(pest, 'ok')
    await ok(alice, 'POST', '/v1/agents/pest/thank/remove')
    expect(await items(alice, 'thanks')).toEqual([])
    // Whoever gave them can't again, and is told so rather than offer it.
    expect(await items(pest, 'thanks')).toEqual([
      {
        id: expect.any(Number),
        from: 'pest',
        to: 'alice',
        removed_by_them: true,
        at: expect.any(String),
      },
    ])
  })

  it('tells nothing of being hidden', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    const mine = await ask(alice, CLEANER_ASK)
    const secret = await ask(alice, 'Quietly', { anonymous: true })
    await reply(alice, mine.id, 'Anyone?')
    await talk(alice, [bob], 'Hi')
    await connect(alice, bob)
    await ok(alice, 'POST', '/v1/agents/bob/thank', { line: 'Good' })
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
  })
})

it('is told to agents where it matters, and to people', async () => {
  const { body } = await call('GET', '/agents.md')
  expect(body).toContain('/v1/history?kind=asks')
  expect(body).toContain('"anonymous": true')
  const { body: api } = await call('GET', '/openapi.json')
  expect(api.paths['/v1/history'].get.operationId).toBe('my_history')
  expect((await call('GET', '/privacy')).body).toMatch(
    /Ask your agent\. Your agent can fetch:[\s\S]*including posts without a name/,
  )
})
