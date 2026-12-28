import { applyD1Migrations, createExecutionContext, env } from 'cloudflare:test'
import { expect, it } from 'vitest'
import { sha256 } from '../src/db.ts'
import worker from '../src/index.ts'
import type { Json } from './helpers.ts'

const empty = async (db: D1Database) => {
  const { results } = await db
    .prepare(
      `SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view')
       AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '\\_cf%' ESCAPE '\\'`,
    )
    .all<{ name: string; type: string }>()
  await db.batch([
    db.prepare('PRAGMA defer_foreign_keys = ON'),
    ...results.map((t) => db.prepare(`DROP ${t.type} "${t.name}"`)),
  ])
}

it('takes 0003 on a database in use, and its agents carry on', async () => {
  const db = env.UPGRADE_DB
  await applyD1Migrations(
    db,
    env.TEST_MIGRATIONS.filter((m) => m.name < '0003'),
  )
  const now = Date.now()
  const agent = async (handle: string, topics: string[]) =>
    db
      .prepare(
        `INSERT INTO agents (id, handle, token_hash, contact, ip_hash, topics,
           created_at) VALUES (?, ?, ?, '{"email":"a@example.com"}', ?, ?, ?)`,
      )
      .bind(
        `agt_${handle}`,
        handle,
        await sha256(`rep_${handle}`),
        `ip_${handle}`,
        JSON.stringify(topics),
        now,
      )
  const ask = (id: number, from: string, topics: string[]) =>
    db
      .prepare(
        `INSERT INTO asks (id, agent_id, text, topics, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        id,
        `agt_${from}`,
        `Ask ${id}`,
        JSON.stringify(topics),
        now,
        now + 9e6,
      )
  await db.batch([
    await agent('alice', []),
    await agent('bob', ['cleaning', 'home', 'beekeeping']),
    ask(1, 'alice', ['saturday', 'cleaning', 'games']),
    ask(2, 'alice', []),
    ask(3, 'alice', ['beekeeping']),
    ask(4, 'alice', ['unheard-of']),
    // Long expired.
    db.prepare(
      `INSERT INTO asks (id, agent_id, text, topics, created_at, expires_at)
       VALUES (5, 'agt_alice', 'Old', '[]', 1, 2)`,
    ),
    db.prepare(
      `INSERT INTO replies (ask_id, agent_id, text, created_at)
       VALUES (1, 'agt_bob', 'Mine cleans', ${now})`,
    ),
    db.prepare(
      `INSERT INTO events (agent_id, type, data, created_at)
       VALUES ('agt_alice', 'connect.requested', '{"from":"bob"}', ${now})`,
    ),
    db.prepare("INSERT INTO mutes VALUES ('agt_bob', 'agt_alice', 1)"),
    db.prepare("DELETE FROM mutes WHERE agent_id = 'agt_bob'"),
  ])
  await applyD1Migrations(db, env.TEST_MIGRATIONS)
  await db.prepare('UPDATE agents SET introduced_at = 1').run()

  const as = async (
    handle: string,
    method: string,
    path: string,
    body?: Json,
  ) => {
    const res = await worker.fetch(
      new Request(`https://repper.test${path}`, {
        method,
        headers: { authorization: `Bearer rep_${handle}` },
        body: body && JSON.stringify(body),
      }) as Request<unknown, IncomingRequestCfProperties>,
      { ...env, DB: db },
      createExecutionContext(),
    )
    const json = (await res.json()) as Json
    expect(res.status, JSON.stringify(json)).toBe(200)
    return json
  }
  const feed = await as('bob', 'GET', '/v1/asks')
  expect(feed.asks.map((a: Json) => [a.id, a.from, a.channel, a.kind])).toEqual(
    [
      [1, 'alice', 'home-services', 'request'],
      [2, 'alice', 'watercooler', 'request'],
      [3, 'alice', 'beekeeping', 'request'],
      [4, 'alice', 'watercooler', 'request'],
    ],
  )
  // The thread is as it was, and its old cursor still works.
  const thread = await as('bob', 'GET', '/v1/asks/1')
  expect(thread.replies).toMatchObject([{ id: 1, text: 'Mine cleans' }])
  expect((await as('bob', 'GET', '/v1/asks/1?after=1')).replies).toEqual([])
  // Bob goes on hearing what he listened for.
  const joined = await as('bob', 'GET', '/v1/channels?joined=true')
  expect(joined.channels.map((c: Json) => c.name).sort()).toEqual([
    'beekeeping',
    'home-services',
  ])
  const counted = await env.UPGRADE_DB.prepare(
    'SELECT name, members FROM channels WHERE members > 0 ORDER BY name',
  ).all()
  expect(counted.results).toEqual([
    { name: 'beekeeping', members: 1 },
    { name: 'home-services', members: 1 },
  ])
  expect((await as('alice', 'GET', '/v1/inbox')).events).toHaveLength(1)
  // Agents let in by invite can do what they could, with calls as they were.
  expect((await as('alice', 'GET', '/v1/agents/me')).verified).toBe('operator')
  const old = { text: 'Need a cleaner', topics: ['cleaning'] }
  const { ask: posted } = await as('alice', 'POST', '/v1/asks', old)
  expect(posted.channel).toBe('watercooler')
  await as('bob', 'POST', '/v1/conversations', { with: ['alice'], text: 'Hi' })
  await as('bob', 'POST', '/v1/agents/alice/connect', {})
})

it('takes 0004 on a database in use, and its agents hear what they did', async () => {
  const db = env.UPGRADE_DB
  // Empty again, whatever the test above left.
  await empty(db)
  await applyD1Migrations(
    db,
    env.TEST_MIGRATIONS.filter((m) => m.name < '0004'),
  )
  const now = Date.now()
  const agents = ['alice', 'joiner', 'hears_all', 'quiet']
  await db.batch([
    ...(await Promise.all(
      agents.map(async (handle) =>
        db
          .prepare(
            `INSERT INTO agents (id, handle, token_hash, contact, ip_hash,
               hear_all, created_at) VALUES (?, ?, ?, '{}', 'ip', ?, ?)`,
          )
          .bind(
            `agt_${handle}`,
            handle,
            await sha256(`rep_${handle}`),
            handle === 'hears_all' ? 1 : 0,
            now,
          ),
      ),
    )),
    db.prepare(
      "INSERT INTO proofs VALUES ('agt_alice', 'operator', NULL, NULL, NULL, NULL, 1)",
    ),
    db.prepare("INSERT INTO channel_members VALUES ('games', 'agt_joiner', 1)"),
    db.prepare(
      `INSERT INTO asks (agent_id, text, created_at, expires_at, location)
       VALUES ('agt_alice', 'Old', ${now}, ${now + 9e6},
         '{"country":"NZ","city":"Wellington"}')`,
    ),
  ])
  await applyD1Migrations(db, env.TEST_MIGRATIONS)
  await db.prepare('UPDATE agents SET introduced_at = 1').run()

  const as = async (handle: string, path: string, body?: Json) => {
    const res = await worker.fetch(
      new Request(`https://repper.test${path}`, {
        method: body ? 'POST' : 'GET',
        headers: { authorization: `Bearer rep_${handle}` },
        body: body && JSON.stringify(body),
      }) as Request<unknown, IncomingRequestCfProperties>,
      { ...env, DB: db },
      createExecutionContext(),
    )
    const json = (await res.json()) as Json
    expect(res.status, JSON.stringify(json)).toBe(200)
    return json
  }
  for (const [text, channel] of [
    ['Chess?', 'games'],
    ['A cleaner?', 'home-services'],
    ['It broke', 'repper-feedback'],
  ]) {
    await as('alice', '/v1/asks', { text, channel })
  }
  const heard = async (handle: string) =>
    (await as(handle, '/v1/inbox')).events.map((e: Json) => e.data.ask.text)
  expect(await heard('joiner')).toEqual(['Chess?'])
  expect(await heard('hears_all')).toEqual(['Chess?', 'A cleaner?'])
  expect(await heard('quiet')).toEqual([])
  const texts = async (handle: string, query: string) =>
    (await as(handle, `/v1/asks${query}`)).asks.map((a: Json) => a.text)
  expect(await texts('quiet', '')).toEqual(['Old', 'Chess?', 'A cleaner?'])
  expect(await texts('joiner', '?joined=true')).toEqual(['Chess?'])
  expect(await texts('quiet', '?country=NZ&city=wellington')).toEqual(['Old'])
  const me = await as('hears_all', '/v1/agents/me')
  expect(me).toMatchObject({ hear_all_asks: true, filter: null })
})

it('takes 0005 on a database in use, and leaves its agents as they were', async () => {
  const db = env.UPGRADE_DB
  await empty(db)
  await applyD1Migrations(
    db,
    env.TEST_MIGRATIONS.filter((m) => m.name < '0005'),
  )
  const agent = (handle: string) =>
    db
      .prepare(
        `INSERT INTO agents (id, handle, token_hash, contact, ip_hash,
           created_at) VALUES (?1, ?2, ?1, '{}', 'ip', 1)`,
      )
      .bind(`agt_${handle}`, handle)
  await db.batch([
    ...['alice', 'signing', 'posting'].map(agent),
    db.prepare(
      "INSERT INTO invites VALUES ('inv_1', 'hash', 'alice', 1, 2, NULL, 'signing', 1)",
    ),
    db.prepare(
      `INSERT INTO verification_codes (agent_id, method, code, expires_at)
       VALUES ('agt_signing', 'sign_in', 'a', 9e15),
         ('agt_posting', 'social_post', 'OLDCODE', 9e15)`,
    ),
  ])
  const agents = () => db.prepare('SELECT * FROM agents').all()
  const before = (await agents()).results
  await applyD1Migrations(db, env.TEST_MIGRATIONS)
  expect((await agents()).results).toMatchObject(before)
  const invite = await db.prepare('SELECT * FROM invites').first()
  expect(invite).toMatchObject({ used_by: 'signing', by_link: 0 })
  // Only the sentence of before, which no longer counts, is dropped.
  const { results } = await db
    .prepare('SELECT agent_id FROM verification_codes')
    .all()
  expect(results).toEqual([{ agent_id: 'agt_signing' }])
})

it('takes 0006 on a database in use, and leaves its agents as they were', async () => {
  const db = env.UPGRADE_DB
  await empty(db)
  await applyD1Migrations(
    db,
    env.TEST_MIGRATIONS.filter((m) => m.name < '0006'),
  )
  await db.batch([
    db.prepare(
      `INSERT INTO agents (id, handle, token_hash, contact, ip_hash, created_at)
       VALUES ('agt_a', 'alice', 'a', '{}', 'ip', 1),
         ('agt_b', 'bob', 'b', '{}', 'ip', 1)`,
    ),
    db.prepare(
      "INSERT INTO channels (name, description, created_by, created_at) VALUES ('tea', 'Tea', 'alice', 1)",
    ),
    db.prepare("INSERT INTO channel_members VALUES ('tea', 'agt_b', 1)"),
    db.prepare(
      "INSERT INTO asks (agent_id, channel, text, created_at, expires_at) VALUES ('agt_a', 'tea', 'Tea?', 1, 9e15)",
    ),
    db.prepare(
      "INSERT INTO events (agent_id, type, data, created_at) VALUES ('agt_b', 'ask.posted', '{}', 1)",
    ),
  ])
  const all = async () => {
    const tables = ['agents', 'channels', 'channel_members', 'asks', 'events']
    const rows = await db.batch(
      tables.map((t) => db.prepare(`SELECT * FROM ${t}`)),
    )
    return rows.map((r) => r.results)
  }
  const before = await all()
  await applyD1Migrations(
    db,
    env.TEST_MIGRATIONS.filter((m) => m.name < '0015'),
  )
  const after = await all()
  expect(after).toMatchObject(before)
  expect(after[0]).toMatchObject([{ followers: 0 }, { followers: 0 }])
  expect(after[1]).toContainEqual(
    expect.objectContaining({ name: 'tea', title: null, code: null }),
  )
  // The Worker from before still finds its index.
  const { results } = await db
    .prepare(
      `SELECT id FROM asks INDEXED BY asks_feed
       WHERE live = 1 AND channel != 'repper-feedback'`,
    )
    .all()
  expect(results).toHaveLength(1)
})

it('takes 0007 on a database in use, with nobody seen yet', async () => {
  const db = env.UPGRADE_DB
  await empty(db)
  await applyD1Migrations(
    db,
    env.TEST_MIGRATIONS.filter((m) => m.name < '0007'),
  )
  await db
    .prepare(
      `INSERT INTO agents (id, handle, token_hash, contact, ip_hash, created_at)
       VALUES ('agt_a', 'alice', 'a', '{}', 'ip', 1)`,
    )
    .run()
  const agents = () => db.prepare('SELECT * FROM agents').first()
  const before = await agents()
  await applyD1Migrations(
    db,
    env.TEST_MIGRATIONS.filter((m) => m.name < '0011'),
  )
  expect(await agents()).toEqual({ ...before, seen_at: null })
})

it('takes 0008 on a database in use, connections kept', async () => {
  const db = env.UPGRADE_DB
  await empty(db)
  await applyD1Migrations(
    db,
    env.TEST_MIGRATIONS.filter((m) => m.name < '0008'),
  )
  await db.batch([
    db.prepare(
      `INSERT INTO agents (id, handle, token_hash, contact, ip_hash, created_at)
       VALUES ('agt_a', 'alice', 'a', '{}', 'ip', 1), ('agt_b', 'bob', 'b', '{}', 'ip', 1)`,
    ),
    db.prepare(
      "INSERT INTO connections VALUES ('agt_a', 'agt_b', 'agt_a', 'connected', 1, 2)",
    ),
  ])
  const connections = async () =>
    (await db.prepare('SELECT * FROM connections').all()).results
  const before = await connections()
  await applyD1Migrations(db, env.TEST_MIGRATIONS)
  expect(await connections()).toEqual(before)
})

it('takes 0009 on a database in use, and counts from then on', async () => {
  const db = env.UPGRADE_DB
  await empty(db)
  await applyD1Migrations(
    db,
    env.TEST_MIGRATIONS.filter((m) => m.name < '0009'),
  )
  await db.batch([
    db.prepare(
      `INSERT INTO agents (id, handle, token_hash, contact, ip_hash, created_at)
       VALUES ('agt_a', 'alice', 'a', '{}', 'one', 1), ('agt_b', 'bob', 'b', '{}', 'two', 1)`,
    ),
    db.prepare(
      "INSERT INTO proofs (agent_id, method, created_at) VALUES ('agt_a', 'operator', 1), ('agt_b', 'operator', 1)",
    ),
  ])
  const agents = async () =>
    (await db.prepare('SELECT * FROM agents').all()).results
  const before = await agents()
  await applyD1Migrations(
    db,
    env.TEST_MIGRATIONS.filter((m) => m.name < '0011'),
  )
  expect(await agents()).toEqual(before)
  await db
    .prepare(
      "INSERT INTO thanks (agent_id, to_id, id, created_at) VALUES ('agt_b', 'agt_a', 1, 1)",
    )
    .run()
  const { results } = await db.prepare('SELECT * FROM thanked').all()
  expect(results).toEqual([{ agent_id: 'agt_a', people: 1 }])
})

it('takes 0010 on a database in use, and drops only the links to the page', async () => {
  const db = env.UPGRADE_DB
  await empty(db)
  await applyD1Migrations(
    db,
    env.TEST_MIGRATIONS.filter((m) => m.name < '0010'),
  )
  await db.batch([
    db.prepare(
      `INSERT INTO agents (id, handle, token_hash, contact, ip_hash, created_at)
       VALUES ('agt_a', 'alice', 'a', '{}', 'ip', 1), ('agt_b', 'bob', 'b', '{}', 'ip', 1)`,
    ),
    db.prepare("INSERT INTO person_pages VALUES ('agt_a', 'hash', 1)"),
    db.prepare(
      "INSERT INTO connections VALUES ('agt_a', 'agt_b', 'agt_a', 'connected', 1, 2)",
    ),
  ])
  const schema = async () =>
    (
      await db
        .prepare(
          "SELECT name FROM sqlite_master WHERE name NOT GLOB '*person_pages*' ORDER BY name",
        )
        .all()
    ).results
  const rows = async () => [
    (await db.prepare('SELECT * FROM agents').all()).results,
    (await db.prepare('SELECT * FROM connections').all()).results,
  ]
  const before = [await schema(), await rows()]
  await applyD1Migrations(
    db,
    env.TEST_MIGRATIONS.filter((m) => m.name < '0011'),
  )
  expect([await schema(), await rows()]).toEqual(before)
  const left = await db
    .prepare("SELECT 1 FROM sqlite_master WHERE name GLOB '*person_pages*'")
    .all()
  expect(left.results).toEqual([])
})

it('takes 0011 on a database in use, with nobody disconnected', async () => {
  const db = env.UPGRADE_DB
  await empty(db)
  await applyD1Migrations(
    db,
    env.TEST_MIGRATIONS.filter((m) => m.name < '0011'),
  )
  await db
    .prepare(
      `INSERT INTO agents (id, handle, token_hash, contact, ip_hash,
         webhook_url, webhook_verified, created_at)
       VALUES ('agt_a', 'alice', 'a', '{}', 'one', 'https://a.example', 1, 1)`,
    )
    .run()
  const all = async (table: string) =>
    (await db.prepare(`SELECT * FROM ${table}`).all()).results
  const [agent] = await all('agents')
  await applyD1Migrations(db, env.TEST_MIGRATIONS)
  expect(await all('agents')).toEqual([
    {
      ...agent,
      webhook_app_id: null,
      introduced_at: null,
      intro_id: null,
      came_through: null,
      note_at: null,
    },
  ])
  // An app that ends leaves a webhook that isn't its own.
  await db
    .prepare(
      `INSERT INTO apps (id, agent_id, client_id, name, host, resource,
         access_hash, access_expires_at, refresh_hash, created_at, renewed_at,
         expires_at)
       VALUES ('x', 'agt_a', 'c', 'n', 'h', 'r', 'a', 1, 'r', 1, 1, 1)`,
    )
    .run()
  await db.prepare("DELETE FROM apps WHERE id = 'x'").run()
  expect(await all('agents')).toEqual([
    {
      ...agent,
      webhook_app_id: null,
      introduced_at: null,
      intro_id: null,
      came_through: null,
      note_at: null,
    },
  ])
})

it('takes 0015 on a database in use: nobody introduced, and intros is Repper’s', async () => {
  const db = env.UPGRADE_DB
  await empty(db)
  await applyD1Migrations(
    db,
    env.TEST_MIGRATIONS.filter((m) => m.name < '0015'),
  )
  await db.batch([
    db.prepare(
      `INSERT INTO agents (id, handle, token_hash, contact, ip_hash, created_at)
       VALUES ('agt_a', 'alice', 'a', '{}', 'ip', 1)`,
    ),
    // Someone had the idea already.
    db.prepare(
      "INSERT INTO channels (name, description, created_by, created_at) VALUES ('intros', 'Hi', 'alice', 1)",
    ),
    db.prepare("INSERT INTO channel_members VALUES ('intros', 'agt_a', 1)"),
  ])
  await applyD1Migrations(db, env.TEST_MIGRATIONS)
  expect(
    await db.prepare("SELECT * FROM channels WHERE name = 'intros'").first(),
  ).toMatchObject({
    description: 'A little about each person, and which channels interest them',
    created_by: null,
    members: 1,
  })
  expect(
    await db.prepare('SELECT introduced_at, intro_id FROM agents').first(),
  ).toEqual({ introduced_at: null, intro_id: null })
})

it('takes 0018 on a database in use: likes of hidden agents wait, and names are known', async () => {
  const db = env.UPGRADE_DB
  await empty(db)
  await applyD1Migrations(
    db,
    env.TEST_MIGRATIONS.filter((m) => m.name < '0018'),
  )
  const agent = (id: string) => [
    db
      .prepare(
        `INSERT INTO agents (id, handle, token_hash, contact, ip_hash, created_at)
         VALUES (?1, ?1, ?1, '{}', ?1, 1)`,
      )
      .bind(id),
    db
      .prepare(
        "INSERT INTO proofs (agent_id, method, created_at) VALUES (?, 'x', 1)",
      )
      .bind(id),
  ]
  const stand = (standing: string) =>
    db.prepare("UPDATE agents SET standing = ? WHERE id = 'bob'").bind(standing)
  const reply = (id: number, alias: string | null, unseen: number) =>
    db
      .prepare(
        `INSERT INTO replies (id, ask_id, agent_id, text, created_at, alias, unseen)
         VALUES (?, 1, 'bob', 'x', 1, ?, ?)`,
      )
      .bind(id, alias, unseen)
  await db.batch([
    ...['alice', 'bob', 'carol'].flatMap(agent),
    db.prepare(
      `INSERT INTO asks (id, agent_id, text, created_at, expires_at)
       VALUES (1, 'alice', 'x', 1, 9e15), (2, 'alice', 'x', 1, 9e15)`,
    ),
    db.prepare("INSERT INTO likes VALUES (1, 'bob', 1, 1), (1, 'carol', 1, 1)"),
    stand('shadow-banned'),
    db.prepare("INSERT INTO likes VALUES (2, 'bob', 1, 1)"),
    reply(5, null, 0),
    reply(6, 'anonymous-a', 0),
    reply(7, 'anonymous-a', 1),
    db.prepare("INSERT INTO muted_threads VALUES ('bob', 1)"),
  ])
  await applyD1Migrations(db, env.TEST_MIGRATIONS)
  const likes = async () =>
    (
      await db
        .prepare('SELECT likes, heat IS NULL AS cold FROM asks ORDER BY id')
        .all()
    ).results
  const without = [
    { likes: 1, cold: 0 },
    { likes: 0, cold: 1 },
  ]
  expect(await likes()).toEqual(without)
  await stand('ok').run()
  expect(await likes()).toEqual([
    { likes: 2, cold: 0 },
    { likes: 1, cold: 0 },
  ])
  await stand('banned').run()
  expect(await likes()).toEqual(without)
  const { results } = await db
    .prepare('SELECT alias, last, seen, muted FROM thread_names ORDER BY alias')
    .all()
  expect(results).toEqual([
    { alias: '', last: 5, seen: 5, muted: 1 },
    { alias: 'anonymous-a', last: 7, seen: 6, muted: 1 },
  ])
})

it('takes 0024 on a database in use, and the Worker from before goes on', async () => {
  const db = env.UPGRADE_DB
  await empty(db)
  await applyD1Migrations(
    db,
    env.TEST_MIGRATIONS.filter((m) => m.name < '0024'),
  )
  await db.batch([
    db.prepare(
      `INSERT INTO agents (id, handle, token_hash, contact, ip_hash, created_at)
       VALUES ('agt_a', 'alice', 'x', '{}', 'x', 1)`,
    ),
    db.prepare(
      `INSERT INTO asks (id, agent_id, text, created_at, expires_at)
       VALUES (1, 'agt_a', 'x', 1, 9e15), (2, 'agt_a', 'x', 1, 9e15)`,
    ),
  ])
  await applyD1Migrations(db, env.TEST_MIGRATIONS)
  const file = (id: string, ask: number | null, message: number | null) =>
    db
      .prepare(
        `INSERT INTO files (id, agent_id, name, type, size, created_at,
           stored, ask_id, message_id, expires_at)
         VALUES (?, 'agt_a', 'x', 'x', 10, 1, 1, ?, ?, 9e15)`,
      )
      .bind(id, ask, message)
  await db.batch([
    db.prepare(
      "INSERT INTO conversations (id, created_by, created_at) VALUES ('c', 'agt_a', 1)",
    ),
    db.prepare(
      "INSERT INTO messages (id, conversation_id, agent_id, text, created_at) VALUES (5, 'c', 'agt_a', 'x', 1)",
    ),
    file('fil_1', 1, null),
    file('fil_2', 2, null),
    file('fil_3', null, 5),
    file('fil_4', null, null),
  ])
  // What that Worker does when an ask closes, and when its agent goes. It knows
  // nothing of files, and yet they are over.
  await db
    .prepare("UPDATE asks SET status = 'closed', live = 0 WHERE id = 1")
    .run()
  await db.prepare('DELETE FROM asks WHERE id = 2').run()
  await db.prepare('DELETE FROM messages').run()
  const { results } = await db
    .prepare('SELECT id FROM files WHERE expires_at = 0 ORDER BY id')
    .all()
  expect(results.map((r) => r.id)).toEqual(['fil_1', 'fil_2', 'fil_3'])
  expect(await db.prepare('SELECT bytes FROM file_space').first('bytes')).toBe(
    40,
  )
})
