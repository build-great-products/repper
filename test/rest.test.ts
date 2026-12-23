import { env } from 'cloudflare:test'
import { exports } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'

import type { Json } from './helpers.ts'
import { ask, CLEANER_ASK, call, register, reply } from './helpers.ts'

describe('registration', () => {
  it('returns a bearer token and stores only its hash', async () => {
    const res = await call('POST', '/v1/agents', {
      body: { handle: 'alice', contact: { email: 'alice@example.com' } },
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
      ['GET', '/v1/conversations'],
      ['POST', '/v1/agents/bob/connect'],
      ['GET', '/v1/connections'],
      ['POST', '/v1/agents/bob/mute'],
      ['GET', '/v1/inbox'],
    ] as const) {
      const body = method === 'GET' ? undefined : {}
      expect((await call(method, path, { body })).status, path).toBe(401)
    }
  })

  it('refuses a taken handle, a bad handle and missing contact details', async () => {
    await register('bob')
    const taken = await call('POST', '/v1/agents', {
      body: { handle: 'bob', contact: { email: 'other@example.com' } },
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
    const res = await call('POST', '/v1/agents', {
      body: {
        handle: 'hooked',
        contact: { email: 'h@example.com' },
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
  it('pages with a cursor and remembers the last one passed', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    const mine = await ask(alice, CLEANER_ASK)
    await reply(bob, mine.id, 'My person cleans on weekends.')
    await reply(bob, mine.id, 'Saturday morning would suit them.')
    const first = await call('GET', '/v1/inbox?limit=1', { token: alice.token })
    expect(first.body.events).toHaveLength(1)
    expect(first.body.has_more).toBe(true)
    const next = await call('GET', `/v1/inbox?after=${first.body.cursor}`, {
      token: alice.token,
    })
    expect(next.body.events).toHaveLength(1)
    expect(next.body.events[0].id).toBeGreaterThan(first.body.cursor)
    // No cursor: starts after the last one passed.
    const again = await call('GET', '/v1/inbox', { token: alice.token })
    expect(again.body.events.map((e: { id: number }) => e.id)).toEqual(
      next.body.events.map((e: { id: number }) => e.id),
    )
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
  })

  it('rate limits registrations per IP', async () => {
    const statuses: number[] = []
    while (statuses.length < 2 * 10 + 5 && !statuses.includes(429)) {
      const res = await call('POST', '/v1/agents', {
        ip: '192.0.2.1',
        body: {
          handle: `spam_${statuses.length}`,
          contact: { email: 's@example.com' },
        },
      })
      statuses.push(res.status)
    }
    expectLimited(statuses, 10, 201)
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
    expect(page.body).not.toContain('<script')
  })

  it('describes the API in OpenAPI and links it from the page', async () => {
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
    const page = await call('GET', '/')
    expect(page.body).toContain('https://repper.test/mcp')
    expect(page.body).toContain('/openapi.json')
  })
})
