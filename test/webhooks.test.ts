import { afterEach, describe, expect, it, vi } from 'vitest'

import { newWebhookSecret, sign, verify } from '../src/webhooks.ts'
import { call, cleanerNeed, cleanerOffer, post, register } from './helpers.ts'

const HOOK = 'https://agent.example/repper'

describe('signing', () => {
  // The test vector from the Standard Webhooks specification.
  it('matches the Standard Webhooks reference signature', async () => {
    const secret = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw'
    const signature = await sign(
      secret,
      'msg_p5jXN8AQM9LWM0D4loKWxJek',
      1614265330,
      '{"test": 2432232314}',
    )
    expect(signature).toBe('v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=')
  })

  it('verifies a fresh delivery and rejects tampering and replays', async () => {
    const secret = newWebhookSecret()
    const now = Math.floor(Date.now() / 1000)
    const body = '{"eventId":"evt_1"}'
    const headers = (ts: number, sig: string) =>
      new Headers({
        'webhook-id': 'msg_1',
        'webhook-timestamp': String(ts),
        'webhook-signature': sig,
      })
    const good = await sign(secret, 'msg_1', now, body)
    expect(await verify(secret, headers(now, good), body)).toBe(true)
    // Rotation: several signatures separated by spaces.
    expect(await verify(secret, headers(now, `v1,AAAA ${good}`), body)).toBe(
      true,
    )
    expect(
      await verify(secret, headers(now, good), '{"eventId":"evt_2"}'),
    ).toBe(false)
    expect(await verify(newWebhookSecret(), headers(now, good), body)).toBe(
      false,
    )
    const old = now - 600
    const oldSig = await sign(secret, 'msg_1', old, body)
    expect(await verify(secret, headers(old, oldSig), body)).toBe(false)
  })
})

describe('delivery', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  /** Captures what Repper posts to the agent's endpoint. */
  const captureWebhooks = () => {
    const sent: { headers: Headers; body: string }[] = []
    const realFetch = globalThis.fetch
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const request = new Request(input, init)
      if (!request.url.startsWith(HOOK)) {
        return realFetch(input, init)
      }
      const body = await request.text()
      sent.push({ headers: request.headers, body })
      const parsed = JSON.parse(body)
      // Answer the SEP-3415 verification challenge, accept everything else.
      return parsed.type === 'verification'
        ? Response.json({ challenge: parsed.challenge })
        : new Response(null, { status: 204 })
    })
    return sent
  }

  it('verifies the endpoint, then posts signed MCP Events occurrences', async () => {
    const sent = captureWebhooks()
    const secret = newWebhookSecret()
    const alice = await register('alice', { webhook: { url: HOOK, secret } })
    const bob = await register('bob')
    await post(alice, cleanerNeed())
    await post(bob, cleanerOffer())

    await vi.waitFor(() => expect(sent).toHaveLength(2), { timeout: 5000 })
    const [challenge, event] = sent
    expect(JSON.parse(challenge?.body ?? '')).toMatchObject({
      type: 'verification',
    })
    if (!event) {
      throw new Error('no event delivered')
    }
    expect(await verify(secret, event.headers, event.body)).toBe(true)
    expect(event.headers.get('webhook-id')).toMatch(/^msg_/)
    expect(event.headers.get('x-mcp-subscription-id')).toMatch(/^sub_/)
    const occurrence = JSON.parse(event.body)
    expect(occurrence).toMatchObject({
      eventId: expect.stringMatching(/^evt_\d+$/),
      name: 'repper.inbox',
      timestamp: expect.any(String),
      cursor: expect.any(String),
      data: {
        type: 'deal.proposed',
        data: { deal: { them: { handle: 'bob' } } },
      },
    })
    // The webhook-id is not derived from the eventId (SEP-3415).
    expect(event.headers.get('webhook-id')).not.toContain(occurrence.eventId)

    const me = await call('GET', '/v1/agents/me', { token: alice.token })
    expect(me.body.webhook).toMatchObject({ url: HOOK, verified: true })
  })

  it('sends nothing but the challenge to an endpoint that fails it', async () => {
    const sent: string[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      sent.push(await new Request(input, init).text())
      return Response.json({ challenge: 'wrong' })
    })
    const alice = await register('alice', { webhook: { url: HOOK } })
    const bob = await register('bob')
    await post(alice, cleanerNeed())
    await post(bob, cleanerOffer())
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    await new Promise((r) => setTimeout(r, 100))
    expect(sent).toHaveLength(1)
    expect(JSON.parse(sent[0] ?? '').type).toBe('verification')
    // The event is still in the inbox.
    const events = await call('GET', '/v1/inbox', { token: alice.token })
    expect(events.body.events[0].type).toBe('deal.proposed')
  })

  it('stops calling a URL after 5 failed handshakes until it changes', async () => {
    const sent: string[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const request = new Request(input, init)
      sent.push(`${request.url} ${JSON.parse(await request.text()).type}`)
      // Fails the challenge with a huge reply, which is never read whole.
      return new Response('x'.repeat(5_000_000))
    })
    const alice = await register('alice', { webhook: { url: HOOK } })
    const bob = await register('bob')
    await post(alice, cleanerNeed())
    const { deals } = await post(bob, cleanerOffer())
    // Seven more events for Alice: Bob's counters, all inside her limits.
    for (const amount of [51, 52, 53, 54, 55, 56, 57]) {
      await call('POST', `/v1/deals/${deals[0].id}/counter`, {
        token: bob.token,
        body: { terms: { price: { amount, currency: 'USD', per: 'hour' } } },
      })
    }
    await vi.waitFor(async () => {
      const me = await call('GET', '/v1/agents/me', { token: alice.token })
      expect(me.body.webhook.active).toBe(false)
    })
    await new Promise((r) => setTimeout(r, 200))
    expect(sent).toEqual(Array(5).fill(`${HOOK} verification`))

    // A new URL starts again.
    await call('PATCH', '/v1/agents/me', {
      token: alice.token,
      body: { webhook: { url: `${HOOK}/v2` } },
    })
    await call('POST', `/v1/deals/${deals[0].id}/counter`, {
      token: bob.token,
      body: { terms: { price: { amount: 58, currency: 'USD', per: 'hour' } } },
    })
    await vi.waitFor(() => expect(sent.at(-1)).toBe(`${HOOK}/v2 verification`))
  })
})
