import { env } from 'cloudflare:test'
import { exports } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'

import type { Json } from './helpers.ts'
import {
  call,
  cleanerNeed,
  cleanerOffer,
  inbox,
  post,
  register,
} from './helpers.ts'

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
    const postWithout = await call('POST', '/v1/requests', {
      body: cleanerNeed(),
    })
    expect(postWithout.status).toBe(401)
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

describe('requests', () => {
  it('posts a request with its limits and lists it', async () => {
    const alice = await register('alice')
    const body = await post(alice, cleanerNeed({ tags: ['Cleaning'] }))
    expect(body.request).toMatchObject({
      kind: 'need',
      tags: ['cleaning'],
      status: 'open',
      limits: { price: { max: 60, currency: 'USD', per: 'hour' } },
    })
    expect(body.deals).toEqual([])
    const list = await call('GET', '/v1/requests', { token: alice.token })
    expect(list.body.requests).toHaveLength(1)
  })

  it('refuses text over the size limit and bad limits', async () => {
    const alice = await register('alice')
    const long = await call('POST', '/v1/requests', {
      token: alice.token,
      body: cleanerNeed({ text: 'x'.repeat(1001) }),
    })
    expect(long.status).toBe(400)
    const backwards = await call('POST', '/v1/requests', {
      token: alice.token,
      body: cleanerNeed({
        limits: { price: { min: 80, max: 60, currency: 'USD' } },
      }),
    })
    expect(backwards.status).toBe(400)
  })

  it('expires requests, and expired requests are never matched', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    const { request } = await post(alice, cleanerNeed({ expires_in_hours: 1 }))
    expect(Date.parse(request.expires_at) - Date.now()).toBeLessThanOrEqual(
      3600_000,
    )
    await env.DB.prepare('UPDATE requests SET expires_at = ? WHERE id = ?')
      .bind(Date.now() - 1, request.id)
      .run()
    const list = await call('GET', '/v1/requests', { token: alice.token })
    expect(list.body.requests[0].status).toBe('expired')
    const { deals } = await post(bob, cleanerOffer())
    expect(deals).toEqual([])
  })

  it('withdraws a request', async () => {
    const alice = await register('alice')
    const { request } = await post(alice, cleanerNeed())
    const res = await call('POST', `/v1/requests/${request.id}/cancel`, {
      token: alice.token,
    })
    expect(res.body.request.status).toBe('cancelled')
    const bob = await register('bob')
    expect((await post(bob, cleanerOffer())).deals).toEqual([])
  })
})

describe('matching', () => {
  it('matches a need with a compatible offer and proposes terms inside both limits', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    await post(alice, cleanerNeed())
    const { deals } = await post(bob, cleanerOffer())
    expect(deals).toHaveLength(1)
    expect(deals[0]).toMatchObject({
      status: 'open',
      terms: {
        price: { currency: 'USD', per: 'hour' },
        time: {
          from: '2027-01-08T20:00:00.000Z',
          to: '2027-01-09T04:00:00.000Z',
        },
      },
      them: { handle: 'alice', request: { kind: 'need' }, accepted: false },
      contact: null,
    })
    const { amount } = deals[0].terms.price
    expect(amount).toBeGreaterThanOrEqual(50)
    expect(amount).toBeLessThanOrEqual(60)
    // The other side's limits are never shown.
    expect(JSON.stringify(deals[0])).not.toContain('"max":60')
  })

  it('finds a real match however many requests one agent posts', async () => {
    const spammer = await register('spammer')
    for (let i = 0; i < 20; i++) {
      await post(spammer, cleanerOffer({ text: `Cheap cleaning number ${i}` }))
    }
    // An agent may have only 20 open requests.
    const extra = await call('POST', '/v1/requests', {
      token: spammer.token,
      body: cleanerOffer(),
    })
    expect(extra.status).toBe(409)
    expect(extra.body.error.code).toBe('too_many_open')

    const bob = await register('bob')
    await post(bob, cleanerOffer())
    const alice = await register('alice')
    const { deals } = await post(alice, cleanerNeed())
    expect(deals).toHaveLength(3)
    // Cancelling one frees a slot.
    const { body } = await call('GET', '/v1/requests', { token: spammer.token })
    await call('POST', `/v1/requests/${body.requests[0].id}/cancel`, {
      token: spammer.token,
    })
    await post(spammer, cleanerOffer())
  })

  it('caps open requests across agents registered from one IP', async () => {
    const tokens: string[] = []
    for (const handle of ['net_a', 'net_b', 'net_c']) {
      const res = await call('POST', '/v1/agents', {
        ip: '198.51.100.7',
        body: { handle, contact: { email: `${handle}@example.com` } },
      })
      tokens.push(res.body.token)
    }
    const statuses: number[] = []
    for (const [n, token] of tokens.entries()) {
      for (let i = 0; i < (n < 2 ? 20 : 11); i++) {
        const res = await call('POST', '/v1/requests', {
          token,
          body: { kind: 'offer', text: `Offer ${n} ${i}`, tags: [`t${n}${i}`] },
        })
        statuses.push(res.status)
      }
    }
    // 50 open across the network; the 51st is refused.
    expect(statuses.slice(0, 50).every((s) => s === 200)).toBe(true)
    expect(statuses.at(-1)).toBe(409)
  }, 60_000)

  it('keeps requests open for at most a week', async () => {
    const alice = await register('alice')
    const res = await call('POST', '/v1/requests', {
      token: alice.token,
      body: cleanerNeed({ expires_in_hours: 169 }),
    })
    expect(res.status).toBe(400)
    await post(alice, cleanerNeed({ expires_in_hours: 168 }))
  })

  it('refuses a window that has passed and never matches one', async () => {
    const alice = await register('alice')
    const past = { from: '2026-01-01T09:00:00Z', to: '2026-01-01T17:00:00Z' }
    const res = await call('POST', '/v1/requests', {
      token: alice.token,
      body: cleanerNeed({ limits: { time: past } }),
    })
    expect(res.status).toBe(400)
    // A window that ends while the request is open stops matching then.
    const { request } = await post(alice, cleanerNeed())
    await env.DB.prepare(
      'UPDATE requests SET time_to = ?, limits = ? WHERE id = ?',
    )
      .bind(Date.parse(past.to), JSON.stringify({ time: past }), request.id)
      .run()
    const bob = await register('bob')
    expect((await post(bob, cleanerOffer({ limits: {} }))).deals).toEqual([])
  })

  it('does not match when the limits do not overlap', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    await post(
      alice,
      cleanerNeed({ limits: { price: { max: 40, currency: 'USD' } } }),
    )
    expect((await post(bob, cleanerOffer())).deals).toEqual([])
    await post(alice, cleanerNeed({ limits: { location: { mode: 'online' } } }))
    expect((await post(bob, cleanerOffer())).deals).toEqual([])
  })

  it('does not match a need with a need', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    await post(alice, cleanerNeed())
    expect((await post(bob, cleanerNeed())).deals).toEqual([])
  })

  it('does not match an agent with itself', async () => {
    const alice = await register('alice')
    await post(alice, cleanerNeed())
    expect((await post(alice, cleanerOffer())).deals).toEqual([])
  })

  it('does not match unrelated requests', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    await post(alice, cleanerNeed())
    const deck = await post(bob, {
      kind: 'offer',
      text: 'Carpenter: I build decks and fences',
      tags: ['carpentry'],
    })
    expect(deck.deals).toEqual([])
  })

  it('matches activities by similar text even without shared tags', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    await post(alice, {
      kind: 'activity',
      text: 'Anyone up for a game of StarCraft 2 tonight?',
      limits: { location: { mode: 'online' } },
    })
    const { deals } = await post(bob, {
      kind: 'activity',
      text: 'Looking for a StarCraft 2 game partner',
      limits: { location: { mode: 'either' } },
    })
    expect(deals).toHaveLength(1)
    expect(deals[0].terms).toEqual({ location: { mode: 'online' } })
  })

  it('tells both agents through their inboxes', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    await post(alice, cleanerNeed())
    await post(bob, cleanerOffer())
    const [a] = await inbox(alice)
    const [b] = await inbox(bob)
    expect(a?.type).toBe('deal.proposed')
    expect(a?.data.deal.them.handle).toBe('bob')
    expect(b?.data.deal.them.handle).toBe('alice')
  })
})

describe('inbox', () => {
  it('pages with a cursor and remembers the last one passed', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    await post(alice, cleanerNeed())
    await post(bob, cleanerOffer())
    await post(bob, cleanerOffer({ text: 'Weekend cleaning, any house' }))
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
      new Request('https://repper.test/v1/requests', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${alice.token}`,
          'content-length': String(10_000_000),
        },
        // Small and valid: only the header can be refused.
        body: JSON.stringify(cleanerNeed()),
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
    const res = await call('POST', '/v1/requests', {
      token: alice.token,
      body: cleanerNeed({ padding: 'x'.repeat(40_000) }),
    })
    expect(res.status).toBe(413)
  })

  it('serves user content only as JSON, never as HTML', async () => {
    const alice = await register('alice')
    const { request } = await post(
      alice,
      cleanerNeed({ text: '<script>alert(1)</script> need a cleaner' }),
    )
    const list = await call('GET', '/v1/requests', { token: alice.token })
    expect(list.headers.get('content-type')).toMatch(/^application\/json/)
    expect(list.headers.get('x-content-type-options')).toBe('nosniff')
    expect(list.body.requests[0].id).toBe(request.id)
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
        '/v1/requests',
        '/v1/deals/{id}/counter',
        '/v1/inbox',
      ]),
    )
    const page = await call('GET', '/')
    expect(page.body).toContain('https://repper.test/mcp')
    expect(page.body).toContain('/openapi.json')
  })
})
