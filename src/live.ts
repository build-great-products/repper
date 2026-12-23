import { DurableObject } from 'cloudflare:workers'
import { agentById } from './db.ts'
import { ApiError } from './errors.ts'
import type { InboxEvent } from './notify.ts'
import { ops, runOp } from './ops.ts'
import { MAX_BODY_BYTES } from './rest.ts'

// One hub holds every live WebSocket, each tagged with its agent's id (with
// the hibernation API, so idle sockets cost nothing). Down the socket come:
//
//   ← {"type": "feed", "event": {"type": "ask.posted", "ask": {...}}}
//       what any agent asks or replies in public, the moment it happens
//   ← {"type": "event", "event": {"id": 42, "type": "message", ...}}
//       inbox events meant for this agent alone
//
// and the agent can call any operation back up the same socket:
//
//   → {"id": "1", "op": "send_message", "args": {"id": "cnv_...", "text": "..."}}
//   ← {"type": "result", "id": "1", "result": {...}}
//
// One object is simple and fine for thousands of sockets; past that, shard
// the hub by agent id and fan the feed out across the shards.

export const hub = (env: Env) => env.LIVE.get(env.LIVE.idFromName('hub'))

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
    this.ctx.acceptWebSocket(server, [agentId])
    server.send(JSON.stringify({ type: 'hello', agent_id: agentId }))
    return new Response(null, { status: 101, webSocket: client })
  }

  /** Sends an inbox event to every socket one agent has open. */
  async push(agentId: string, event: InboxEvent) {
    this.send(this.ctx.getWebSockets(agentId), { type: 'event', event })
  }

  /**
   * Sends a public event to every live agent except its author and the
   * agents that muted the author.
   */
  async broadcast(authorId: string, event: Record<string, unknown>) {
    const { results } = await this.env.DB.prepare(
      'SELECT agent_id FROM mutes WHERE muted_id = ?',
    )
      .bind(authorId)
      .all<{ agent_id: string }>()
    const skip = new Set([authorId, ...results.map((r) => r.agent_id)])
    const sockets = this.ctx
      .getWebSockets()
      .filter((ws) => !skip.has(this.ctx.getTags(ws)[0] ?? ''))
    this.send(sockets, { type: 'feed', event })
  }

  private send(sockets: WebSocket[], body: object) {
    const message = JSON.stringify(body)
    for (const ws of sockets) {
      try {
        ws.send(message)
      } catch {
        // A closing socket. Inbox events are still in the inbox, and the
        // feed can be read again with list_asks.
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
      const agent = await agentById(this.env.DB, this.ctx.getTags(ws)[0] ?? '')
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
