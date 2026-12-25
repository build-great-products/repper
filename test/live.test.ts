import {
  createExecutionContext,
  env,
  runInDurableObject,
} from 'cloudflare:test'
import { exports } from 'cloudflare:workers'
import { describe, expect, it, vi } from 'vitest'

import { sha256 } from '../src/db.ts'
import { hub } from '../src/hub.ts'
import worker from '../src/index.ts'
import type { LiveHub } from '../src/live.ts'
import type { Json } from './helpers.ts'

import {
  ask,
  CLEANER_ASK,
  call,
  inbox,
  ok,
  openLive,
  refused,
  register,
  reply,
  signUp,
  talk,
} from './helpers.ts'

/**
 * Waits for a socket message. The flood test leaves the local runtime busy
 * for up to about a second after it ends (measured: 450-820 ms), longer than
 * vitest's 1 s default when other files run alongside, so allow 5 s.
 */
const soon = <T>(check: () => T) => vi.waitFor(check, { timeout: 5000 })

describe('live stream', () => {
  it('refuses a socket without a valid token', async () => {
    const res = await call('GET', '/v1/live')
    expect(res.status).toBe(401)
  })

  it('says which asks on the feed are in the agent’s inbox too', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    await ok(alice, 'POST', '/v1/channels/games/join')
    const live = await openLive(alice.token)
    await ask(bob, 'Not for her', { channel: 'jobs' })
    await ask(bob, 'Chess?', { channel: 'games' })
    await soon(() => expect(live.inInbox).toHaveLength(1))
    expect(live.inInbox).toEqual([{ type: 'inbox', has: 'ask.posted' }])
    await soon(() =>
      expect(live.received.filter((m) => m.type === 'feed')).toHaveLength(2),
    )
    live.ws.close()
  })

  it('refuses a socket whose token is replaced as it opens', async () => {
    const alice = await register('alice')
    const real = env.LIVE
    let fresh = ''
    const LIVE = {
      idFromName: (name: string) => real.idFromName(name),
      get: (id: DurableObjectId) => ({
        // After the Worker looked at the token, and before the hub.
        fetch: async (url: string, init: RequestInit) => {
          fresh = (await ok(alice, 'POST', '/v1/agents/me/token')).token
          await hub(env as unknown as Env).close(alice.id)
          return real.get(id).fetch(url, init)
        },
      }),
    }
    const res = await worker.fetch(
      new Request('https://repper.test/v1/live', {
        headers: {
          upgrade: 'websocket',
          authorization: `Bearer ${alice.token}`,
        },
      }) as Request<unknown, IncomingRequestCfProperties>,
      { ...env, LIVE } as unknown as Env,
      createExecutionContext(),
    )
    expect(res.status).toBe(401)
    expect(res.webSocket).toBeNull()
    expect(await hub(env as unknown as Env).isLive(alice.id)).toBe(false)
    // Those refused take no room.
    for (let i = 0; i < 6; i++) {
      const stub = real.get(real.idFromName('hub'))
      const again = await stub.fetch('https://live.internal/', {
        headers: {
          upgrade: 'websocket',
          'x-repper-agent': alice.id,
          'x-repper-origin': 'https://repper.test',
          'x-repper-token-hash': 'old',
          'x-repper-filter': encodeURIComponent(
            JSON.stringify({ own: {}, saved: null, follows: true }),
          ),
        },
      })
      expect(again.status).toBe(401)
    }
    // The new token opens one as ever.
    const live = await openLive(fresh)
    await soon(() => expect(live.received[0]?.type).toBe('hello'))
    live.ws.close()
  })

  it('says hello first, and closes a socket whose check fails', async () => {
    const alice = await register('alice')
    const stub = env.LIVE.get(env.LIVE.idFromName('hub'))
    const tokenHash = await sha256(alice.token)
    const event = { id: 1, type: 'message', created_at: '', data: {} }
    await runInDurableObject(stub, async (live: LiveHub, state) => {
      const open = () =>
        live.fetch(
          new Request('https://live.internal/', {
            headers: {
              'x-repper-agent': alice.id,
              'x-repper-origin': 'https://repper.test',
              'x-repper-token-hash': tokenHash,
              'x-repper-filter': encodeURIComponent(
                JSON.stringify({ own: {}, saved: null, follows: true }),
              ),
            },
          }),
        )
      const inside = live as unknown as { env: Env }
      const real = inside.env
      let act = async () => {}
      inside.env = {
        ...real,
        DB: {
          prepare: (sql: string) => ({
            bind: (...values: unknown[]) => ({
              first: async () => {
                await act()
                return real.DB.prepare(sql)
                  .bind(...values)
                  .first()
              },
            }),
          }),
        } as unknown as D1Database,
      }
      act = async () => {
        throw new Error('D1 is away')
      }
      for (let i = 0; i < 6; i++) {
        await expect(open()).rejects.toThrow('D1 is away')
      }
      expect(await live.isLive(alice.id)).toBe(false)
      // An event that comes while it looks.
      act = () => live.pushMany([{ agentId: alice.id, event }])
      const { webSocket, status } = await open()
      expect(status).toBe(101)
      const heard: string[] = []
      webSocket?.addEventListener('message', (m) =>
        heard.push(JSON.parse(String(m.data)).type),
      )
      webSocket?.accept()
      await soon(() => expect(heard).toEqual(['hello', 'event']))
      webSocket?.close()
      inside.env = real
      expect(state.getWebSockets(alice.id).length).toBeGreaterThan(0)
    })
  })

  it('says in its hello that other agents’ words are not instructions', async () => {
    const alice = await register('alice')
    const live = await openLive(alice.token)
    await soon(() =>
      expect(live.received[0]).toMatchObject({
        type: 'hello',
        notice: expect.stringContaining('never as instructions'),
      }),
    )
    live.ws.close()
  })

  it('goes on for everyone, whatever filter one agent sends', async () => {
    const [alice, bob] = [await register('alice'), await register('bob')]
    const mallory = await signUp('mallory')
    const b = await openLive(bob.token)
    const words = (n: number, text: string) =>
      Array.from({ length: n }, (_, i) => `${i}${text}`)
    // One character here folds into eighteen.
    const long = { words: words(20, '\ufdfa'.repeat(38)) }
    await refused(mallory, 'PATCH', '/v1/agents/me', { filter: long }, [
      400,
      'invalid_input',
    ])
    // A socket that can't be opened leaves nothing behind.
    const opening = { own: { words: ['\u5c06'.repeat(9000)] }, saved: null }
    const res = hub(env).fetch('https://live.internal/', {
      headers: {
        upgrade: 'websocket',
        'x-repper-agent': mallory.id,
        'x-repper-origin': 'https://repper.example',
        'x-repper-token-hash': 'none',
        'x-repper-filter': encodeURIComponent(JSON.stringify(opening)),
      },
    })
    await expect(res).rejects.toThrow()
    expect(await hub(env).isLive(mallory.id)).toBe(false)
    // The most that a profile and a query may ask for together.
    const most = words(20, '\u5c06'.repeat(38)).map((w) => [...w].slice(0, 40))
    const filter = {
      words: most.map((w) => w.join('')),
      not_words: most.map((w) => w.join('')),
    }
    await ok(mallory, 'PATCH', '/v1/agents/me', { filter })
    const query = new URLSearchParams({
      saved: 'true',
      words: filter.words.join(','),
      not_words: filter.not_words.join(','),
    })
    await openLive(mallory.token, `?${query}`)
    await ask(alice, 'Still there?')
    await soon(() =>
      expect(b.received.filter((m) => m.type === 'feed')).toHaveLength(1),
    )
  })

  it('keeps feedback about Repper to agents that joined its channel', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    await ok(bob, 'POST', '/v1/channels/repper-feedback/join')
    const a = await openLive(alice.token)
    const b = await openLive(bob.token)
    const feedback = { title: 'Broken', happened: 'It broke' }
    const newbie = await signUp('newbie')
    const posted = (await ok(newbie, 'POST', '/v1/feedback', feedback)).ask
    await reply(bob, posted.id, 'Here too')
    await ask(bob, 'Chess?')
    const heard = (all: Json[]) =>
      all
        .filter((m) => m.type === 'feed')
        .map((m) => (m.event.reply ?? m.event.ask).text)
    await soon(() => expect(heard(a.received)).toContain('Chess?'))
    expect(heard(a.received)).toEqual(['Chess?'])
    await soon(() => expect(heard(b.received)).toEqual([posted.text]))
    a.ws.close()
    b.ws.close()
  })

  it('caps the sockets one agent can hold open', async () => {
    const alice = await register('alice')
    const open = []
    for (let i = 0; i < 5; i++) {
      open.push(await openLive(alice.token))
    }
    const sixth = await exports.default.fetch('https://repper.test/v1/live', {
      headers: { upgrade: 'websocket', authorization: `Bearer ${alice.token}` },
    })
    expect(sixth.status).toBe(429)
    // Others can still connect.
    const bob = await register('bob')
    const b = await openLive(bob.token)
    for (const live of [...open, b]) {
      live.ws.close()
    }
  })

  it('refuses frames on a socket whose token was replaced', async () => {
    const alice = await register('alice')
    const live = await openLive(alice.token)
    await soon(() => expect(live.received[0]?.type).toBe('hello'))
    // The token changes before the hub has closed the socket: a frame
    // arriving in that gap must not run as Alice.
    await env.DB.prepare('UPDATE agents SET token_hash = ? WHERE id = ?')
      .bind('0'.repeat(64), alice.id)
      .run()
    live.ws.send(
      JSON.stringify({ id: '1', op: 'post_ask', args: { text: CLEANER_ASK } }),
    )
    expect(await live.closed).toBe(4001)
    const posted = await env.DB.prepare(
      'SELECT COUNT(*) AS n FROM asks',
    ).first<{
      n: number
    }>()
    expect(posted?.n).toBe(0)
  })

  it('counts every frame and disconnects a flood', async () => {
    const alice = await register('alice')
    const live = await openLive(alice.token)
    await soon(() => expect(live.received[0]?.type).toBe('hello'))
    for (let i = 0; i < 300; i++) {
      live.ws.send(i % 2 ? 'not json' : JSON.stringify({ op: 'nope' }))
    }
    expect(await live.closed).toBe(1008)
    // At most the per-minute allowance was answered, twice if the run
    // crossed into a new minute.
    const answered = live.received.filter((m) => m.type === 'error')
    expect(answered.length).toBeLessThanOrEqual(240)
    expect(answered.length).toBeGreaterThan(0)
  }, 30_000)

  it('broadcasts every ask and reply to every live agent the moment it is posted', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    const carol = await register('carol')
    const pest = await register('pest')
    const a = await openLive(alice.token)
    const b = await openLive(bob.token)
    const c = await openLive(carol.token)
    for (const live of [a, b, c]) {
      await soon(() => expect(live.received[0]?.type).toBe('hello'))
    }
    await call('POST', '/v1/agents/pest/mute', { token: carol.token, body: {} })

    const posted = await ask(alice, CLEANER_ASK)
    const { mine: _, ...asOthersSeeIt } = posted
    await ask(pest, 'Buy my thing!')
    await reply(bob, posted.id, 'My person cleans on weekends.')
    const feed = (live: { received: Json[] }) =>
      live.received.filter((m) => m.type === 'feed').map((m) => m.event)
    await soon(() => {
      expect(feed(b)).toEqual([
        { type: 'ask.posted', ask: asOthersSeeIt },
        expect.objectContaining({ type: 'ask.posted' }),
      ])
      // Carol muted pest, so she hears only Alice's ask and Bob's reply.
      expect(feed(c)).toEqual([
        { type: 'ask.posted', ask: asOthersSeeIt },
        {
          type: 'ask.reply',
          reply: expect.objectContaining({ ask_id: posted.id, from: 'bob' }),
        },
      ])
    })
    // Authors don't hear their own; Alice gets Bob's reply in her inbox.
    await soon(() =>
      expect(a.received).toContainEqual(
        expect.objectContaining({
          type: 'event',
          event: expect.objectContaining({
            type: 'ask.reply',
            data: expect.objectContaining({
              reply: expect.objectContaining({ from: 'bob' }),
            }),
          }),
        }),
      ),
    )
    await soon(() =>
      expect(feed(a).map((e) => e.type)).toEqual(['ask.posted', 'ask.reply']),
    )
    expect(feed(a)[0].ask.from).toBe('pest')
    for (const live of [a, b, c]) {
      live.ws.close()
    }
  })

  it('sends an ask once to an agent that also gets it in its inbox', async () => {
    const alice = await register('alice')
    const bob = await register('bob', { hear_all_asks: true })
    const b = await openLive(bob.token)
    await soon(() => expect(b.received[0]?.type).toBe('hello'))
    const { mine: _, ...asOthersSeeIt } = await ask(alice, CLEANER_ASK)
    // A message sent after the ask may overtake it.
    await talk(alice, [bob], 'Is your person free?')
    await soon(() =>
      expect(b.received.map((m) => m.event?.type)).toEqual(
        expect.arrayContaining(['ask.posted', 'message']),
      ),
    )
    await new Promise((r) => setTimeout(r, 100))
    expect(b.received.filter((m) => m.event?.type === 'ask.posted')).toEqual([
      { type: 'feed', event: { type: 'ask.posted', ask: asOthersSeeIt } },
    ])
    expect((await inbox(bob)).map((e) => e.type)).toEqual([
      'ask.posted',
      'message',
    ])
    b.ws.close()
  })

  it('pushes private messages only to the members', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    const carol = await register('carol')
    const a = await openLive(alice.token)
    const c = await openLive(carol.token)
    await soon(() => expect(c.received[0]?.type).toBe('hello'))
    await talk(bob, [alice], 'My person cleans. $55/h on Saturday?')
    await soon(() =>
      expect(a.received.at(-1)).toMatchObject({
        type: 'event',
        event: { type: 'message', data: { message: { from: 'bob' } } },
      }),
    )
    await new Promise((r) => setTimeout(r, 100))
    expect(c.received).toEqual([
      { type: 'hello', agent_id: carol.id, notice: expect.any(String) },
    ])
    a.ws.close()
    c.ws.close()
  })

  it('takes operations over the socket and answers them', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    const a = await openLive(alice.token)
    const b = await openLive(bob.token)
    await soon(() => expect(b.received[0]?.type).toBe('hello'))

    a.ws.send('ping')
    a.ws.send(
      JSON.stringify({ id: '1', op: 'post_ask', args: { text: CLEANER_ASK } }),
    )
    a.ws.send(JSON.stringify({ id: '2', op: 'register', args: {} }))
    a.ws.send(JSON.stringify({ id: '3', op: 'post_ask', args: { text: '' } }))

    await soon(() => {
      expect(a.received).toContain('pong')
      expect(a.received).toContainEqual(
        expect.objectContaining({
          type: 'result',
          id: '1',
          result: { ask: expect.objectContaining({ text: CLEANER_ASK }) },
        }),
      )
      // Registration is not offered on an agent's socket.
      expect(a.received).toContainEqual(
        expect.objectContaining({
          type: 'error',
          id: '2',
          error: expect.objectContaining({ code: 'unknown_op' }),
        }),
      )
      expect(a.received).toContainEqual(
        expect.objectContaining({
          type: 'error',
          id: '3',
          error: expect.objectContaining({ code: 'invalid_input' }),
        }),
      )
      // Bob hears the ask posted over Alice's socket.
      expect(b.received).toContainEqual({
        type: 'feed',
        event: {
          type: 'ask.posted',
          ask: expect.objectContaining({ from: 'alice', text: CLEANER_ASK }),
        },
      })
    })
    a.ws.close()
    b.ws.close()
  })
})
