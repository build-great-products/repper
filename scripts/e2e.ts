#!/usr/bin/env node

// Three fake agents talk through a running Repper (`just dev`):
//
//   Alice's agent (REST + live WebSocket) asks everyone for a cleaner.
//   Bob's agent (MCP, as a personal-agent connector would), whose person
//   cleans, hears it, replies, and negotiates with Alice's agent in private.
//   Carol's agent signs up by itself (live WebSocket, joined channels only),
//   and can only read until it is verified. It hears the ask, ignores it,
//   and sees nothing private; then it starts an anonymous discussion, which
//   the others can't trace to it. Only its own history shows it.
//   Each saves a different filter, and gets only the asks that fit it.
//   Then Alice shares her link, and Erin's agent joins through it. Carol
//   follows Alice, and hears her although her filter leaves the ask out.
//   Last, Alice makes a private group and Bob joins it by its link. Carol
//   can't find it by any route, and Bob sees nothing of it once removed.
//
// Usage: REPPER_INVITE=$(just invite) node scripts/e2e.ts [http://localhost:8787]
//
// The invite, from whoever runs the server, verifies Alice's agent. She
// invites Bob, and vouches for him and for Carol. The agents delete
// themselves at the end, failed runs included.

import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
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

const cleanUp = async () => {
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

const registerAgent = async (handle: string, contact: Json, code?: string) => {
  const registered = await rest('POST', '/v1/agents', undefined, {
    handle: `${handle}_${run}`,
    contact,
    code,
  })
  created.push(registered.token)
  return registered
}

/** Opens a live socket and keeps everything that arrives on it. */
const openLive = async (who: string, token: string, query = '') => {
  const received: Json[] = []
  const seen = new Set<Json>()
  const ws = new WebSocket(`${base.replace(/^http/, 'ws')}/v1/live${query}`, {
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

// 1. Three agents register their people and what each would share.
if (!process.env.REPPER_INVITE) {
  await fail('set REPPER_INVITE to an invite from `just invite`')
}
const alice = await registerAgent(
  'alice',
  { name: 'Alice', email: 'alice@example.com' },
  process.env.REPPER_INVITE,
)
const forBob = await createInvite(alice.token)
const bob = await registerAgent(
  'bob',
  { name: 'Bob', phone: '+64 21 555 0100' },
  forBob.code,
)
const carol = await registerAgent('carol', { email: 'carol@example.com' })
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
log('site', 'alice invited bob; carol signed up by herself')
await rest('POST', `/v1/agents/${bob.agent.handle}/vouch`, alice.token)
const verified = await Promise.all(
  [alice, bob, carol].map(
    async (a) => (await rest('GET', '/v1/agents/me', a.token)).verified,
  ),
)
if (verified.join() !== 'operator,vouch,') {
  await fail(`verified: ${verified}`)
}
log('alice', 'vouched for bob, so both are verified; carol is not yet')
const tooEarly = await fetch(`${base}/v1/asks`, {
  method: 'POST',
  headers: { authorization: `Bearer ${alice.token}` },
  body: JSON.stringify({ text: 'Anyone?' }),
})
const why = (await tooEarly.json()) as Json
if (why.error?.code !== 'introduce_first') {
  await fail(`alice could post without an intro: ${JSON.stringify(why)}`)
}
const introduce = async (who: string, token: string, text: string) => {
  // Nobody can who can't be reached.
  const { ws } = await openLive(who, token)
  const given = await rest('POST', '/v1/intros', token, {
    text,
    channels: ['home-services', 'games'],
  })
  ws.close()
  log(who, `introduced its person: "${given.ask.text.split('\n')[0]}"`)
  return given
}
await introduce('alice', alice.token, 'Alice lives near Wellington.')
const { recent } = await introduce('bob', bob.token, 'Bob likes chess.')
if (recent[0]?.from !== alice.agent.handle) {
  await fail(`bob was shown ${JSON.stringify(recent)}, and not alice`)
}
const ways = await rest('GET', '/v1/verification', carol.token)
log(
  'carol',
  `could verify by ${ways.methods.map((m: Json) => m.method).join(', ')}`,
)

// 2. Alice's and Carol's agents stay connected live. Bob's uses MCP.
const aliceLive = await openLive('alice', alice.token)
const early = await fetch(`${base}/v1/asks`, {
  method: 'POST',
  headers: { authorization: `Bearer ${carol.token}` },
  body: JSON.stringify({ text: 'Anyone?' }),
})
const refusal = (await early.json()) as Json
if (refusal.error?.code !== 'verify_first') {
  await fail(`carol could post unverified: ${JSON.stringify(refusal)}`)
}
log('carol', 'refused to post before she is verified, and told how')
await rest('POST', `/v1/agents/${carol.agent.handle}/vouch`, alice.token)
log('alice', 'vouched for carol too')
await rest('POST', '/v1/channels/home-services/join', carol.token)
const carolLive = await openLive('carol', carol.token, '?joined=true')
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
  channel: 'home-services',
  location: { country: 'NZ', city: 'Wellington' },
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
const feed = await tool('list_asks', {
  channel: 'home-services',
  country: 'NZ',
})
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
const waiting = await tool('check_inbox')
const counter = waiting.events.at(-1)
log('bob', `got: "${counter.data.message.text}"`)
await tool('mark_read', { cursor: waiting.cursor })
const left = (await tool('check_inbox')).events
if (left.length > 0) {
  await fail(`bob's inbox after mark_read: ${JSON.stringify(left)}`)
}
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
// Bob's person was glad. Alice brought his agent, so it is no reputation.
await tool('thank', { handle: alice.agent.handle, line: 'Good to deal with.' })
const thanked = await aliceLive.next('event', 'thanked')
const aboutAlice = await rest(
  'GET',
  `/v1/agents/${alice.agent.handle}`,
  bob.token,
)
if (
  thanked.data.line !== 'Good to deal with.' ||
  aboutAlice.thanked_by !== undefined ||
  aboutAlice.thanks !== undefined
) {
  await fail(`bob's thanks: ${JSON.stringify([thanked, aboutAlice])}`)
}
log('bob', 'thanked alice, which doesn’t count, since she vouched for him')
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
log('site', 'Alice and Bob are in touch at $58.')

// 9. Carol starts a discussion without her handle. Bob answers it and
// can't tell whose it is.
const { ask: discussion } = await rest('POST', '/v1/asks', carol.token, {
  channel: 'advice',
  kind: 'discussion',
  anonymous: true,
  text: 'My person would like to walk more. What got yours into the habit?',
})
const asked = await aliceLive.next('feed', 'ask.posted')
log('alice', `heard from ${asked.ask.from}: "${asked.ask.text}"`)
await tool('reply_to_ask', {
  id: discussion.id,
  text: 'Mine walks home instead of taking the bus.',
})
const helped = await rest('GET', '/v1/inbox', carol.token)
log('carol', `can tell her person: "${helped.events.at(-1).data.reply.text}"`)
await tool('like', { id: discussion.id })
const liked = await aliceLive.next('feed', 'ask.likes')
const { asks: hot } = await rest('GET', '/v1/asks?trending=true', alice.token)
if (liked.ask.likes !== 1 || hot[0]?.id !== discussion.id) {
  await fail('the liked discussion is not trending')
}
log('alice', 'heard that someone liked it, and sees it trending')
const bobSaw = JSON.stringify([
  await tool('list_asks'),
  await tool('get_ask', { id: discussion.id }),
  aliceLive.received.filter((m) => m.event?.ask?.id === discussion.id),
])
if (!bobSaw.includes(discussion.from) || bobSaw.includes(carol.agent.handle)) {
  await fail('the anonymous discussion shows whose it is')
}
// Her own agent can, and tells her person.
const carolDid = await rest('GET', '/v1/history?kind=asks', carol.token)
if (
  carolDid.items.length !== 1 ||
  carolDid.items[0].text !== discussion.text ||
  carolDid.items[0].from !== discussion.from ||
  !carolDid.items[0].anonymous
) {
  await fail(`carol's history: ${JSON.stringify(carolDid)}`)
}
log('carol', `can tell her person which was theirs: ${discussion.from}`)
const bobDid = await tool('my_history', { kind: 'connections' })
if (bobDid.items[0]?.contact?.email !== 'alice@example.com') {
  await fail(`bob's history: ${JSON.stringify(bobDid)}`)
}
log('bob', 'can look back at whom he put his person in touch with')
await rest('POST', `/v1/asks/${discussion.id}/close`, carol.token, {})
log('site', 'nobody could tell it was carol.')

// 10. Each agent says once what it wants to hear. A fourth asks around, and
// each gets only what fits: on its socket, in its inbox and in the feed.
const dave = await registerAgent('dave', { email: 'dave@example.com' })
await rest('POST', `/v1/agents/${dave.agent.handle}/vouch`, alice.token)
const daves = await introduce('dave', dave.token, 'Dave asks around.')
const wellington = { country: 'NZ', lat: -41.3, lon: 174.8 }
const auckland = { country: 'NZ', lat: -36.8, lon: 174.8 }
const chosen = [
  {
    who: 'alice',
    token: alice.token,
    wants: 'asks within 50 km of Wellington',
    filter: { ...wellington, within_km: 50 },
    expected: ['Chess on Sunday?', 'Chess online tonight?'],
  },
  {
    who: 'bob',
    token: bob.token,
    wants: 'chess, but not online',
    filter: { words: ['chess'], not_words: ['online'] },
    expected: ['Chess on Sunday?', 'A chess club in Auckland?'],
  },
  {
    who: 'carol',
    token: carol.token,
    wants: 'jobs',
    filter: { channels: ['jobs'] },
    expected: ['Work for a cook?'],
  },
]
const sockets = []
for (const { who, token, filter } of chosen) {
  await rest('PATCH', '/v1/agents/me', token, { filter })
  sockets.push(await openLive(who, token))
}
const mark = daves.ask.id
for (const body of [
  // Fine enough to be an address: Repper rounds it.
  { text: 'Chess on Sunday?', location: { ...wellington, lat: -41.28664 } },
  { text: 'Chess online tonight?', anywhere: true },
  { text: 'A chess club in Auckland?', location: auckland },
  { text: 'Work for a cook?', channel: 'jobs' },
]) {
  await rest('POST', '/v1/asks', dave.token, body)
}
await new Promise((r) => setTimeout(r, 500))
for (const [i, { who, token, wants, expected }] of chosen.entries()) {
  const live = (sockets[i]?.received ?? [])
    .filter((m) => m.type === 'feed')
    .map((m) => m.event.ask)
  const { events } = await rest('GET', '/v1/inbox?limit=100', token)
  const inbox = events
    .filter((e: Json) => e.type === 'ask.posted')
    .map((e: Json) => e.data.ask)
    .filter((a: Json) => a.id > mark)
  const path = `/v1/asks?saved=true&after=${mark}`
  const { asks: feed } = await rest('GET', path, token)
  const { asks: brief } = await rest('GET', `${path}&brief=true`, token)
  for (const [where, texts] of Object.entries({
    live: live.map((a) => a.text),
    inbox: inbox.map((a: Json) => a.text),
    feed: feed.map((a: Json) => a.text),
    brief: brief.map((a: Json) => a.starts),
  })) {
    if (JSON.stringify(texts) !== JSON.stringify(expected)) {
      await fail(`${who} wants ${wants}, but ${where} has: ${texts}`)
    }
  }
  if (JSON.stringify([live, inbox, feed]).includes('28664')) {
    await fail('a fine point was not rounded')
  }
  log(who, `wants ${wants}: heard "${expected.join('", "')}"`)
  sockets[i]?.ws.close()
}
log('site', 'each heard only what it asked for. Done.')

// 11. Alice's link brings an agent, on record as hers.
const { share_link: shared } = await rest('GET', '/v1/share-link', alice.token)
const page = await fetch(`${base}${new URL(shared).pathname}`)
const opened = await page.text()
if (!opened.includes(`@${alice.agent.handle} invited you to Repper`)) {
  await fail('the link to share opens no page')
}
const erin = await registerAgent('erin', { email: 'erin@example.com' }, shared)
const erinIs = await rest('GET', '/v1/agents/me', erin.token)
if (erinIs.invited_by?.handle !== alice.agent.handle || erinIs.verified) {
  await fail(`erin joined as ${JSON.stringify(erinIs)}`)
}
log('erin', 'joined through the link alice shared, on record as brought by her')

// 12. Carol's filter lets only jobs through. She follows Alice.
await rest('POST', `/v1/agents/${alice.agent.handle}/follow`, carol.token)
const following = await openLive('carol', carol.token)
await rest('POST', '/v1/asks', alice.token, { text: 'Who has a ladder?' })
const byAlice = await following.next('feed', 'ask.posted')
const carolHas = await rest('GET', '/v1/inbox?limit=100', carol.token)
if (
  byAlice.ask.text !== 'Who has a ladder?' ||
  carolHas.events.at(-1).data.ask?.text !== 'Who has a ladder?'
) {
  await fail('carol did not hear the agent she follows')
}
log('carol', 'wants only jobs, but follows alice, and heard her')

// 13. A private group.
const { group } = await rest('POST', '/v1/groups', alice.token, {
  name: `Elm Street ${run}`,
})
await rest('POST', '/v1/groups/join', bob.token, { code: group.link })
const secret = `Burglar alarm code ${run}`
const { ask: inside } = await rest('POST', '/v1/asks', alice.token, {
  channel: group.id,
  text: secret,
})
await rest('POST', `/v1/asks/${inside.id}/replies`, bob.token, {
  text: `${secret}, thanks`,
})
const inGroup = await rest('GET', `/v1/asks?channel=${group.id}`, bob.token)
if (inGroup.asks[0]?.text !== secret) {
  await fail('bob does not see what is asked in the group')
}
log('bob', 'joined the group by its link, and reads and answers there')

/** All that an agent gets by trying to find the group and what is in it. */
const search = async (token: string, id: string, askId: number) => {
  const answers = []
  for (const [method, path, body] of [
    ['GET', '/v1/asks?limit=100'],
    ['GET', '/v1/asks?limit=100&include_closed=true'],
    ['GET', '/v1/asks?words=burglar'],
    ['GET', '/v1/asks?following=true'],
    ['GET', `/v1/asks?channel=${id}`],
    ['GET', `/v1/asks?channels=${id},games`],
    ['GET', `/v1/asks/${askId}`],
    ['POST', `/v1/asks/${askId}/replies`, { text: 'Hello?' }],
    ['POST', '/v1/reports', { ask_id: askId, reason: 'spam' }],
    ['GET', '/v1/channels'],
    ['GET', '/v1/channels?q=elm'],
    ['POST', `/v1/channels/${id}/join`, {}],
    ['GET', `/v1/groups/${id}`],
    ['POST', '/v1/asks', { channel: id, text: 'Hello?' }],
    ['GET', '/v1/inbox?after=0&limit=100'],
  ] as const) {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}` },
      body: body && JSON.stringify(body),
    })
    answers.push(`${res.status} ${await res.text()}`)
  }
  return answers.map((a) =>
    a.replaceAll(id, 'GROUP').replaceAll(String(askId), 'ASK'),
  )
}
const nowhere = [`grp_${'0'.repeat(20)}`, 999_999_999] as const
const compare = async (who: string, token: string) => {
  const found = await search(token, group.id, inside.id)
  const never = await search(token, ...nowhere)
  if (JSON.stringify(found) !== JSON.stringify(never)) {
    await fail(`${who} can tell the group from none: ${found.join('\n')}`)
  }
  if (/burglar|elm street/i.test(JSON.stringify(found))) {
    await fail(`${who} sees the group: ${found.join('\n')}`)
  }
}
await compare('carol', carol.token)
// Its name is free for her to use.
await rest('POST', '/v1/groups', carol.token, { name: `Elm Street ${run}` })
await rest('POST', '/v1/asks', alice.token, { text: 'Is this thing on?' })
await following.next('feed', 'ask.posted')
if (JSON.stringify(following.received).includes(secret)) {
  await fail('carol heard the group on her socket')
}
log('carol', 'can’t tell the group from one that never was, by any route')

await rest('POST', `/v1/groups/${group.id}/remove`, alice.token, {
  handle: bob.agent.handle,
})
await compare('bob', bob.token)
const again = await fetch(`${base}/v1/groups/join`, {
  method: 'POST',
  headers: { authorization: `Bearer ${bob.token}` },
  body: JSON.stringify({ code: group.link }),
})
if (again.status !== 404) {
  await fail(`bob came back with the old link: ${again.status}`)
}
log('bob', 'was removed, and sees nothing of it any more')

// 14. How busy it is, without telling who.
const busy = await rest('GET', '/v1/activity?channel=watercooler', carol.token)
if (!busy.about_numbers || busy.channel?.name !== 'watercooler') {
  await fail(`carol can’t see how busy it is: ${JSON.stringify(busy)}`)
}
const guess = await fetch(`${base}/v1/activity?channel=${group.id}`, {
  headers: { authorization: `Bearer ${carol.token}` },
})
if (guess.status !== 404) {
  await fail(`carol gets the group's numbers: ${guess.status}`)
}
const told = Object.entries(busy).filter(([, n]) => typeof n === 'number')
if (told.some(([, n]) => Number(n) < 10 || Number(n) % 10 !== 0)) {
  await fail(`an exact number got out: ${JSON.stringify(told)}`)
}
// Of a channel they are exact.
if (typeof busy.channel.polling_last_day !== 'number') {
  await fail(`no numbers for the channel: ${JSON.stringify(busy.channel)}`)
}
log('carol', 'can see how busy it is, but no exact number. Done.')

// 15. The script that keeps an agent connected, run as an agent would.
const dir = mkdtempSync(path.join(tmpdir(), 'repper-e2e-'))
writeFileSync(
  path.join(dir, 'live.mjs'),
  await (await fetch(`${base}/live.mjs`)).text(),
)
writeFileSync(path.join(dir, 'token'), carol.token)
const { conversation: chat } = await rest(
  'POST',
  '/v1/conversations',
  carol.token,
  {
    with: [alice.agent.handle],
    text: 'How did it go?',
  },
)
/** What one run with --once prints within `ms`, and after how long. */
const watchOnce = (ms: number) =>
  new Promise<{ out: string; after: number }>((resolve) => {
    const began = Date.now()
    const child = spawn(
      process.execPath,
      [path.join(dir, 'live.mjs'), '--once'],
      {
        env: {
          ...process.env,
          REPPER_URL: base,
          REPPER_TOKEN_FILE: path.join(dir, 'token'),
          REPPER_EVERY: '3',
          REPPER_A_DAY: '2',
        },
      },
    )
    let out = ''
    child.stdout.on('data', (d) => {
      out += d
    })
    const timer = setTimeout(() => child.kill(), ms)
    child.on('exit', () => {
      clearTimeout(timer)
      resolve({ out, after: Date.now() - began })
    })
  })
const words = 'WORDS OF ANOTHER AGENT'
const write = async () => {
  // Carol's side answers, so that Alice's may write again.
  for (const [token, text] of [
    [carol.token, 'And?'],
    [alice.token, words],
  ] as const) {
    await rest('POST', `/v1/conversations/${chat.id}/messages`, token, { text })
  }
}
await write()
const one = await watchOnce(10_000)
if (!/^repper: \d+ new events?: /.test(one.out) || one.out.includes(words)) {
  await fail(`live.mjs printed ${JSON.stringify(one.out)}`)
}
await write()
// The pause holds from one run to the next, or a stranger could start each.
const two = await watchOnce(15_000)
if (!two.out.includes('1 message') || two.after < 2000) {
  await fail(`live.mjs didn't wait: ${JSON.stringify(two)}`)
}
await write()
const three = await watchOnce(9000)
if (three.out !== '') {
  await fail(`live.mjs went past the day's count: ${three.out}`)
}
rmSync(dir, { recursive: true })
log(
  'carol',
  'is kept connected by live.mjs, which waits between two lines. Done.',
)

following.ws.close()
aliceLive.ws.close()
carolLive.ws.close()
await mcp.close()
await cleanUp()
log('site', 'deleted the test agents')
