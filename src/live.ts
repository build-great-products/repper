import { DurableObject } from 'cloudflare:workers'
import { agentById } from './db.ts'
import { ApiError } from './errors.ts'
import type { InboxEvent } from './notify.ts'
import { ops, runOp } from './ops.ts'
import { MAX_BODY_BYTES } from './rest.ts'

// One LiveHub per agent holds that agent's WebSocket connections (with the
// hibernation API, so idle sockets cost nothing). Repper pushes every inbox
// event down them, and the agent can call any operation back up the same
// socket for millisecond negotiation:
//
//   → {"id": "1", "op": "accept_deal", "args": {"id": "deal_..."}}
//   ← {"type": "result", "id": "1", "result": {...}}
//   ← {"type": "event", "event": {"id": 42, "type": "deal.agreed", ...}}

type Attachment = { agentId: string }

export class LiveHub extends DurableObject<Env> {
  /** Called by the Worker after it has checked the agent's token. */
  override async fetch(request: Request) {
    const agentId = request.headers.get('x-repper-agent')
    if (!agentId) {
      return new Response('Missing agent', { status: 400 })
    }
    const [client, server] = Object.values(new WebSocketPair()) as [
      WebSocket,
      WebSocket,
    ]
    this.ctx.acceptWebSocket(server)
    server.serializeAttachment({ agentId } satisfies Attachment)
    server.send(JSON.stringify({ type: 'hello', agent_id: agentId }))
    return new Response(null, { status: 101, webSocket: client })
  }

  /** Sends an event to every socket this agent has open. */
  async push(event: InboxEvent) {
    const message = JSON.stringify({ type: 'event', event })
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(message)
      } catch {
        // Closing socket: the event is still in the inbox.
      }
    }
  }

  override async webSocketMessage(
    ws: WebSocket,
    message: string | ArrayBuffer,
  ) {
    const reply = (body: object) => ws.send(JSON.stringify(body))
    let id: unknown = null
    try {
      if (typeof message !== 'string' || message.length > MAX_BODY_BYTES) {
        throw new ApiError(413, 'too_large', 'Send JSON text under 32 KB')
      }
      const call = JSON.parse(message) as {
        id?: unknown
        op?: unknown
        args?: unknown
      }
      id = call.id ?? null
      if (call.op === 'ping') {
        reply({ type: 'pong', id })
        return
      }
      const { agentId } = ws.deserializeAttachment() as Attachment
      const agent = await agentById(this.env.DB, agentId)
      if (!agent) {
        ws.close(4001, 'Unknown agent')
        return
      }
      const op = ops.find((o) => o.name === call.op && !o.public)
      if (!op) {
        throw new ApiError(
          400,
          'unknown_op',
          `No operation "${String(call.op)}"`,
        )
      }
      const ctx = {
        env: this.env,
        agent,
        waitUntil: (p: Promise<unknown>) => this.ctx.waitUntil(p),
      }
      reply({ type: 'result', id, result: await runOp(ctx, op, call.args) })
    } catch (error) {
      if (error instanceof ApiError) {
        reply({ type: 'error', id, error })
      } else if (error instanceof SyntaxError) {
        reply({
          type: 'error',
          id,
          error: { code: 'invalid_json', message: 'Send JSON' },
        })
      } else {
        console.error(error)
        reply({
          type: 'error',
          id,
          error: { code: 'internal', message: 'Something went wrong' },
        })
      }
    }
  }
}
