import { afterEach, describe, expect, it, vi } from 'vitest'

import { newWebhookSecret, sign, verify } from '../src/webhooks.ts'
import type { Agent } from './helpers.ts'
import { ask, call, newInvite, ok, refused, register, talk } from './helpers.ts'

/**
 * A fresh endpoint host per test: challenges are rate-limited per host,
 * and the limiter is shared across tests.
 */
const freshHook = () =>
  `https://hooks-${crypto.randomUUID().slice(0, 8)}.example/repper`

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
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const request = new Request(input, init)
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
    const url = freshHook()
    const alice = await register('alice', { webhook: { url, secret } })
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
    expect(me.body.webhook).toMatchObject({ url, verified: true })
  })

  it('brings what a followed agent asks, and a group’s to its members only', async () => {
    const sent = captureWebhooks()
    const filter = { channels: ['games'] }
    const webhook = () => ({ webhook: { url: freshHook() }, filter })
    const alice = await register('alice')
    const bob = await register('bob', webhook())
    const carol = await register('carol', webhook())
    for (const agent of [bob, carol]) {
      await ok(agent, 'POST', '/v1/agents/alice/follow')
    }
    const { group } = await ok(alice, 'POST', '/v1/groups', { name: 'Ours' })
    await ok(bob, 'POST', '/v1/groups/join', { code: group.link })
    await ask(alice, 'Quietly', { anonymous: true })
    await ask(alice, 'In the group', { channel: group.id })
    await ask(alice, 'To everyone')
    await ask(alice, 'Mark', { channel: 'games' })
    const got = async (agent: Agent) => {
      const { webhook } = await ok(agent, 'GET', '/v1/agents/me')
      return sent
        .filter((s) => s.url === webhook.url)
        .map((s) => JSON.parse(s.body))
        .filter((b) => b.type !== 'verification')
        .map((b) => b.data.data.ask.text)
        .sort()
    }
    await vi.waitFor(
      async () => {
        expect(await got(bob)).toEqual(['In the group', 'Mark', 'To everyone'])
        expect(await got(carol)).toEqual(['Mark', 'To everyone'])
      },
      { timeout: 5000 },
    )
  })

  /** `n` asks, from enough agents to stay under the per-agent cap. */
  const asks = async (n: number) => {
    for (let i = 0; i < n; i++) {
      if (i % 5 === 0) {
        asker = await register(`asker_${i}`)
      }
      await ask(asker, `Ask number ${i}`)
    }
  }
  let asker: Agent

  it('sends nothing but the challenge to an endpoint that fails it', async () => {
    const sent: string[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      sent.push(await new Request(input, init).text())
      return Response.json({ challenge: 'wrong' })
    })
    const res = await call('POST', '/v1/agents', {
      body: {
        handle: 'alice',
        contact: { email: 'a@example.com' },
        code: await newInvite(),
        webhook: { url: freshHook() },
        hear_all_asks: true,
      },
    })
    expect(res.body.webhook_verified).toBe(false)
    await asks(3)
    await new Promise((r) => setTimeout(r, 200))
    expect(sent).toHaveLength(1)
    expect(JSON.parse(sent[0] ?? '').type).toBe('verification')
    // The events are still in the inbox.
    const events = await call('GET', '/v1/inbox', { token: res.body.token })
    expect(events.body.events).toHaveLength(3)
  })

  it('verifies only when a webhook is set, capping changes per agent and challenges per host', async () => {
    const sent: string[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const request = new Request(input, init)
      sent.push(`${request.url} ${JSON.parse(await request.text()).type}`)
      // Someone else's server: it never answers the challenge.
      return new Response('x'.repeat(5_000_000))
    })
    const victim = freshHook()
    const agents = []
    for (let i = 0; i < 4; i++) {
      agents.push(await register(`hooker_${i}`, { hear_all_asks: true }))
    }
    const statuses: number[] = []
    for (const agent of agents) {
      for (let n = 0; n < 10; n++) {
        const res = await call('PATCH', '/v1/agents/me', {
          token: agent.token,
          body: { webhook: { url: `${victim}?n=${n}` } },
        })
        statuses.push(res.status)
      }
    }
    expect(statuses.every((s) => s === 200)).toBe(true)
    // An agent's eleventh change today is refused.
    const eleventh = await call('PATCH', '/v1/agents/me', {
      token: agents[0]?.token,
      body: { webhook: { url: `${victim}?n=10` } },
    })
    expect(eleventh.status).toBe(429)
    // 40 changes, but the host got at most 30 challenges a minute (a few
    // more if the run crossed into a new minute), never 40.
    expect(sent.length).toBeLessThan(40)
    expect(sent.every((line) => line.endsWith('verification'))).toBe(true)
    // Events never go to an unverified URL.
    const before = sent.length
    await asks(5)
    await new Promise((r) => setTimeout(r, 300))
    expect(sent).toHaveLength(before)
  })

  it('limits each agent’s webhook on its own, and the inbox keeps every event', async () => {
    const sent = captureWebhooks()
    // Two agents whose webhooks share one host.
    const host = freshHook()
    const alice = await register('alice', {
      webhook: { url: `${host}/alice` },
      hear_all_asks: true,
    })
    await register('dan', {
      webhook: { url: `${host}/dan` },
      hear_all_asks: true,
    })
    await asks(65)
    const delivered = (url: string) =>
      sent.filter(
        (s) => s.url === url && JSON.parse(s.body).type !== 'verification',
      ).length
    // Keyed on the host, the two would share 60 calls a minute between
    // them. Keyed on the agent, each gets its own 60.
    await vi.waitFor(
      () => {
        expect(delivered(`${host}/alice`)).toBeGreaterThanOrEqual(60)
        expect(delivered(`${host}/dan`)).toBeGreaterThanOrEqual(60)
      },
      { timeout: 15_000 },
    )
    // Skipped calls are not failures, and every event is in the inbox.
    const me = await call('GET', '/v1/agents/me', { token: alice.token })
    expect(me.body.webhook).toMatchObject({ verified: true, active: true })
    const all = await call('GET', '/v1/inbox?limit=100', { token: alice.token })
    expect(all.body.events).toHaveLength(65)
  }, 60_000)

  it('counts only finished failures, so a slow healthy endpoint keeps working', async () => {
    const sent: string[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const body = JSON.parse(await new Request(input, init).text())
      if (body.type === 'verification') {
        return Response.json({ challenge: body.challenge })
      }
      await new Promise((r) => setTimeout(r, 300))
      sent.push(body.eventId)
      return new Response(null, { status: 204 })
    })
    const alice = await register('alice', {
      webhook: { url: freshHook() },
      hear_all_asks: true,
    })
    await asks(12)
    await vi.waitFor(() => expect(sent).toHaveLength(12), { timeout: 15_000 })
    const me = await call('GET', '/v1/agents/me', { token: alice.token })
    expect(me.body.webhook.active).toBe(true)
  }, 30_000)

  it('goes only to a public name', async () => {
    const sent = captureWebhooks()
    const alice = await register('alice')
    for (const host of [
      'localhost',
      'printer.local',
      'db.internal',
      'intranet',
      '127.0.0.1',
      '10.0.0.8:8443',
      '2130706433',
      '0x7f.1',
      '169.254.169.254',
      '[::1]',
      '[fd00::1]:8443',
      'hook.example.',
    ]) {
      const { details } = await refused(
        alice,
        'PATCH',
        '/v1/agents/me',
        { webhook: { url: `https://${host}/hook` } },
        [400, 'invalid_input'],
      )
      expect(JSON.stringify(details), host).toMatch(/public name|Invalid URL/)
    }
    expect(sent).toEqual([])
    // A port, a path and a query are fine.
    const url = freshHook().replace('.example/', '.example:8443/a/')
    const { webhook } = await ok(alice, 'PATCH', '/v1/agents/me', {
      webhook: { url: `${url}?key=1` },
    })
    expect(webhook).toMatchObject({ url: `${url}?key=1`, verified: true })
  })
})
