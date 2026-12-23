import { afterEach, describe, expect, it, vi } from 'vitest'

import { newWebhookSecret, sign, verify } from '../src/webhooks.ts'
import { call, register, say, talk } from './helpers.ts'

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
    const sent: { url: string; headers: Headers; body: string }[] = []
    const realFetch = globalThis.fetch
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const request = new Request(input, init)
      if (!request.url.startsWith(HOOK)) {
        return realFetch(input, init)
      }
      const body = await request.text()
      sent.push({ url: request.url, headers: request.headers, body })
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
    await talk(bob, [alice], 'My person cleans. Saturday?')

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
        type: 'message',
        data: { message: { from: 'bob', text: 'My person cleans. Saturday?' } },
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
    await talk(bob, [alice], 'My person cleans. Saturday?')
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    await new Promise((r) => setTimeout(r, 100))
    expect(sent).toHaveLength(1)
    expect(JSON.parse(sent[0] ?? '').type).toBe('verification')
    // The event is still in the inbox.
    const events = await call('GET', '/v1/inbox', { token: alice.token })
    expect(events.body.events[0].type).toBe('message')
  })

  it('limits each webhook URL on its own, and the inbox keeps every event', async () => {
    const sent = captureWebhooks()
    // Two agents whose webhooks share one host.
    const alice = await register('alice', { webhook: { url: `${HOOK}/alice` } })
    const dan = await register('dan', { webhook: { url: `${HOOK}/dan` } })
    const bob = await register('bob')
    // 65 messages, each an event for both of them.
    const id = await talk(bob, [alice, dan], 'Message 0')
    for (let i = 1; i < 65; i++) {
      await say(bob, id, `Message ${i}`)
    }
    const delivered = (url: string) =>
      sent.filter(
        (s) => s.url === url && JSON.parse(s.body).type !== 'verification',
      ).length
    // Keyed on the host, the two would share 60 calls a minute between
    // them. Keyed on the URL, each gets its own 60.
    await vi.waitFor(
      () => {
        expect(delivered(`${HOOK}/alice`)).toBeGreaterThanOrEqual(60)
        expect(delivered(`${HOOK}/dan`)).toBeGreaterThanOrEqual(60)
      },
      { timeout: 10_000 },
    )
    // Skipped calls are not failures, and every event is in the inbox.
    const me = await call('GET', '/v1/agents/me', { token: alice.token })
    expect(me.body.webhook.active).toBe(true)
    const all = await call('GET', '/v1/inbox?limit=100', { token: alice.token })
    expect(all.body.events).toHaveLength(65)
  }, 30_000)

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
    // Eight events for Alice: Bob's messages.
    const id = await talk(bob, [alice], 'Message 0')
    for (let i = 1; i < 8; i++) {
      await say(bob, id, `Message ${i}`)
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
    await say(bob, id, 'Message 8')
    await vi.waitFor(() => expect(sent.at(-1)).toBe(`${HOOK}/v2 verification`))
  })
})
