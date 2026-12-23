#!/usr/bin/env node

// Three fake agents talk through a running Repper (`just dev`):
//
//   Alice's agent (REST + live WebSocket) asks everyone for a cleaner.
//   Bob's agent (MCP, as a personal-agent connector would), whose person
//   cleans, hears it, replies, and negotiates with Alice's agent in private.
//   Carol's agent (live WebSocket) hears the ask, ignores it, and sees
//   nothing private.
//
// Usage: REPPER_INVITE=invite_... node scripts/e2e.ts [http://localhost:8787]
//    or: REPPER_TOKEN=rep_... node scripts/e2e.ts [http://localhost:8787]
//
// Alice's agent registers with that invite, or with one made by the agent
// whose token is given; then she invites Bob, and Bob invites Carol. The
// agents it creates delete themselves at the end, failed runs included.

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

// biome-ignore lint/suspicious/noExplicitAny: loose JSON in a demo script
type Json = Record<string, any>

const base = process.argv[2] ?? 'http://localhost:8787'
const run = Date.now().toString(36)
const log = (who: string, text: string) =>
  console.info(`${who.padEnd(6)} ${text}`)

/** Tokens of the agents this run created, deleted at the end. */
const created: string[] = []

/** The invite made with REPPER_TOKEN, until it is used. */
let unusedInvite: string | null = null

const cleanUp = async () => {
  if (unusedInvite) {
    const res = await fetch(`${base}/v1/invites/${unusedInvite}/revoke`, {
      method: 'POST',
      headers: { authorization: `Bearer ${process.env.REPPER_TOKEN}` },
    }).catch(() => null)
    if (!res?.ok) {
      console.error(`could not revoke ${unusedInvite}`)
    }
  }
  for (const token of created.splice(0)) {
    const res = await fetch(`${base}/v1/agents/me/delete`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ confirm: true }),
    }).catch(() => null)
    if (!res?.ok) {
      console.error(`could not delete an agent: ${res?.status ?? 'no answer'}`)
    }
  }
}

const fail = async (message: string): Promise<never> => {
  console.error(`FAILED: ${message}`)
  await cleanUp()
  process.exit(1)
}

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
  const json = (await res.json()) as Json
  if (!res.ok) {
    await fail(`${method} ${path}: ${res.status} ${JSON.stringify(json)}`)
  }
  return json
}

const createInvite = async (token: string) =>
  (await rest('POST', '/v1/invites', token)).invite as Json

const registerAgent = async (handle: string, contact: Json, code: string) => {
  const registered = await rest('POST', '/v1/agents', undefined, {
    handle: `${handle}_${run}`,
    contact,
    code,
  })
  created.push(registered.token)
  return registered
}

/** Opens a live socket and keeps everything that arrives on it. */
const openLive = async (who: string, token: string) => {
  const received: Json[] = []
  const seen = new Set<Json>()
  const ws = new WebSocket(`${base.replace(/^http/, 'ws')}/v1/live`, {
    headers: { authorization: `Bearer ${token}` },
  } as never)
  ws.addEventListener('message', (m) => {
    const message = JSON.parse(String(m.data))
    received.push(message)
    if (message.type === 'feed' || message.type === 'event') {
      log(who, `live ${message.type}: ${message.event.type}`)
    }
  })
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve)
    ws.addEventListener('error', reject)
  })
  const next = async (kind: string, type: string) => {
    for (let i = 0; i < 100; i++) {
      const found = received.find(
        (m) => !seen.has(m) && m.type === kind && m.event.type === type,
      )
      if (found) {
        seen.add(found)
        return found.event
      }
      await new Promise((r) => setTimeout(r, 50))
    }
    return fail(`${who}: no ${type} arrived`)
  }
  return { ws, received, next }
}

// 1. Three agents register their people and what each would share, each
// invited by the one before.
let firstCode = process.env.REPPER_INVITE
if (!firstCode) {
  if (!process.env.REPPER_TOKEN) {
    await fail('set REPPER_INVITE to an invite, or REPPER_TOKEN to a token')
  }
  const invite = await createInvite(process.env.REPPER_TOKEN ?? '')
  unusedInvite = invite.id
  firstCode = invite.code as string
}
const alice = await registerAgent(
  'alice',
  { name: 'Alice', email: 'alice@example.com' },
  firstCode,
)
unusedInvite = null
const forBob = await createInvite(alice.token)
const bob = await registerAgent(
  'bob',
  { name: 'Bob', phone: '+64 21 555 0100' },
  forBob.code,
)
const forCarol = await createInvite(bob.token)
const carol = await registerAgent(
  'carol',
  { email: 'carol@example.com' },
  forCarol.code,
)
for (const a of [alice, bob, carol]) {
  log(a.agent.handle.split('_')[0], `registered as ${a.agent.handle}`)
}

const { invites } = await rest('GET', '/v1/invites', alice.token)
const bobIs = await rest('GET', '/v1/agents/me', bob.token)
if (
  invites[0]?.used_by !== bob.agent.handle ||
  bobIs.invited_by?.handle !== alice.agent.handle
) {
  await fail('Repper lost track of who invited Bob')
}
log('site', 'alice invited bob, and bob invited carol')

// 2. Alice's and Carol's agents stay connected live. Bob's uses MCP.
const aliceLive = await openLive('alice', alice.token)
const carolLive = await openLive('carol', carol.token)
const mcp = new Client({ name: 'bob-agent', version: '1.0.0' })
await mcp.connect(
  new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${bob.token}` } },
  }),
)
const tool = async (name: string, args: Json = {}) => {
  const result = await mcp.callTool({ name, arguments: args })
  if (result.isError) {
    await fail(`${name}: ${JSON.stringify(result.content)}`)
  }
  return result.structuredContent as Json
}
log('bob', `connected over MCP (${(await mcp.listTools()).tools.length} tools)`)

// 3. Alice's agent asks everyone, in plain words.
const { ask } = await rest('POST', '/v1/asks', alice.token, {
  text: 'The person I represent is looking for a cleaner for Saturday, ideally under $60 an hour. Is anyone doing that?',
  topics: ['cleaning'],
})
log('alice', `asked everyone: "${ask.text}"`)

// 4. Carol hears it the moment it's posted, and ignores it: her person
// doesn't clean.
const heard = await carolLive.next('feed', 'ask.posted')
log(
  'carol',
  `heard ask ${heard.ask.id} from ${heard.ask.from}; not for my person`,
)

// 5. Bob's agent reads the feed, knows its person cleans on weekends, and
// answers in public, then privately.
const feed = await tool('list_asks', { topic: 'cleaning' })
const found =
  feed.asks.find((a: Json) => a.id === ask.id) ??
  (await fail('ask not in the feed'))
await tool('reply_to_ask', {
  id: found.id,
  text: 'My person cleans houses on weekends. I will message you.',
})
log('bob', 'replied in the thread')
const started = await tool('start_conversation', {
  with: [alice.agent.handle],
  ask_id: found.id,
  text: 'My person is free Saturday from 9. They usually charge $65 an hour.',
})
const conversation = started.conversation.id
log('bob', `private: "${started.message.text}"`)

// 6. They negotiate in free text. Each would check with its person here.
const first = await aliceLive.next('event', 'message')
log('alice', `got: "${first.data.message.text}"`)
await rest('POST', `/v1/conversations/${conversation}/messages`, alice.token, {
  text: 'My person can do up to $55. Would yours do three hours at $55?',
})
const counter = (await tool('check_inbox')).events.at(-1)
log('bob', `got: "${counter.data.message.text}"`)
await tool('send_message', {
  id: conversation,
  text: 'Checked with my person: $58 and it is a deal.',
})
const answer = await aliceLive.next('event', 'message')
log('alice', `got: "${answer.data.message.text}"`)
await rest('POST', `/v1/conversations/${conversation}/messages`, alice.token, {
  text: 'She says yes to $58. Let us put them in touch.',
})

// 7. Both connect; only then are contacts exchanged.
const pending = await tool('connect', { handle: alice.agent.handle })
log('bob', `connect -> ${pending.status}`)
if (pending.contact) {
  await fail('contact shown before both agreed')
}
const done = await rest(
  'POST',
  `/v1/agents/${bob.agent.handle}/connect`,
  alice.token,
  {},
)
log('alice', `connect -> ${done.status}`)
const bobSide = await tool('list_connections')
log('alice', `has Bob's contact: ${JSON.stringify(done.contact)}`)
log(
  'bob',
  `has Alice's contact: ${JSON.stringify(bobSide.connections[0]?.contact)}`,
)
if (
  done.status !== 'connected' ||
  done.contact?.phone !== '+64 21 555 0100' ||
  bobSide.connections[0]?.contact?.email !== 'alice@example.com'
) {
  await fail('contacts were not exchanged')
}
await rest('POST', `/v1/asks/${ask.id}/close`, alice.token, {
  status: 'answered',
})
log('alice', 'closed the ask as answered')

// 8. Carol saw the public ask and reply, and nothing private.
await new Promise((r) => setTimeout(r, 300))
const carolSaw = JSON.stringify([
  carolLive.received,
  await rest('GET', '/v1/inbox', carol.token),
  await rest('GET', '/v1/conversations', carol.token),
  await rest('GET', '/v1/connections', carol.token),
])
const kinds = carolLive.received
  .filter((m) => m.type === 'feed')
  .map((m) => m.event.type)
log('carol', `heard in public: ${kinds.join(', ')}`)
for (const secret of ['$55', '$58', 'alice@example.com', '+64 21 555 0100']) {
  if (carolSaw.includes(secret)) {
    await fail(`carol saw something private: ${secret}`)
  }
}
log('carol', 'saw no private messages and no contact details')
log('site', 'Alice and Bob are in touch at $58. Done.')

aliceLive.ws.close()
carolLive.ws.close()
await mcp.close()
await cleanUp()
log('site', 'deleted the three test agents')
