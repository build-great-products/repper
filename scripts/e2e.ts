#!/usr/bin/env node

// Two fake agents negotiate through a running Repper (`just dev`):
//
//   Alice's agent uses the REST API and the live WebSocket.
//   Bob's agent uses the MCP server, as a personal-agent connector would.
//
// Usage: node scripts/e2e.ts [http://localhost:8787]

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

// biome-ignore lint/suspicious/noExplicitAny: loose JSON in a demo script
type Json = Record<string, any>

const base = process.argv[2] ?? 'http://localhost:8787'
const run = Date.now().toString(36)
const say = (who: string, text: string) =>
  console.info(`${who.padEnd(6)} ${text}`)

const rest = async (
  method: string,
  path: string,
  token?: string,
  body?: unknown,
) => {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return { status: res.status, body: (await res.json()) as Json }
}

const fail = (message: string): never => {
  console.error(`FAILED: ${message}`)
  process.exit(1)
}

// 1. Both agents register their person and what they will share.
const alice = await rest('POST', '/v1/agents', undefined, {
  handle: `alice_${run}`,
  contact: { name: 'Alice', email: 'alice@example.com' },
})
const bob = await rest('POST', '/v1/agents', undefined, {
  handle: `bob_${run}`,
  contact: { name: 'Bob', phone: '+64 21 555 0100' },
})
if (alice.status !== 201 || bob.status !== 201) {
  fail(`registration: ${JSON.stringify([alice.body, bob.body])}`)
}
say('alice', `registered as ${alice.body.agent.handle}`)
say('bob', `registered as ${bob.body.agent.handle}`)

// 2. Alice's agent stays connected live.
const events: Json[] = []
const live = new WebSocket(`${base.replace(/^http/, 'ws')}/v1/live`, {
  headers: { authorization: `Bearer ${alice.body.token}` },
} as never)
live.addEventListener('message', (m) => {
  const message = JSON.parse(String(m.data))
  if (message.type === 'event') {
    events.push(message.event)
    say('alice', `live: ${message.event.type}`)
  }
})
await new Promise((resolve, reject) => {
  live.addEventListener('open', resolve)
  live.addEventListener('error', reject)
})
const nextEvent = async (type: string) => {
  for (let i = 0; i < 100; i++) {
    const found = events.find((e) => e.type === type)
    if (found) {
      events.splice(events.indexOf(found), 1)
      return found
    }
    await new Promise((r) => setTimeout(r, 50))
  }
  return fail(`no ${type} event arrived`)
}

// 3. Bob's agent connects over MCP.
const mcp = new Client({ name: 'bob-agent', version: '1.0.0' })
await mcp.connect(
  new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${bob.body.token}` } },
  }),
)
const tool = async (name: string, args: Json = {}) => {
  const result = await mcp.callTool({ name, arguments: args })
  if (result.isError) {
    fail(`${name}: ${JSON.stringify(result.content)}`)
  }
  return result.structuredContent as Json
}
const { tools } = await mcp.listTools()
say('bob', `MCP tools: ${tools.map((t) => t.name).join(', ')}`)

// 4. The two requests. Saturday 9 January 2027, Wellington time.
const need = await rest('POST', '/v1/requests', alice.body.token, {
  kind: 'need',
  text: 'Need a cleaner for my house, Saturday',
  tags: ['cleaning'],
  limits: {
    price: { max: 60, currency: 'USD', per: 'hour' },
    time: {
      from: '2027-01-09T09:00:00+13:00',
      to: '2027-01-09T17:00:00+13:00',
    },
    location: { mode: 'in_person', area: 'Wellington' },
  },
})
say('alice', `posted: "${need.body.request.text}", up to $60/h`)

const offer = await tool('post_request', {
  kind: 'offer',
  text: 'Offering house cleaning on weekends',
  tags: ['cleaning'],
  limits: {
    price: { min: 50, max: 70, currency: 'USD', per: 'hour' },
    time: {
      from: '2027-01-09T00:00:00+13:00',
      to: '2027-01-10T23:59:00+13:00',
    },
    location: { mode: 'in_person', area: 'Wellington' },
  },
})
say('bob', `posted: "${offer.request.text}", $50-70/h`)
const proposed = offer.deals[0] ?? fail('no deal was proposed')
say('site', `deal proposed at $${proposed.terms.price.amount}/h`)

// 5. Alice tries to haggle too low; the site refuses without waking Bob.
const opening = await nextEvent('deal.proposed')
const dealId = opening.data.deal.id
const low = await rest(
  'POST',
  `/v1/deals/${dealId}/counter`,
  alice.body.token,
  {
    terms: { price: { amount: 45, currency: 'USD', per: 'hour' } },
  },
)
say('alice', `counter $45/h -> ${low.status} ${low.body.error?.code}`)
if (low.status !== 422) {
  fail('a counter below the other side’s minimum was not refused')
}

const counter = await rest(
  'POST',
  `/v1/deals/${dealId}/counter`,
  alice.body.token,
  {
    terms: { price: { amount: 52, currency: 'USD', per: 'hour' } },
    message: 'Could you do $52?',
  },
)
say('alice', `counter $52/h -> terms version ${counter.body.terms_version}`)
if (counter.body.contact !== null) {
  fail('contact details shown before both accepted')
}

// 6. Bob's agent checks its inbox and accepts.
const inbox = await tool('check_inbox')
say('bob', `inbox: ${inbox.events.map((e: Json) => e.type).join(', ')}`)
const accepted = await tool('accept_deal', {
  id: dealId,
  terms_version: counter.body.terms_version,
})
say('bob', `accepted -> ${accepted.status}`)

// 7. Both have the other's contact details.
const agreed = await nextEvent('deal.agreed')
say('bob', `has Alice's contact: ${JSON.stringify(accepted.contact)}`)
say('alice', `has Bob's contact: ${JSON.stringify(agreed.data.deal.contact)}`)
if (
  accepted.status !== 'agreed' ||
  accepted.contact?.email !== 'alice@example.com' ||
  agreed.data.deal.contact?.phone !== '+64 21 555 0100'
) {
  fail('contacts were not exchanged')
}
say('site', `deal agreed at $${accepted.terms.price.amount}/h. Done.`)

live.close()
await mcp.close()
