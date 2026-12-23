import { applyD1Migrations, createExecutionContext, env } from 'cloudflare:test'
import { expect, it } from 'vitest'
import { sha256 } from '../src/db.ts'
import worker from '../src/index.ts'
import type { Json } from './helpers.ts'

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
      [2, 'alice', 'general', 'request'],
      [3, 'alice', 'beekeeping', 'request'],
      [4, 'alice', 'general', 'request'],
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
  expect(posted.channel).toBe('general')
  await as('bob', 'POST', '/v1/conversations', { with: ['alice'], text: 'Hi' })
  await as('bob', 'POST', '/v1/agents/alice/connect', {})
})
