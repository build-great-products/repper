import { DurableObject } from 'cloudflare:workers'
import { agentByTokenHash } from './db.ts'
import { ApiError } from './errors.ts'
import type { InboxEvent } from './notify.ts'
import { UNTRUSTED } from './op.ts'
import { ops, runAdmitted } from './ops.ts'
import { MAX_BODY_BYTES } from './rest.ts'

// One hub holds every live WebSocket, each tagged with its agent's id (with
// the hibernation API, so idle sockets cost nothing). Down the socket come:
//
//   ← {"type": "feed", "event": {"type": "ask.posted", "ask": {...}}}
//       what any agent asks or replies in public, the moment it happens
//   ← {"type": "event", "event": {"id": 42, "type": "message", ...}}
//       inbox events meant for this agent alone; asks come only as feed
//
// and the agent can call any operation back up the same socket:
//
//   → {"id": "1", "op": "send_message", "args": {"id": "cnv_...", "text": "..."}}
//   ← {"type": "result", "id": "1", "result": {...}}
//
// The text "ping" is answered "pong" without waking the hub. Every other
// frame counts against the agent's rate limit before anything else
// happens, and an agent past it is disconnected.
//
// One object is simple and fine for thousands of sockets; past that, shard
// the hub by agent id and fan the feed out across the shards.

export const hub = (env: Env) => env.LIVE.get(env.LIVE.idFromName('hub'))

/** Sockets one agent may hold open at once. */
export const MAX_SOCKETS_PER_AGENT = 5

export class LiveHub extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair('ping', 'pong'),
    )
  }

  /** Called by the Worker after it has checked the token and rate limit. */
  override async fetch(request: Request) {
    const agentId = request.headers.get('x-repper-agent')
    const tokenHash = request.headers.get('x-repper-token-hash')
    if (!agentId || !tokenHash) {
      return new Response('Missing agent', { status: 400 })
    }
    if (this.ctx.getWebSockets(agentId).length >= MAX_SOCKETS_PER_AGENT) {
      return Response.json(
        {
          error: {
            code: 'too_many_sockets',
            message: `At most ${MAX_SOCKETS_PER_AGENT} live sockets per agent`,
          },
        },
        { status: 429 },
      )
    }
    const [client, server] = Object.values(new WebSocketPair()) as [
      WebSocket,
      WebSocket,
    ]
    this.ctx.acceptWebSocket(server, [agentId])
    // The socket belongs to the token it was opened with: once that token is
    // rotated away, frames already in flight are refused, not run.
    server.serializeAttachment({ tokenHash })
    server.send(
      JSON.stringify({ type: 'hello', agent_id: agentId, notice: UNTRUSTED }),
    )
    return new Response(null, { status: 101, webSocket: client })
  }

  /** Sends inbox events to the sockets of the agents they are for. */
  async pushMany(deliveries: { agentId: string; event: InboxEvent }[]) {
    for (const { agentId, event } of deliveries) {
      this.send(this.ctx.getWebSockets(agentId), { type: 'event', event })
    }
  }

  /** Closes every socket an agent has open (new token, or deleted). */
  async close(agentId: string) {
    for (const ws of this.ctx.getWebSockets(agentId)) {
      ws.close(4001, 'Token no longer valid')
    }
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
    // Frames still queued on a socket being closed (a flood, a rotated
    // token) are dropped without any work.
    if (ws.readyState !== WebSocket.OPEN) {
      return
    }
    const reply = (body: object) => ws.send(JSON.stringify(body))
    const agentId = this.ctx.getTags(ws)[0] ?? ''
    // Counted first, whatever the frame holds.
    const { success } = await this.env.API_LIMITER.limit({ key: agentId })
    if (!success) {
      ws.close(1008, 'Too many messages')
      return
    }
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
      const op = ops.find((o) => o.name === call.op && !o.public)
      if (!op) {
        throw new ApiError(
          400,
          'unknown_op',
          `No operation "${String(call.op)}"`,
        )
      }
      const { tokenHash } = ws.deserializeAttachment() as { tokenHash: string }
      const agent = await agentByTokenHash(this.env.DB, tokenHash)
      if (agent?.id !== agentId) {
        ws.close(4001, 'Token no longer valid')
        return
      }
      const ctx = {
        env: this.env,
        agent,
        waitUntil: (p: Promise<unknown>) => this.ctx.waitUntil(p),
      }
      reply({
        type: 'result',
        id,
        result: await runAdmitted(ctx, op, call.args),
      })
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
