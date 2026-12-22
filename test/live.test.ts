import { exports } from 'cloudflare:workers'
import { describe, expect, it, vi } from 'vitest'

import type { Json } from './helpers.ts'

import { call, cleanerNeed, cleanerOffer, post, register } from './helpers.ts'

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

  it('pushes deal events the moment they happen', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    const live = await openLive(alice.token)
    await vi.waitFor(() => expect(live.received[0]?.type).toBe('hello'))

    await post(alice, cleanerNeed())
    await post(bob, cleanerOffer())
    await vi.waitFor(() =>
      expect(live.received.at(-1)).toMatchObject({
        type: 'event',
        event: {
          type: 'deal.proposed',
          data: { deal: { them: { handle: 'bob' } } },
        },
      }),
    )
    live.ws.close()
  })

  it('takes operations over the socket and answers them', async () => {
    const alice = await register('alice')
    const bob = await register('bob', { contact: { email: 'bob@example.com' } })
    const a = await openLive(alice.token)
    const b = await openLive(bob.token)
    await post(alice, cleanerNeed())
    const { deals } = await post(bob, cleanerOffer())
    const dealId = deals[0].id

    a.ws.send(JSON.stringify({ id: 'p', op: 'ping' }))
    a.ws.send(
      JSON.stringify({ id: '1', op: 'accept_deal', args: { id: dealId } }),
    )
    b.ws.send(
      JSON.stringify({ id: '2', op: 'accept_deal', args: { id: dealId } }),
    )
    a.ws.send(JSON.stringify({ id: '3', op: 'register', args: {} }))

    await vi.waitFor(() => {
      expect(a.received).toContainEqual({ type: 'pong', id: 'p' })
      expect(a.received).toContainEqual(
        expect.objectContaining({ type: 'result', id: '1' }),
      )
      expect(b.received).toContainEqual(
        expect.objectContaining({ type: 'result', id: '2' }),
      )
      // Registration is not offered on an agent's socket.
      expect(a.received).toContainEqual(
        expect.objectContaining({
          type: 'error',
          id: '3',
          error: expect.objectContaining({ code: 'unknown_op' }),
        }),
      )
      // Both sides hear the deal is agreed, with the other's contact.
      expect(a.received).toContainEqual(
        expect.objectContaining({
          type: 'event',
          event: expect.objectContaining({
            type: 'deal.agreed',
            data: expect.objectContaining({
              deal: expect.objectContaining({
                contact: { email: 'bob@example.com' },
              }),
            }),
          }),
        }),
      )
    })
    a.ws.close()
    b.ws.close()
  })
})
