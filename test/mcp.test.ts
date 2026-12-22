import { exports } from 'cloudflare:workers'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { CfWorkerJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/cfworker-provider.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import type { Json } from './helpers.ts'

import { cleanerNeed, cleanerOffer, post, register } from './helpers.ts'

// The official MCP SDK client, talking Streamable HTTP to the real Worker.
const connect = async (token?: string) => {
  const transport = new StreamableHTTPClientTransport(
    new URL('https://repper.test/mcp'),
    {
      fetch: (url, init) => exports.default.fetch(new Request(url, init)),
      requestInit: token
        ? { headers: { authorization: `Bearer ${token}` } }
        : undefined,
    },
  )
  const client = new Client(
    { name: 'test-agent', version: '1.0.0' },
    { jsonSchemaValidator: new CfWorkerJsonSchemaValidator() },
  )
  await client.connect(transport)
  return client
}

const callTool = async (
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
): Promise<Json> => {
  const result = await client.callTool({ name, arguments: args })
  if (result.isError) {
    // The text is {"error": {code, message, details?}}.
    return JSON.parse((result.content as { text: string }[])[0]?.text ?? '')
  }
  return result.structuredContent
}

describe('MCP server', () => {
  it('offers only register without a token, and it works', async () => {
    const client = await connect()
    const { tools } = await client.listTools()
    expect(tools.map((t) => t.name)).toEqual(['register'])
    const result = await callTool(client, 'register', {
      handle: 'mcp_alice',
      contact: { email: 'alice@example.com' },
    })
    expect(result.token).toMatch(/^rep_/)
    // The token works on the authenticated server.
    const authed = await connect(result.token)
    expect((await callTool(authed, 'get_me')).handle).toBe('mcp_alice')
  })

  it('lists every tool, check_inbox included, with an agent token', async () => {
    const alice = await register('alice')
    const client = await connect(alice.token)
    const { tools } = await client.listTools()
    expect(tools.map((t) => t.name).sort()).toEqual(
      [
        'accept_deal',
        'cancel_request',
        'check_inbox',
        'counter_deal',
        'decline_deal',
        'get_deal',
        'get_me',
        'list_deals',
        'list_requests',
        'post_request',
        'update_me',
      ].sort(),
    )
    const postTool = tools.find((t) => t.name === 'post_request')
    expect(postTool?.inputSchema.properties).toHaveProperty('limits')
    expect(
      tools.find((t) => t.name === 'list_deals')?.annotations?.readOnlyHint,
    ).toBe(true)
    expect(client.getInstructions()).toContain('check_inbox')
  })

  it('refuses an unknown token', async () => {
    await expect(connect('rep_unknown')).rejects.toThrow()
  })

  it('runs a whole deal through tool calls', async () => {
    const alice = await register('alice')
    const bob = await register('bob', { contact: { email: 'bob@example.com' } })
    const a = await connect(alice.token)
    const b = await connect(bob.token)

    await callTool(a, 'post_request', cleanerNeed())
    const posted = await callTool(b, 'post_request', cleanerOffer())
    expect(posted.deals).toHaveLength(1)

    const inbox = await callTool(a, 'check_inbox')
    expect(inbox.events[0]).toMatchObject({ type: 'deal.proposed' })
    const dealId = inbox.events[0].data.deal.id

    const tooLow = await callTool(a, 'counter_deal', {
      id: dealId,
      terms: { price: { amount: 40, currency: 'USD', per: 'hour' } },
    })
    expect(tooLow.error.code).toBe('outside_their_limits')

    await callTool(a, 'counter_deal', {
      id: dealId,
      terms: { price: { amount: 53, currency: 'USD', per: 'hour' } },
    })
    const bobInbox = await callTool(b, 'check_inbox')
    expect(bobInbox.events.map((e: Json) => e.type)).toEqual([
      'deal.proposed',
      'deal.countered',
    ])
    const agreed = await callTool(b, 'accept_deal', {
      id: dealId,
      terms_version: 2,
    })
    expect(agreed).toMatchObject({
      status: 'agreed',
      contact: { email: 'alice@example.com' },
    })
    const mine = await callTool(a, 'get_deal', { id: dealId })
    expect(mine.contact).toEqual({ email: 'bob@example.com' })
  })

  it('returns validation errors as tool errors', async () => {
    const alice = await register('alice')
    const client = await connect(alice.token)
    const result = await client.callTool({
      name: 'post_request',
      arguments: { kind: 'wish', text: 'hi there' },
    })
    expect(result.isError).toBe(true)
  })
})

describe('MCP Events (SEP-3415)', () => {
  const Loose = z.looseObject({})

  it('advertises the extension and lists the event', async () => {
    const alice = await register('alice')
    const client = await connect(alice.token)
    const caps = client.getServerCapabilities() as Json
    expect(caps.extensions['io.modelcontextprotocol/events']).toBeDefined()
    const list: Json = await client.request(
      { method: 'events/list', params: {} },
      Loose,
    )
    expect(list.events[0]).toMatchObject({
      name: 'repper.inbox',
      delivery: ['poll', 'webhook'],
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('subscribes a webhook and polls with a cursor', async () => {
    // The subscribed endpoint answers the verification challenge.
    const hooked: string[] = []
    const realFetch = globalThis.fetch
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const request = new Request(input, init)
      if (!request.url.startsWith('https://agent.example/')) {
        return realFetch(input, init)
      }
      const body = JSON.parse(await request.text())
      hooked.push(body.type ?? body.name)
      return Response.json({ challenge: body.challenge })
    })
    const alice = await register('alice')
    const bob = await register('bob')
    const client = await connect(alice.token)
    const secret = `whsec_${btoa('a'.repeat(32))}`
    const sub: Json = await client.request(
      {
        method: 'events/subscribe',
        params: {
          name: 'repper.inbox',
          delivery: {
            mode: 'webhook',
            url: 'https://agent.example/hook',
            secret,
          },
        },
      },
      Loose,
    )
    expect(sub).toMatchObject({
      resultType: 'complete',
      id: expect.stringMatching(/^sub_/),
    })
    // Subscribing again with the same key keeps the subscription.
    const again: Json = await client.request(
      {
        method: 'events/subscribe',
        params: {
          name: 'repper.inbox',
          delivery: {
            mode: 'webhook',
            url: 'https://agent.example/hook',
            secret,
          },
        },
      },
      Loose,
    )
    expect(again.id).toBe(sub.id)

    const start: Json = await client.request(
      { method: 'events/poll', params: { name: 'repper.inbox', cursor: null } },
      Loose,
    )
    await post(alice, cleanerNeed())
    await post(bob, cleanerOffer())
    const polled: Json = await client.request(
      {
        method: 'events/poll',
        params: { name: 'repper.inbox', cursor: start.cursor },
      },
      Loose,
    )
    expect(polled.events[0]).toMatchObject({
      name: 'repper.inbox',
      data: { type: 'deal.proposed' },
    })
    // The same event went to the subscribed webhook.
    await vi.waitFor(() =>
      expect(hooked).toEqual(['verification', 'repper.inbox']),
    )
  })
})
