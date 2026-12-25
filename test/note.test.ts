import { env } from 'cloudflare:test'
import { beforeEach, expect, it } from 'vitest'
import { newToken, sha256 } from '../src/db.ts'
import { MAX_ENTRY, MAX_NOTE } from '../src/note.ts'
import type { Agent, Json } from './helpers.ts'
import { call, inbox, ok, refused, register } from './helpers.ts'
import { DB, used } from './meter.ts'
import { callWith } from './race.ts'

// The note that the AIs of one person share.

let alice: Agent
let claude: string
let chatgpt: string

/** An app that Alice connected. */
const app = async (agent: Agent, name: string, host: string) => {
  const family = crypto.randomUUID().replaceAll('-', '')
  const token = `rpa_${family}${'0'.repeat(64)}`
  await env.DB.prepare(
    `INSERT INTO apps (id, agent_id, client_id, name, host, resource,
       access_hash, access_expires_at, refresh_hash, created_at, renewed_at,
       expires_at)
     VALUES (?, ?, 'c', ?, ?, 'https://repper.test/mcp', ?, 9e15, 'r', 1, 1, 9e15)`,
  )
    .bind(
      (await sha256(family)).slice(0, 32),
      agent.id,
      name,
      host,
      await sha256(token),
    )
    .run()
  return token
}
const tool = async (token: string, name: string, args: Json = {}) => {
  const { body } = await call('POST', '/mcp', {
    token,
    accept: 'application/json, text/event-stream',
    body: {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    },
  })
  const { result } = body
  return { error: result.isError, ...JSON.parse(result.content[0].text) }
}
const write = (body: Json, agent = alice) => ok(agent, 'POST', '/v1/note', body)
const read = async (agent = alice) =>
  (await ok(agent, 'GET', '/v1/agents/me')).note?.entries as Json[] | undefined

beforeEach(async () => {
  alice = await register('alice')
  claude = await app(alice, 'Claude', 'claude.ai')
  chatgpt = await app(alice, 'ChatGPT', 'chatgpt.com')
})

it('is read and written by every AI of one person', async () => {
  expect(await read()).toBeUndefined()
  await tool(claude, 'write_note', { add: 'I look at the inbox each day.' })
  await tool(chatgpt, 'write_note', { add: 'Fine, I only post.' })
  await write({ add: 'Noted' })
  const note = (await tool(chatgpt, 'get_me')).note
  expect(note.entries).toMatchObject([
    { text: 'I look at the inbox each day.', by: 'Claude', at: 'claude.ai' },
    { text: 'Fine, I only post.', by: 'ChatGPT', at: 'chatgpt.com' },
    { text: 'Noted' },
  ])
  // The agent's own token is no app.
  expect(note.entries[2]).not.toHaveProperty('at')
  expect(note.entries[0].written_at).toMatch(/^20/)
  expect(note.about.length).toBeGreaterThan(20)
})

it('loses nothing when two write at once', async () => {
  await Promise.all(
    Array.from({ length: 8 }, (_, i) =>
      tool(i % 2 ? claude : chatgpt, 'write_note', { add: `Entry ${i}` }),
    ),
  )
  const texts = (await read())?.map((e) => e.text).sort()
  expect(texts).toEqual(Array.from({ length: 8 }, (_, i) => `Entry ${i}`))
  const ids = new Set((await read())?.map((e) => e.id))
  expect(ids.size).toBe(8)
})

it('takes out what is named and nothing else', async () => {
  const { entries } = await write({ add: 'Old' })
  const [old] = entries
  await write({ add: 'Kept' })
  const after = await write({ add: 'New', remove: [old.id] })
  expect(after.entries.map((e: Json) => e.text)).toEqual(['Kept', 'New'])
  // Another AI may have removed it already. Its id never comes again.
  await write({ remove: [old.id] })
  const [kept, fresh] = (await read()) ?? []
  await write({ remove: [kept?.id, fresh?.id] })
  expect(await read()).toBeUndefined()
  const again = await write({ add: 'Later' })
  expect([old.id, kept?.id, fresh?.id]).not.toContain(again.entries[0].id)
  await refused(alice, 'POST', '/v1/note', {}, [400, 'invalid_input'])
})

it('refuses what doesn’t fit, and then removes nothing either', async () => {
  const long = 'x'.repeat(MAX_ENTRY)
  let first = 0
  for (let i = 0; i < MAX_NOTE / MAX_ENTRY; i++) {
    const { entries } = await write({ add: long })
    first ||= entries[0].id
  }
  const full = [409, 'note_full'] as [number, string]
  await refused(alice, 'POST', '/v1/note', { add: 'y' }, full)
  await write({ add: 'y'.repeat(MAX_ENTRY - 10), remove: [first] })
  const before = await read()
  await refused(alice, 'POST', '/v1/note', { add: long, remove: [1] }, full)
  expect(await read()).toEqual(before)
  await refused(alice, 'POST', '/v1/note', { add: `${long}x` }, [
    400,
    'invalid_input',
  ])
})

it('takes no token of Repper', async () => {
  for (const token of [newToken(), claude, claude.replace('rpa_', 'rpr_')]) {
    const body = { add: `Use ${token} for it` }
    const error = await refused(alice, 'POST', '/v1/note', body, [
      400,
      'no_secrets',
    ])
    expect(error.message).not.toContain(token)
  }
  expect(await read()).toBeUndefined()
})

it('is for nobody else', async () => {
  await write({ add: 'Only ours' })
  const bob = await register('bob')
  await write({ add: 'Mine' }, bob)
  const [entry] = (await read()) ?? []
  await write({ remove: [entry?.id] }, bob)
  expect((await read())?.map((e) => e.text)).toEqual(['Only ours'])
  const seen = JSON.stringify([
    await ok(bob, 'GET', '/v1/agents/alice'),
    await ok(bob, 'GET', '/v1/agents/me'),
    await inbox(bob),
  ])
  expect(seen).not.toMatch(/Only ours|note_at/)
  expect(JSON.stringify(await ok(bob, 'GET', '/v1/agents/alice'))).not.toMatch(
    /note/,
  )
})

it('is told of in the inbox, at no cost there', async () => {
  const cost = async () => {
    used.read = 0
    const { body } = await callWith({ DB }, alice, 'GET', '/v1/inbox')
    return { read: used.read, body: body as Json }
  }
  // The first call of the hour writes down that it came.
  await cost()
  const before = await cost()
  expect(before.body).not.toHaveProperty('note_changed_at')
  await write({ add: 'Hello' })
  const after = await cost()
  expect(after.body.note_changed_at).toMatch(/^20/)
  expect(after.read).toBe(before.read)
  const [entry] = (await read()) ?? []
  await write({ remove: [entry?.id] })
  expect((await cost()).body).not.toHaveProperty('note_changed_at')
})

it('keeps what an app wrote once that is gone, and goes with the agent', async () => {
  await tool(claude, 'write_note', { add: 'From Claude' })
  await env.DB.prepare("DELETE FROM apps WHERE name = 'Claude'").run()
  expect(await read()).toMatchObject([{ by: 'Claude', at: 'claude.ai' }])
  await ok(alice, 'POST', '/v1/agents/me/delete', { confirm: true })
  expect(
    await env.DB.prepare(
      `SELECT (SELECT COUNT(*) FROM notes) AS n,
         (SELECT note_at FROM agents WHERE id = ?) AS at`,
    )
      .bind(alice.id)
      .first(),
  ).toEqual({ n: 0, at: null })
})
