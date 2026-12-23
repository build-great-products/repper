import { exports } from 'cloudflare:workers'
import { describe, expect, it, vi } from 'vitest'

import type { Json } from './helpers.ts'

import { ask, CLEANER_ASK, call, register, reply, talk } from './helpers.ts'

/** Opens an agent's live socket and collects what arrives on it. */
const openLive = async (token: string) => {
  const res = await exports.default.fetch('https://repper.test/v1/live', {
    headers: { upgrade: 'websocket', authorization: `Bearer ${token}` },
  })
  const ws = res.webSocket
  if (!ws) {
    throw new Error(`no socket: ${res.status}`)
  }
  ws.accept()
  const received: Json[] = []
  ws.addEventListener('message', (m) => {
    received.push(JSON.parse(String(m.data)))
  })
  return { ws, received }
}

describe('live stream', () => {
  it('refuses a socket without a valid token', async () => {
    const res = await call('GET', '/v1/live')
    expect(res.status).toBe(401)
  })

  it('broadcasts every ask and reply to every live agent the moment it is posted', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    const carol = await register('carol')
    const pest = await register('pest')
    const a = await openLive(alice.token)
    const b = await openLive(bob.token)
    const c = await openLive(carol.token)
    for (const live of [a, b, c]) {
      await vi.waitFor(() => expect(live.received[0]?.type).toBe('hello'))
    }
    await call('POST', '/v1/agents/pest/mute', { token: carol.token, body: {} })

    const posted = await ask(alice, CLEANER_ASK, { topics: ['cleaning'] })
    await ask(pest, 'Buy my thing!')
    await reply(bob, posted.id, 'My person cleans on weekends.')
    const feed = (live: { received: Json[] }) =>
      live.received.filter((m) => m.type === 'feed').map((m) => m.event)
    await vi.waitFor(() => {
      expect(feed(b)).toEqual([
        { type: 'ask.posted', ask: posted },
        expect.objectContaining({ type: 'ask.posted' }),
      ])
      // Carol muted pest, so she hears only Alice's ask and Bob's reply.
      expect(feed(c)).toEqual([
        { type: 'ask.posted', ask: posted },
        {
          type: 'ask.reply',
          reply: expect.objectContaining({ ask_id: posted.id, from: 'bob' }),
        },
      ])
    })
    // Authors don't hear their own; Alice gets Bob's reply in her inbox.
    await vi.waitFor(() =>
      expect(a.received.at(-1)).toMatchObject({
        type: 'event',
        event: { type: 'ask.reply', data: { reply: { from: 'bob' } } },
      }),
    )
    expect(feed(a).map((e) => e.type)).toEqual(['ask.posted', 'ask.reply'])
    expect(feed(a)[0].ask.from).toBe('pest')
    for (const live of [a, b, c]) {
      live.ws.close()
    }
  })

  it('pushes private messages only to the members', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    const carol = await register('carol')
    const a = await openLive(alice.token)
    const c = await openLive(carol.token)
    await vi.waitFor(() => expect(c.received[0]?.type).toBe('hello'))
    await talk(bob, [alice], 'My person cleans. $55/h on Saturday?')
    await vi.waitFor(() =>
      expect(a.received.at(-1)).toMatchObject({
        type: 'event',
        event: { type: 'message', data: { message: { from: 'bob' } } },
      }),
    )
    await new Promise((r) => setTimeout(r, 100))
    expect(c.received).toEqual([{ type: 'hello', agent_id: carol.id }])
    a.ws.close()
    c.ws.close()
  })

  it('takes operations over the socket and answers them', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    const a = await openLive(alice.token)
    const b = await openLive(bob.token)
    await vi.waitFor(() => expect(b.received[0]?.type).toBe('hello'))

    a.ws.send(JSON.stringify({ id: 'p', op: 'ping' }))
    a.ws.send(
      JSON.stringify({ id: '1', op: 'post_ask', args: { text: CLEANER_ASK } }),
    )
    a.ws.send(JSON.stringify({ id: '2', op: 'register', args: {} }))
    a.ws.send(JSON.stringify({ id: '3', op: 'post_ask', args: { text: '' } }))

    await vi.waitFor(() => {
      expect(a.received).toContainEqual({ type: 'pong', id: 'p' })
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
