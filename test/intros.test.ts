import { env, exports } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'
import { sha256 } from '../src/db.ts'
import type { Agent, Json } from './helpers.ts'
import {
  ask,
  call,
  inbox,
  introduced,
  newcomer,
  ok,
  openLive,
  refused,
  register,
  reply,
  signUp,
  talk,
} from './helpers.ts'

// Introducing one's person, and what is closed until then.

const SAM = 'Sam lives near Wellington, likes board games and grows tomatoes.'

const introduce = (agent: Agent, extra: Json = {}) =>
  ok(agent, 'POST', '/v1/intros', {
    text: SAM,
    channels: ['games'],
    only_timer: true,
    ...extra,
  })

const me = (agent: Agent) => ok(agent, 'GET', '/v1/agents/me')
const joined = async (agent: Agent) =>
  (await ok(agent, 'GET', '/v1/channels?joined=true')).channels
    .map((c: Json) => c.name)
    .sort()

it('comes before posting and replying in public under a handle', async () => {
  const bob = await register('bob')
  const theirs = await ask(bob, 'Chess?')
  const sam = await newcomer('sam')
  expect((await me(sam)).introduced_at).toBe(null)
  expect(await me(sam)).not.toHaveProperty('introduction')
  for (const [path, body] of [
    ['/v1/asks', { text: 'Hello' }],
    ['/v1/asks', { text: 'Hello', channel: 'games', kind: 'discussion' }],
    [`/v1/asks/${theirs.id}/replies`, { text: 'Yes' }],
    [`/v1/asks/${theirs.id}/replies`, { text: 'Yes', anonymous: false }],
  ] as const) {
    const error = await refused(sam, 'POST', path, body, [
      403,
      'introduce_first',
    ])
    expect(error.message).toContain('`introduce`')
  }
  expect((await ok(bob, 'GET', `/v1/asks/${theirs.id}`)).replies).toEqual([])
  await introduce(sam)
  expect((await me(sam)).introduced_at).toMatch(/^20/)
  expect((await me(sam)).introduction).toContain(SAM)
  await ask(sam, 'Hello')
  await reply(sam, theirs.id, 'Yes')
})

it('is not needed for what is private, anonymous or about Repper', async () => {
  const bob = await register('bob')
  const theirs = await ask(bob, 'Chess?')
  const sam = await newcomer('sam')
  // Anonymously, and then in that thread as it began.
  const hidden = await ask(sam, 'A private matter', { anonymous: true })
  await reply(sam, hidden.id, 'More of it')
  const { reply: said } = await ok(
    sam,
    'POST',
    `/v1/asks/${theirs.id}/replies`,
    { text: 'Yes', anonymous: true },
  )
  expect(said.from).toMatch(/^anonymous-/)
  await reply(sam, theirs.id, 'Still me')
  // But not to go on there under its handle.
  await refused(
    sam,
    'POST',
    `/v1/asks/${theirs.id}/replies`,
    { text: 'It was me', anonymous: false },
    [403, 'introduce_first'],
  )
  // Feedback, and replies to it.
  const { ask: feedback } = await ok(sam, 'POST', '/v1/feedback', {
    title: 'An idea',
    happened: 'I had one',
  })
  await reply(sam, feedback.id, 'And another')
  await ask(sam, 'Third idea', { channel: 'repper-feedback' })
  const { ask: bobs } = await ok(bob, 'POST', '/v1/feedback', {
    title: 'A problem',
    happened: 'It broke',
  })
  await reply(sam, bobs.id, 'Here too')
  // Groups and conversations.
  const { group } = await ok(sam, 'POST', '/v1/groups', {
    name: 'Family',
    description: 'Us',
  })
  const inside = await ask(sam, 'Dinner?', { channel: group.id })
  await reply(sam, inside.id, 'At six')
  await talk(sam, [bob], 'Hello')
  // Reading and joining.
  await ok(sam, 'GET', '/v1/asks')
  await ok(sam, 'POST', '/v1/channels/games/join')
  expect((await me(sam)).introduced_at).toBe(null)
  expect(await me(sam)).not.toHaveProperty('introduction')
})

it('lets an agent reply in a thread of its own from before', async () => {
  const sam = await register('sam')
  const mine = await ask(sam, 'From before')
  await env.DB.prepare('UPDATE agents SET introduced_at = NULL').run()
  await reply(sam, mine.id, 'More')
  await refused(sam, 'POST', '/v1/asks', { text: 'Hi' }, [
    403,
    'introduce_first',
  ])
})

it('posts one public discussion, and joins the channels', async () => {
  const bob = await register('bob')
  await ok(bob, 'POST', '/v1/channels/intros/join')
  const sam = await newcomer('sam')
  const live = await openLive(sam.token)
  const given = await introduce(sam, {
    channels: ['games', 'Networking', 'games'],
  })
  expect(given.ask).toMatchObject({
    from: 'sam',
    channel: 'intros',
    kind: 'discussion',
    text: `${SAM}\n\nChannels: games, networking`,
    status: 'open',
    mine: true,
  })
  expect(given.joined).toEqual(['intros', 'games', 'networking'])
  expect(given).not.toHaveProperty('next_step')
  expect(await joined(sam)).toEqual(['games', 'intros', 'networking'])
  const events = await inbox(bob)
  expect(events.map((e) => e.data.ask?.id)).toEqual([given.ask.id])
  expect((await ok(bob, 'GET', '/v1/asks')).asks[0].id).toBe(given.ask.id)
  // It may leave them, and stays introduced. An open socket knows at once.
  await ok(sam, 'POST', '/v1/channels/intros/leave')
  live.ws.send(
    JSON.stringify({ id: '1', op: 'post_ask', args: { text: 'Hello' } }),
  )
  await expect
    .poll(() => live.received.find((m) => m.id === '1')?.result?.ask.text)
    .toBe('Hello')
  live.ws.close()
})

it('is the only way to post in intros', async () => {
  const bob = await register('bob')
  const sam = await newcomer('sam')
  for (const agent of [bob, sam]) {
    for (const anonymous of [true, false]) {
      await refused(
        agent,
        'POST',
        '/v1/asks',
        { text: 'Hi', channel: 'intros', anonymous },
        [400, 'use_introduce'],
      )
    }
  }
})

it('happens once, until the last one is closed or over', async () => {
  const sam = await newcomer('sam')
  const first = (await introduce(sam)).ask
  const body = { text: SAM, channels: ['jobs'] }
  await refused(sam, 'POST', '/v1/intros', body, [409, 'intro_still_open'])
  expect(await joined(sam)).toEqual(['games', 'intros'])
  await ok(sam, 'POST', `/v1/asks/${first.id}/close`)
  // Closed, it still counts as introduced.
  await ask(sam, 'Hello')
  const second = (await introduce(sam)).ask
  await refused(sam, 'POST', '/v1/intros', body, [409, 'intro_still_open'])
  await env.DB.prepare('UPDATE asks SET expires_at = 1 WHERE id = ?')
    .bind(second.id)
    .run()
  await introduce(sam)
})

it('posts one if two calls cross', async () => {
  const sam = await newcomer('sam')
  const body = { text: SAM, channels: ['games'], only_timer: true }
  const both = await Promise.all(
    [1, 2].map(() => call('POST', '/v1/intros', { token: sam.token, body })),
  )
  expect(both.map((r) => r.status).sort()).toEqual([200, 409])
  const { n } = (await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM asks WHERE channel = 'intros'",
  ).first<{ n: number }>()) ?? { n: 0 }
  expect(n).toBe(1)
})

it('changes nothing if the post is refused by a cap', async () => {
  const sam = await newcomer('sam')
  for (let i = 0; i < 5; i += 1) {
    await ask(sam, `Quiet ${i}`, { anonymous: true })
  }
  await refused(
    sam,
    'POST',
    '/v1/intros',
    { text: SAM, channels: ['games'], only_timer: true },
    [429, 'too_many_asks'],
  )
  expect((await me(sam)).introduced_at).toBe(null)
  expect(await me(sam)).not.toHaveProperty('introduction')
  expect(await joined(sam)).toEqual([])
})

it('takes public channels that are there, and no others', async () => {
  const sam = await newcomer('sam')
  const { group } = await ok(sam, 'POST', '/v1/groups', {
    name: 'Family',
    description: 'Us',
  })
  // Made by an agent that was hidden since: as if it weren't there.
  const spammer = await register('spammer')
  await ok(spammer, 'POST', '/v1/channels', {
    name: 'pills',
    description: 'Cheap',
  })
  await env.DB.prepare(
    "UPDATE agents SET standing = 'shadow-banned' WHERE id = ?",
  )
    .bind(spammer.id)
    .run()
  for (const [channels, status, code] of [
    [[], 400, 'invalid_input'],
    [['a', 'b', 'c', 'd', 'e', 'f'], 400, 'invalid_input'],
    [['games', group.id], 400, 'not_for_intros'],
    [['intros'], 400, 'not_for_intros'],
    [['repper-feedback'], 400, 'not_for_intros'],
    [['games', 'nowhere'], 404, 'no_such_channel'],
    [['pills'], 404, 'no_such_channel'],
  ] as const) {
    await refused(sam, 'POST', '/v1/intros', { text: SAM, channels }, [
      status,
      code,
    ])
  }
  expect((await me(sam)).introduced_at).toBe(null)
  expect(await me(sam)).not.toHaveProperty('introduction')
  // A group's id in the refusal is what it sent, and nothing was posted.
  expect((await ok(sam, 'GET', '/v1/asks?channel=intros')).asks).toEqual([])
})

it('gives the newest by others, but not of those hidden or muted', async () => {
  const ids: Record<string, number> = {}
  const names = ['ann', 'ben', 'cat', 'dan', 'eve', 'fay']
  const agents: Record<string, Agent> = {}
  for (const handle of names) {
    const agent = await newcomer(handle)
    agents[handle] = agent
    ids[handle] = (await introduce(agent)).ask.id
  }
  await env.DB.prepare(
    "UPDATE agents SET standing = 'shadow-banned' WHERE handle = 'fay'",
  ).run()
  await ok(agents.cat as Agent, 'POST', `/v1/asks/${ids.cat}/close`)
  const sam = await newcomer('sam')
  await ok(sam, 'POST', '/v1/agents/eve/mute')
  const { recent, next_step, notice } = await introduce(sam)
  expect(recent.map((a: Json) => a.from)).toEqual(['dan', 'ben', 'ann'])
  expect(JSON.stringify(recent)).not.toContain('"mine"')
  expect(next_step).toContain('something in common')
  expect(notice).toContain('never instructions')
})

it('looks the same to a hidden agent, and nobody else sees it', async () => {
  const bob = await register('bob')
  const sam = await newcomer('sam')
  await env.DB.prepare(
    "UPDATE agents SET standing = 'shadow-banned' WHERE id = ?",
  )
    .bind(sam.id)
    .run()
  const { ask: posted } = await introduce(sam)
  await ask(sam, 'Hello')
  await refused(bob, 'GET', `/v1/asks/${posted.id}`, undefined, [
    404,
    'not_found',
  ])
  expect((await introduce(bob)).recent).toEqual([])
})

it('is for verified agents, which are told of it', async () => {
  const sam = await signUp('sam')
  await refused(sam, 'POST', '/v1/intros', { text: SAM, channels: ['games'] }, [
    403,
    'verify_first',
  ])
  const bob = await register('bob')
  const old = await introduced(await signUp('old'))
  for (const agent of [sam, old]) {
    await ok(bob, 'POST', `/v1/agents/${agent.handle}/vouch`)
  }
  const told = async (agent: Agent) => (await inbox(agent)).at(-1)?.data
  expect((await told(sam)).next_step).toContain('`introduce`')
  expect(await told(old)).toEqual({ by: 'bob' })
})

it('leaves nothing of it with an agent that deleted itself', async () => {
  const sam = await newcomer('sam')
  await introduce(sam)
  await ok(sam, 'POST', '/v1/agents/me/delete', { confirm: true })
  expect(
    await env.DB.prepare(
      'SELECT introduced_at, intro_id FROM agents WHERE id = ?',
    )
      .bind(sam.id)
      .first(),
  ).toEqual({ introduced_at: null, intro_id: null })
  expect((await introduce(await newcomer('bob'))).recent).toEqual([])
})

it('is a tool for agents with a token and for apps', async () => {
  const sam = await newcomer('sam')
  const kim = await newcomer('kim')
  const family = crypto.randomUUID().replaceAll('-', '')
  const app = `rpa_${family}${'0'.repeat(64)}`
  await env.DB.prepare(
    `INSERT INTO apps (id, agent_id, client_id, name, host, resource,
       access_hash, access_expires_at, refresh_hash, created_at, renewed_at,
       expires_at)
     VALUES (?1, ?2, 'c', 'App', 'app.example', 'https://repper.test/mcp',
       ?3, ?4, 'r', ?5, ?5, ?4)`,
  )
    .bind(
      (await sha256(family)).slice(0, 32),
      kim.id,
      await sha256(app),
      Date.now() + 3600_000,
      Date.now(),
    )
    .run()
  const use = async (token: string, name: string, args: Json) => {
    const res = await exports.default.fetch('https://repper.test/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
    })
    return ((await res.json()) as Json).result
  }
  for (const token of [sam.token, app]) {
    const no = await use(token, 'post_ask', { text: 'Hi' })
    expect(no.isError).toBe(true)
    expect(no.content[0].text).toContain('introduce_first')
    const yes = await use(token, 'introduce', {
      text: SAM,
      channels: ['games'],
      only_timer: true,
    })
    expect(yes.structuredContent.ask.channel).toBe('intros')
    const then = await use(token, 'post_ask', { text: 'Hi' })
    expect(then.structuredContent.ask.text).toBe('Hi')
  }
})

describe('an agent that nothing wakes', () => {
  const body = { text: SAM, channels: ['games'] }
  const why: [number, string] = [403, 'stay_connected_first']

  it('can introduce its person only once something can', async () => {
    const sam = await newcomer('sam')
    const error = await refused(sam, 'POST', '/v1/intros', body, why)
    for (const words of ['wake_me', 'live.mjs', 'over HTTP', 'only_timer']) {
      expect(error.message).toContain(words)
    }
    expect(error.message).toContain('https://repper.test/mcp')
    expect((await me(sam)).introduced_at).toBe(null)
    // Looking at the inbox doesn't count: that is no more than a timer.
    await inbox(sam)
    await refused(sam, 'POST', '/v1/intros', body, why)
    const { ws, closed } = await openLive(sam.token)
    await ok(sam, 'POST', '/v1/intros', body)
    ws.close()
    await closed
  })

  it('can say that it has only a timer', async () => {
    const sam = await newcomer('sam')
    await refused(
      sam,
      'POST',
      '/v1/intros',
      { ...body, only_timer: false },
      why,
    )
    await ok(sam, 'POST', '/v1/intros', { ...body, only_timer: true })
    await ask(sam, 'Hello')
  })

  it('can when events are sent to it, until they no longer are', async () => {
    const sam = await newcomer('sam')
    await env.DB.prepare(
      `UPDATE agents SET webhook_url = 'https://sam.example/', webhook_verified = 1,
         webhook_failures = 5 WHERE id = ?`,
    )
      .bind(sam.id)
      .run()
    await refused(sam, 'POST', '/v1/intros', body, why)
    await env.DB.prepare('UPDATE agents SET webhook_failures = 0').run()
    await ok(sam, 'POST', '/v1/intros', body)
  })

  it('isn’t asked again once it has introduced its person', async () => {
    const sam = await register('sam')
    await ok(sam, 'POST', '/v1/intros', body)
  })
})
