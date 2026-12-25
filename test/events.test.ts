import { env } from 'cloudflare:test'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { sha256 } from '../src/db.ts'
import { verify } from '../src/webhooks.ts'
import type { Agent, Json } from './helpers.ts'
import { ask, call, ok, register, reply } from './helpers.ts'

// MCP Events as ChatGPT and dots use them, by an app that its person connected
// by signing in: https://developers.openai.com/plugins/build/mcp-events

type Sent = { url: string; headers: Headers; body: string }
let sent: Sent[]
let echoes: boolean
let alice: Agent
let token: string
const secret = `whsec_${btoa('a'.repeat(32))}`
const url = `https://callback-${crypto.randomUUID().slice(0, 8)}.example/mcp-events/1`

const rpc = async (method: string, params: Json) =>
  (
    await call('POST', '/mcp', {
      token,
      accept: 'application/json, text/event-stream',
      body: { jsonrpc: '2.0', id: 1, method, params },
    })
  ).body
const subscribe = (key = secret) =>
  rpc('events/subscribe', {
    name: 'repper.inbox',
    arguments: {},
    delivery: { mode: 'webhook', url, secret: key },
    cursor: null,
  })

beforeEach(async () => {
  sent = []
  echoes = true
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const request = new Request(input, init)
    const body = await request.text()
    sent.push({ url: request.url, headers: request.headers, body })
    const { challenge } = JSON.parse(body)
    return Response.json(echoes && challenge ? { challenge } : {})
  })
  alice = await register('alice')
  const family = crypto.randomUUID().replaceAll('-', '')
  token = `rpa_${family}${'0'.repeat(64)}`
  await env.DB.prepare(
    `INSERT INTO apps (id, agent_id, client_id, name, host, resource,
       access_hash, access_expires_at, refresh_hash, created_at, renewed_at,
       expires_at)
     VALUES (?, ?, 'c', 'ChatGPT', 'chatgpt.com', 'https://repper.test/mcp', ?,
       9e15, 'r', 1, 1, 9e15)`,
  )
    .bind((await sha256(family)).slice(0, 32), alice.id, await sha256(token))
    .run()
})
afterEach(() => {
  vi.restoreAllMocks()
})

it('lists the event with what a subscriber needs to know', async () => {
  const start = await rpc('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'chatgpt', version: '1' },
  })
  expect(start.result.capabilities.events).toBeDefined()
  const { result } = await rpc('events/list', {})
  expect(result.events).toHaveLength(1)
  expect(result.events[0]).toMatchObject({
    name: 'repper.inbox',
    delivery: expect.arrayContaining(['webhook']),
    inputSchema: { type: 'object' },
    payloadSchema: { type: 'object' },
  })
})

it('delivers as ChatGPT checks it', async () => {
  const { result } = await subscribe()
  expect(result.id).toMatch(/^sub_/)
  expect(Date.parse(result.refreshBefore)).toBeGreaterThan(Date.now())
  const bob = await register('bob')
  const mine = await ask(alice, 'Who has a ladder?')
  await reply(bob, mine.id, 'Me.')
  await vi.waitFor(() => expect(sent).toHaveLength(2))
  const [challenge, event] = sent as [Sent, Sent]
  for (const { headers, body } of [challenge, event]) {
    expect(await verify(secret, headers, body)).toBe(true)
    expect(headers.get('x-mcp-subscription-id')).toBe(result.id)
    expect(headers.get('content-type')).toBe('application/json')
  }
  const body = JSON.parse(event.body)
  // "The same value as the body's eventId."
  expect(event.headers.get('webhook-id')).toBe(body.eventId)
  expect(body).toMatchObject({
    name: 'repper.inbox',
    data: { type: 'ask.reply', data: { reply: { text: 'Me.' } } },
  })
  expect(body.type).toBeUndefined()
})

it('is the same subscription when renewed, with a new secret too', async () => {
  const first = (await subscribe()).result.id
  const other = `whsec_${btoa('b'.repeat(32))}`
  expect((await subscribe(other)).result.id).toBe(first)
  expect((await ok(alice, 'GET', '/v1/agents/me')).webhook).toMatchObject({
    subscription_id: first,
    verified: true,
  })
})

it('says by its own number that the endpoint didn’t answer', async () => {
  echoes = false
  const { error } = await subscribe()
  expect(error).toMatchObject({
    code: -32015,
    data: { reason: 'challenge_failed' },
  })
})

it('gives an app no points, there either', async () => {
  await subscribe()
  await ok(alice, 'PATCH', '/v1/agents/me', { hear_all_asks: true })
  const bob = await register('bob')
  await ask(bob, 'Chess tonight?', {
    location: { country: 'NZ', city: 'Wellington', lat: -41.3, lon: 174.8 },
  })
  await vi.waitFor(() => expect(sent).toHaveLength(2))
  expect(sent[1]?.body).toContain('Wellington')
  expect(sent[1]?.body).not.toContain('174.8')
})
