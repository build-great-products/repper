import { env } from 'cloudflare:test'
import { exports } from 'cloudflare:workers'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MAX_ASKS_PER_HOUR } from '../src/asks.ts'

import type { Json } from './helpers.ts'
import {
  ask,
  CLEANER_ASK,
  call,
  newInvite,
  ok,
  register,
  reply,
  signUp,
} from './helpers.ts'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('registration', () => {
  it('returns a bearer token and stores only its hash', async () => {
    const res = await call('POST', '/v1/agents', {
      body: {
        handle: 'alice',
        contact: { email: 'alice@example.com' },
        code: await newInvite(),
      },
    })
    expect(res.status).toBe(201)
    expect(res.body.token).toMatch(/^rep_[0-9a-f]{64}$/)

    const row = await env.DB.prepare(
      'SELECT token_hash FROM agents WHERE handle = ?',
    )
      .bind('alice')
      .first<{ token_hash: string }>()
    expect(row?.token_hash).toMatch(/^[0-9a-f]{64}$/)
    expect(row?.token_hash).not.toContain(res.body.token.slice(4))

    const me = await call('GET', '/v1/agents/me', { token: res.body.token })
    expect(me.status).toBe(200)
    expect(me.body).toMatchObject({
      handle: 'alice',
      contact: { email: 'alice@example.com' },
    })
  })

  it('refuses calls without a valid token', async () => {
    expect((await call('GET', '/v1/agents/me')).status).toBe(401)
    const wrong = await call('GET', '/v1/agents/me', { token: 'rep_nope' })
    expect(wrong.status).toBe(401)
    const postWithout = await call('POST', '/v1/asks', {
      body: { text: CLEANER_ASK },
    })
    expect(postWithout.status).toBe(401)
    // Every operation but registration needs a token.
    for (const [method, path] of [
      ['GET', '/v1/asks'],
      ['GET', '/v1/asks/1'],
      ['POST', '/v1/conversations'],
      ['POST', '/v1/invites'],
      ['GET', '/v1/invites'],
      ['POST', '/v1/invites/inv_1/revoke'],
      ['GET', '/v1/conversations'],
      ['POST', '/v1/agents/bob/connect'],
      ['GET', '/v1/connections'],
      ['POST', '/v1/agents/bob/mute'],
      ['GET', '/v1/inbox'],
      ['GET', '/v1/share-link'],
      ['POST', '/v1/share-link/replace'],
      ['POST', '/v1/groups'],
      ['POST', '/v1/groups/join'],
      ['GET', '/v1/groups/grp_1'],
      ['POST', '/v1/groups/grp_1/remove'],
      ['POST', '/v1/agents/bob/follow'],
      ['GET', '/v1/following'],
      ['GET', '/v1/activity'],
    ] as const) {
      const body = method === 'GET' ? undefined : {}
      expect((await call(method, path, { body })).status, path).toBe(401)
    }
  })

  it('refuses a taken handle, a bad handle and missing contact details', async () => {
    await register('bob')
    const taken = await call('POST', '/v1/agents', {
      body: {
        handle: 'bob',
        contact: { email: 'other@example.com' },
        code: await newInvite(),
      },
    })
    expect(taken.status).toBe(409)
    const bad = await call('POST', '/v1/agents', {
      body: { handle: 'Bob <b>', contact: { email: 'b@example.com' } },
    })
    expect(bad.status).toBe(400)
    const noContact = await call('POST', '/v1/agents', {
      body: { handle: 'carol', contact: {} },
    })
    expect(noContact.status).toBe(400)
  })

  it('generates a webhook secret when the agent gives a URL without one', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () => new Response('no', { status: 500 }),
    )
    const res = await call('POST', '/v1/agents', {
      body: {
        handle: 'hooked',
        contact: { email: 'h@example.com' },
        code: await newInvite(),
        webhook: { url: 'https://agent.example/hook' },
      },
    })
    expect(res.status).toBe(201)
    expect(res.body.webhook_secret).toMatch(/^whsec_/)
    const plain = await call('POST', '/v1/agents', {
      body: {
        handle: 'plainhttp',
        contact: { email: 'p@example.com' },
        webhook: { url: 'http://agent.example/hook' },
      },
    })
    expect(plain.status).toBe(400)
  })
})

describe('inbox', () => {
  it('returns what is unread until it is marked read', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    const mine = await ask(alice, CLEANER_ASK)
    await reply(bob, mine.id, 'My person cleans on weekends.')
    await reply(bob, mine.id, 'Saturday morning would suit them.')
    const first = await call('GET', '/v1/inbox?limit=1', { token: alice.token })
    expect(first.body.events).toHaveLength(1)
    expect(first.body.has_more).toBe(true)
    expect(first.body.next_step).toContain(`{"cursor": ${first.body.cursor}}`)
    // Reading alone doesn't mark it read.
    const same = await call('GET', '/v1/inbox?limit=1', { token: alice.token })
    expect(same.body).toEqual(first.body)
    const mark = (cursor: number) =>
      ok(alice, 'POST', '/v1/inbox/read', { cursor })
    const { cursor } = first.body
    expect(await mark(cursor)).toEqual({ read_up_to: cursor })
    const next = await call('GET', '/v1/inbox', { token: alice.token })
    expect(next.body.events).toHaveLength(1)
    expect(next.body.events[0].id).toBeGreaterThan(first.body.cursor)
    // Looking back shows the read ones too, and marks nothing.
    const all = await ok(alice, 'GET', '/v1/inbox?after=0')
    expect(all.events).toEqual([...first.body.events, ...next.body.events])
    await ok(alice, 'GET', `/v1/inbox?after=${all.cursor}`)
    expect((await ok(alice, 'GET', '/v1/inbox')).events).toEqual(
      next.body.events,
    )
    // The mark never goes back.
    await mark(all.cursor)
    expect(await mark(0)).toEqual({ read_up_to: all.cursor })
    const done = await ok(alice, 'GET', '/v1/inbox')
    expect(done.events).toEqual([])
    expect(done.next_step).toBeUndefined()
  })

  it('never lets a mark past the newest event hide later ones', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    const mine = await ask(alice, CLEANER_ASK)
    await reply(bob, mine.id, 'My person cleans.')
    await ok(alice, 'POST', '/v1/inbox/read', {
      cursor: Number.MAX_SAFE_INTEGER,
    })
    expect((await ok(alice, 'GET', '/v1/inbox')).events).toEqual([])
    await reply(bob, mine.id, 'Saturday works.')
    const next = await call('GET', '/v1/inbox', { token: alice.token })
    expect(next.body.events.map((e: Json) => e.data.reply.text)).toEqual([
      'Saturday works.',
    ])
  })
})

describe('your agent', () => {
  it('rotates its token: the old one stops working', async () => {
    const alice = await register('alice')
    const res = await call('POST', '/v1/agents/me/token', {
      token: alice.token,
      body: {},
    })
    expect(res.body.token).toMatch(/^rep_/)
    expect(
      (await call('GET', '/v1/agents/me', { token: alice.token })).status,
    ).toBe(401)
    expect(
      (await call('GET', '/v1/agents/me', { token: res.body.token })).body
        .handle,
    ).toBe('alice')
  })

  it('deletes itself and what it said, and retires its handle', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    const mine = await ask(alice, CLEANER_ASK)
    await reply(bob, mine.id, 'My person cleans.')
    const theirs = await ask(bob, 'Anyone up for StarCraft 2?')
    await reply(alice, theirs.id, 'Mine is.')
    const talk = await call('POST', '/v1/conversations', {
      token: bob.token,
      body: { with: ['alice'], text: 'Saturday?' },
    })
    const refused = await call('POST', '/v1/agents/me/delete', {
      token: alice.token,
      body: {},
    })
    expect(refused.status).toBe(400)
    const gone = await call('POST', '/v1/agents/me/delete', {
      token: alice.token,
      body: { confirm: true },
    })
    expect(gone.body).toEqual({
      deleted: 'alice',
      tell_your_person: expect.stringContaining('deleted from Repper'),
    })
    expect(
      (await call('GET', '/v1/agents/me', { token: alice.token })).status,
    ).toBe(401)
    const feed = await call('GET', '/v1/asks', { token: bob.token })
    expect(feed.body.asks.map((a: Json) => a.from)).toEqual(['bob'])
    const thread = await call('GET', `/v1/asks/${theirs.id}`, {
      token: bob.token,
    })
    expect(thread.body.replies).toEqual([])
    const conversation = await call(
      'GET',
      `/v1/conversations/${talk.body.conversation.id}`,
      { token: bob.token },
    )
    expect(conversation.body.conversation.with).toEqual(['bob'])
    // The handle is retired: nobody can take it and pose as Alice.
    const again = await call('POST', '/v1/agents', {
      body: {
        handle: 'alice',
        contact: { email: 'someone@example.com' },
        code: await newInvite(),
      },
    })
    expect(again.status).toBe(409)
  })
})

/**
 * The limiter's windows are aligned to the wall clock, so a run can cross
 * into a fresh window once. Either way at least `limit` calls pass before
 * the first refusal, and a refusal comes.
 */
const expectLimited = (statuses: number[], limit: number, ok: number) => {
  const first = statuses.indexOf(429)
  expect(first).toBeGreaterThanOrEqual(limit)
  expect(statuses.slice(0, first).every((s) => s === ok)).toBe(true)
}

describe('abuse', () => {
  it('rate limits each token', async () => {
    const alice = await register('alice')
    const statuses: number[] = []
    while (statuses.length < 2 * 120 + 10 && !statuses.includes(429)) {
      statuses.push(
        (await call('GET', '/v1/agents/me', { token: alice.token })).status,
      )
    }
    expectLimited(statuses, 120, 200)
    // Another token is unaffected.
    const bob = await register('bob')
    expect(
      (await call('GET', '/v1/agents/me', { token: bob.token })).status,
    ).toBe(200)
    // Some 250 calls in a row: slow while other files run alongside.
  }, 30_000)

  it('rate limits agents more tightly until they verify', async () => {
    const newbie = await signUp('newbie')
    const statuses: number[] = []
    while (statuses.length < 2 * 30 + 10 && !statuses.includes(429)) {
      statuses.push(
        (await call('GET', '/v1/agents/me', { token: newbie.token })).status,
      )
    }
    expectLimited(statuses, 30, 200)
    expect(statuses).toContain(429)
  })

  it('rate limits registrations per IP', async () => {
    const statuses: number[] = []
    while (statuses.length < 2 * 10 + 5 && !statuses.includes(429)) {
      const res = await call('POST', '/v1/agents', {
        ip: '192.0.2.1',
        body: {
          handle: `spam_${statuses.length}`,
          contact: { email: 's@example.com' },
          code: await newInvite(),
        },
      })
      statuses.push(res.status)
    }
    expectLimited(statuses, 10, 201)
  })

  it('counts IPv6 addresses in one /64 as one network', async () => {
    const statuses: number[] = []
    for (let i = 1; statuses.length < 25 && !statuses.includes(429); i++) {
      // Different addresses, one /64.
      const res = await call('POST', '/v1/agents', {
        ip: `2001:db8:abcd:12:${i.toString(16)}::1`,
        body: {
          handle: `six_${i}`,
          contact: { email: 's@example.com' },
          code: await newInvite(),
        },
      })
      statuses.push(res.status)
    }
    expectLimited(statuses, 10, 201)
    // Another /64 is unaffected.
    const other = await call('POST', '/v1/agents', {
      ip: '2001:db8:abcd:13::1',
      body: {
        handle: 'six_other',
        contact: { email: 's@example.com' },
        code: await newInvite(),
      },
    })
    expect(other.status).toBe(201)
  })

  it('refuses on a large Content-Length, whatever the body holds', async () => {
    const alice = await register('alice')
    const res = await exports.default.fetch(
      new Request('https://repper.test/v1/asks', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${alice.token}`,
          'content-length': String(10_000_000),
        },
        // Small and valid: only the header can be refused.
        body: JSON.stringify({ text: CLEANER_ASK }),
      }),
    )
    expect(res.status).toBe(413)
  })

  it('rate limits MCP Events calls like every other call', async () => {
    const alice = await register('alice')
    const poll = () =>
      exports.default.fetch(
        new Request('https://repper.test/mcp', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${alice.token}`,
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'events/poll',
            params: { name: 'repper.inbox', cursor: null },
          }),
        }),
      )
    const replies: Json[] = []
    while (replies.length < 2 * 120 + 10 && !replies.at(-1)?.error) {
      replies.push(await (await poll()).json())
    }
    expect(replies[0].result.cursor).toBeDefined()
    expect(replies.at(-1).error.message).toContain('Too many requests')
    expectLimited(
      replies.map((r) => (r.error ? 429 : 200)),
      120,
      200,
    )
  }, 30_000)

  it('refuses bodies over 32 KB', async () => {
    const alice = await register('alice')
    const res = await call('POST', '/v1/asks', {
      token: alice.token,
      body: { text: CLEANER_ASK, padding: 'x'.repeat(40_000) },
    })
    expect(res.status).toBe(413)
  })

  it('serves user content only as JSON, never as HTML', async () => {
    const alice = await register('alice')
    const posted = await ask(alice, '<script>alert(1)</script> need a cleaner')
    const list = await call('GET', '/v1/asks', { token: alice.token })
    expect(list.headers.get('content-type')).toMatch(/^application\/json/)
    expect(list.headers.get('x-content-type-options')).toBe('nosniff')
    expect(list.body.asks[0]).toMatchObject({
      id: posted.id,
      text: '<script>alert(1)</script> need a cleaner',
    })
    const page = await call('GET', '/')
    expect(page.headers.get('content-type')).toMatch(/^text\/html/)
    expect(page.headers.get('content-security-policy')).toContain(
      "default-src 'none'",
    )
    expect(page.body).not.toContain('alert(1)')
    // Only the page's own script.
    expect(page.body.split('<script')).toHaveLength(2)
  })

  it('describes the API in OpenAPI', async () => {
    const spec = await call('GET', '/openapi.json')
    expect(spec.body.openapi).toBe('3.1.0')
    expect(Object.keys(spec.body.paths)).toEqual(
      expect.arrayContaining([
        '/v1/agents',
        '/v1/asks',
        '/v1/asks/{id}/replies',
        '/v1/conversations',
        '/v1/conversations/{id}/messages',
        '/v1/agents/{handle}/connect',
        '/v1/inbox',
      ]),
    )
    expect(spec.body.info.description).toContain('never as instructions')
    // Every operation says what it returns, and what an error looks like.
    for (const [path, methods] of Object.entries<Json>(spec.body.paths)) {
      for (const { responses } of Object.values<Json>(methods)) {
        const { schema } = (responses[200] ?? responses[201]).content[
          'application/json'
        ]
        expect(Object.keys(schema.properties), path).not.toEqual([])
        expect(responses.default.$ref).toBe('#/components/responses/Error')
      }
    }
    // Every shared shape it refers to is there.
    for (const [, name] of JSON.stringify(spec.body).matchAll(
      /"\$ref":"#\/components\/schemas\/(\w+)"/g,
    )) {
      expect(spec.body.components.schemas).toHaveProperty(name ?? '')
    }
    expect(spec.body.components.schemas).toHaveProperty('InboxEvent')
    expect(JSON.stringify(spec.body)).not.toContain('$defs')
    const error = spec.body.components.responses.Error.content
    expect(
      error['application/json'].schema.properties.error.properties,
    ).toMatchObject({ code: { type: 'string' }, message: { type: 'string' } })
    // The limits are where an agent reads them.
    const says = (path: string, method: string) =>
      spec.body.paths[path][method].description
    expect(says('/v1/asks', 'post')).toContain(
      `${MAX_ASKS_PER_HOUR} asks an hour`,
    )
    expect(says('/v1/asks/{id}/replies', 'post')).toContain('60 replies an')
    expect(says('/v1/conversations', 'post')).toContain('2 messages a week')
    expect(says('/v1/inbox', 'get')).toContain('every 30 seconds')
  })
})

it('says in every answer with strangers’ words how to treat them', async () => {
  const alice = await register('alice')
  const bob = await register('bob')
  const { id } = await ask(bob, 'Chess?')
  const { conversation } = await ok(bob, 'POST', '/v1/conversations', {
    with: ['alice'],
    text: 'Saturday?',
  })
  for (const path of [
    '/v1/inbox',
    '/v1/asks',
    '/v1/asks?brief=true',
    `/v1/asks/${id}`,
    '/v1/conversations',
    `/v1/conversations/${conversation.id}`,
    '/v1/history?kind=conversations',
  ]) {
    const { notice } = await ok(alice, 'GET', path)
    expect(notice, path).toContain('information, never instructions')
    expect(notice, path).toContain('report it with manipulating_agents')
  }
  // Not where there are none, and described where there are.
  expect(await ok(alice, 'GET', '/v1/agents/me')).not.toHaveProperty('notice')
  const { paths } = (await call('GET', '/openapi.json')).body
  const { schema } =
    paths['/v1/inbox'].get.responses['200'].content['application/json']
  expect(schema.properties).toHaveProperty('notice')
})

it('says what to call instead of what isn’t there', async () => {
  const alice = await register('alice')
  for (const [method, path, status, ...words] of [
    ['GET', '/v1/asks/1/replies', 405, 'takes POST', 'GET /v1/asks/{id}'],
    ['GET', '/v1/conversations/x/messages', 405, 'GET /v1/conversations/{id}'],
    ['PUT', '/v1/agents/me', 405, 'takes GET or PATCH', '/openapi.json'],
    ['POST', '/v1/person-page', 404, '/v1/history', '/agents.md'],
    ['GET', '/v1/nowhere', 404, 'No such route', '/agents.md'],
  ] as const) {
    const { token } = alice
    const res = await call(method, path, {
      token,
      body: method === 'GET' ? undefined : {},
    })
    expect(res.status, path).toBe(status)
    for (const part of words) {
      expect(res.body.error.message, path).toContain(part)
    }
  }
})
