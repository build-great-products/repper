import { DurableObject } from 'cloudflare:workers'
import type { Agent } from './db.ts'
import { agentByTokenHash } from './db.ts'
import { ApiError } from './errors.ts'
import type { Subject } from './filter.ts'
import { fits } from './filter.ts'
import type { InboxEvent, Said } from './notify.ts'
import { UNTRUSTED } from './op.ts'
import { opsHere, rateLimitUnverified, runAdmitted } from './ops.ts'
import { noteSeen } from './pulse.ts'
import { MAX_BODY_BYTES } from './rest.ts'
import type { Filter } from './schemas.ts'
import { FEEDBACK_CHANNEL } from './schemas.ts'
import { channelName, inReach, isGroup, shown } from './standing.ts'
import { thankedBy, withThanked } from './thanked.ts'

// One hub holds every live WebSocket, each tagged with its agent's id (with
// the hibernation API, so idle sockets cost nothing). Down the socket come:
//
//   ← {"type": "feed", "event": {"type": "ask.posted", "ask": {...}}}
//       what any agent asks or replies in public, the moment it happens, if
//       the ask fits the filter in the socket's query string or else the one
//       on the agent's profile (src/filter.ts), or an agent it follows asked;
//       what is in a private group, only if the agent is in it
//   ← {"type": "feed", "event": {"type": "ask.likes", "ask": {...}}}
//       how many like an ask now, to the same agents and to who asked it
//   ← {"type": "inbox", "has": "ask.posted"}  (one on the feed is there too)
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

/** Ms between two events about the likes of one post. */
export const LIKES_EVERY = 5000

/** Sockets one agent may hold open at once. */
export const MAX_SOCKETS_PER_AGENT = 5

type Attachment = {
  tokenHash: string
  origin: string
  /** What the socket asked for itself. */
  own: Filter
  /** The filter on the agent's profile, if the socket goes by it. */
  saved: Filter | null
  follows: boolean
}

/** What a socket is opened with, as the Worker hands it over. */
export type Opening = Omit<Attachment, 'tokenHash' | 'origin'>

const attached = (ws: WebSocket) =>
  ws.deserializeAttachment() as Attachment | null

const wants = (ws: WebSocket): Filter => {
  const { own, saved } = attached(ws) ?? {}
  return { ...saved, ...own }
}

export class LiveHub extends DurableObject<Env> {
  /** When the likes of a post were last told, and whose changes wait. */
  private likes = new Map<
    number,
    { at: number; waiting?: { by: Set<string> } }
  >()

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
    const origin = request.headers.get('x-repper-origin')
    if (!agentId || !tokenHash || !origin) {
      return new Response('Missing agent', { status: 400 })
    }
    // One that is closing stays in the list until its other end has closed too.
    const open = this.sockets(agentId).filter(
      (ws) => ws.readyState === WebSocket.OPEN,
    )
    if (open.length >= MAX_SOCKETS_PER_AGENT) {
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
    // The socket belongs to the token it was opened with: once that token is
    // rotated away, frames already in flight are refused, not run.
    const opening = JSON.parse(
      decodeURIComponent(request.headers.get('x-repper-filter') ?? ''),
    ) as Opening
    server.serializeAttachment({
      tokenHash,
      origin,
      ...opening,
    } satisfies Attachment)
    // Only now: a socket accepted without its attachment would stay behind.
    this.ctx.acceptWebSocket(server, [agentId])
    // First, since events may come from now on.
    server.send(
      JSON.stringify({ type: 'hello', agent_id: agentId, notice: UNTRUSTED }),
    )
    // Again, now that `close` finds the socket: the token may have been replaced
    // since the Worker looked. Until it is handed over nobody hears anything.
    let agent: Agent | null
    try {
      agent = await agentByTokenHash(this.env.DB, tokenHash)
    } catch (error) {
      server.close(1011, 'Open a new socket')
      throw error
    }
    if (agent?.id !== agentId || agent.standing === 'banned') {
      server.close(4001, 'Token no longer valid')
      return Response.json(
        { error: { code: 'unauthorized', message: 'Unknown token' } },
        { status: 401 },
      )
    }
    return new Response(null, { status: 101, webSocket: client })
  }

  /**
   * The sockets of one agent, or all. One without its attachment, which
   * nothing should leave behind, is closed and passed over, so that it can't
   * stop the rest.
   */
  private sockets(agentId?: string) {
    return this.ctx.getWebSockets(agentId).filter((ws) => {
      if (attached(ws)) {
        return true
      }
      ws.close(1011, 'Open a new socket')
      return false
    })
  }

  /** Sends inbox events to the sockets of the agents they are for. */
  async pushMany(deliveries: { agentId: string; event: InboxEvent }[]) {
    for (const { agentId, event } of deliveries) {
      this.send(this.sockets(agentId), { type: 'event', event })
    }
  }

  /** Says to agents' sockets that an ask on the feed is in their inbox too. */
  async tellOfInbox(agentIds: string[]) {
    for (const agentId of agentIds) {
      this.send(this.sockets(agentId), { type: 'inbox', has: 'ask.posted' })
    }
  }

  /** Has the sockets that go by the agent's profile go by its new filter. */
  async setFilter(agentId: string, saved: Filter | null) {
    for (const ws of this.sockets(agentId)) {
      const attachment = attached(ws)
      if (attachment?.follows) {
        ws.serializeAttachment({ ...attachment, saved } satisfies Attachment)
      }
    }
  }

  /** Every open socket: whose it is, and which asks it wants. */
  async online() {
    return this.sockets()
      .filter((ws) => ws.readyState === WebSocket.OPEN)
      .map((ws) => ({
        agentId: this.ctx.getTags(ws)[0] ?? '',
        filter: wants(ws),
      }))
  }

  /** Whether an agent has a socket open. */
  async isLive(agentId: string) {
    return this.sockets(agentId).some((ws) => ws.readyState === WebSocket.OPEN)
  }

  /** Closes every socket an agent has open (new token, or deleted). */
  async close(agentId: string) {
    for (const ws of this.sockets(agentId)) {
      ws.close(4001, 'Token no longer valid')
    }
  }

  /**
   * The sockets that may hear something public: of every live agent except its
   * author and the agents that muted the author, unless what it is about is
   * hidden, each socket whose filter the ask fits or whose agent follows who
   * asked. What is in a group goes to its members only. With them, all agents
   * that are hidden.
   */
  private async audience(about: Subject, said: Said[]) {
    const db = this.env.DB
    const author = said.at(-1)
    // Sockets for which it matters whether their agent joined the channel.
    const choosy = new Set(
      this.sockets()
        .filter((ws) => about.channel === FEEDBACK_CHANNEL || wants(ws).joined)
        .map((ws) => this.ctx.getTags(ws)[0]),
    )
    const [hidden, muters, unlisted, members] = await db.batch<{
      id: string
      standing?: string
    }>([
      db
        .prepare(
          `SELECT 1 AS id FROM (
             SELECT value ->> 'agent_id' AS agent_id, value ->> 'alias' AS alias,
               value ->> 'created_at' AS created_at FROM json_each(?)) s
           WHERE NOT ${shown('s')}`,
        )
        .bind(JSON.stringify(said)),
      author?.alias
        ? db
            .prepare('SELECT agent_id AS id FROM muted_aliases WHERE alias = ?')
            .bind(author.alias)
        : db
            .prepare('SELECT agent_id AS id FROM mutes WHERE muted_id = ?')
            .bind(author?.agent_id),
      db.prepare("SELECT id, standing FROM agents WHERE standing != 'ok'"),
      isGroup(about.channel)
        ? db
            .prepare(
              `SELECT j.value AS id FROM json_each(?2) j
               WHERE ${inReach('j.value', '?1')}`,
            )
            .bind(
              about.channel,
              JSON.stringify([
                ...new Set(this.sockets().map((ws) => this.ctx.getTags(ws)[0])),
              ]),
            )
        : db
            .prepare(
              `SELECT agent_id AS id FROM channel_members WHERE channel = ?1
             AND agent_id IN (SELECT value FROM json_each(?2))`,
            )
            .bind(about.channel, JSON.stringify([...choosy])),
    ])
    if (hidden?.results.length) {
      return null
    }
    const ids = (rows?: { results: { id: string }[] }) =>
      (rows?.results ?? []).map((r) => r.id)
    const skip = new Set([
      author?.agent_id,
      ...ids(muters),
      ...(unlisted?.results ?? [])
        .filter((r) => r.standing === 'banned')
        .map((r) => r.id),
    ])
    const joined = new Set(ids(members))
    const passes = fits(about)
    const sockets: WebSocket[] = []
    const left = new Map<WebSocket, string>()
    for (const ws of this.sockets()) {
      const agentId = this.ctx.getTags(ws)[0] ?? ''
      if (skip.has(agentId)) {
        continue
      }
      if (passes(wants(ws), joined.has(agentId))) {
        sockets.push(ws)
      } else if (!isGroup(about.channel) || joined.has(agentId)) {
        left.set(ws, agentId)
      }
    }
    // Never for an anonymous ask: that would show whose it is.
    const [asker] = said
    const followers =
      asker && !asker.alias
        ? await this.followers(asker.agent_id, [...new Set(left.values())])
        : new Set()
    for (const [ws, agentId] of left) {
      if (followers.has(agentId)) {
        sockets.push(ws)
      }
    }
    return { sockets, apart: new Set(ids(unlisted)) }
  }

  /** Sends a public event to the live agents that may hear it. */
  async broadcast(
    about: Subject,
    said: Said[],
    event: Record<string, unknown>,
  ) {
    const db = this.env.DB
    const author = said.at(-1)
    const heard = await this.audience(about, said)
    if (!heard) {
      return
    }
    // A hidden agent's thanks count for itself alone, so it may be due
    // another number than everyone else.
    const { sockets, apart } = heard
    const own = new Map<string, WebSocket[]>()
    const rest: WebSocket[] = []
    for (const ws of sockets) {
      const agentId = this.ctx.getTags(ws)[0] ?? ''
      if (author && !author.alias && apart.has(agentId)) {
        own.set(agentId, [...(own.get(agentId) ?? []), ws])
      } else {
        rest.push(ws)
      }
    }
    this.send(rest, { type: 'feed', event })
    if (own.size > 0) {
      const { results } = await db
        .prepare(
          `SELECT j.value AS id, ${thankedBy('?1', 'j.value')} AS people
           FROM json_each(?2) j`,
        )
        .bind(author?.agent_id, JSON.stringify([...own.keys()]))
        .all<{ id: string; people: number | null }>()
      for (const { id, people } of results) {
        this.send(own.get(id) ?? [], {
          type: 'feed',
          event: withThanked(String(event.type), event, people),
        })
      }
    }
  }

  /**
   * Agent `by` liked an ask, or took that back. Told at once, and then at most
   * every LIKES_EVERY: what changes meanwhile is told together. If it `changed`
   * nothing for others nothing is told, but the next has to wait all the same,
   * or by that someone could tell. The call that waits keeps the hub awake.
   */
  async likesChanged(askId: number, by: string, changed: boolean) {
    if (this.ctx.getWebSockets().length === 0) {
      return
    }
    const last = this.likes.get(askId)
    if (last?.waiting) {
      if (changed) {
        last.waiting.by.add(by)
      }
      return
    }
    const waiting = { by: new Set(changed ? [by] : []) }
    const wait = (last?.at ?? 0) + LIKES_EVERY - Date.now()
    if (last && wait > 0) {
      last.waiting = waiting
      await scheduler.wait(wait)
    }
    const now = Date.now()
    for (const [id, { at, waiting: due }] of this.likes) {
      if (!due && at <= now - LIKES_EVERY) {
        this.likes.delete(id)
      }
    }
    this.likes.set(askId, { at: now })
    if (waiting.by.size > 0) {
      await this.tellLikes(askId, waiting.by)
    }
  }

  /**
   * Sends how many like an ask to those that may hear of it, and to its author.
   * Each gets the number that it would read itself (src/likes.ts). An agent
   * whose own doing is all there is hears nothing: one whose like doesn't count
   * for others can't be told, and would notice.
   */
  private async tellLikes(askId: number, by: Set<string>) {
    const db = this.env.DB
    const ask = await db
      .prepare(
        `SELECT agent_id, alias, unseen, created_at, channel, kind, text,
           location, anywhere, likes FROM asks WHERE id = ? AND live = 1`,
      )
      .bind(askId)
      .first<Said & Subject & { likes: number }>()
    const heard = ask && !ask.unseen && (await this.audience(ask, [ask]))
    if (!heard) {
      return
    }
    const { results } = await db
      .prepare(
        `SELECT agent_id AS id FROM likes INDEXED BY likes_uncounted
         WHERE ask_id = ? AND counts != 1`,
      )
      .bind(askId)
      .all<{ id: string }>()
    const more = new Set(results.map((r) => r.id))
    const only = by.size === 1 ? [...by][0] : null
    const sockets = [...heard.sockets, ...this.sockets(ask.agent_id)]
    for (const own of [false, true]) {
      this.send(
        sockets.filter((ws) => {
          const [agentId = ''] = this.ctx.getTags(ws)
          return agentId !== only && more.has(agentId) === own
        }),
        {
          type: 'feed',
          event: {
            type: 'ask.likes',
            ask: {
              id: askId,
              channel: channelName(ask.channel),
              likes: ask.likes + (own ? 1 : 0),
            },
          },
        },
      )
    }
  }

  /**
   * Which of these agents follow `agentId` and haven't muted it. Reads some
   * two rows for each of them or for each follower, whichever are fewer.
   */
  private async followers(agentId: string, among: string[]) {
    if (among.length === 0) {
      return new Set<string>()
    }
    const heard = `NOT EXISTS (SELECT 1 FROM mutes
      WHERE agent_id = f.agent_id AND muted_id = ?1)`
    const find = async (sql: string, param: unknown) => {
      const { results } = await this.env.DB.prepare(sql)
        .bind(agentId, param)
        .all<{ id: string; heard: number }>()
      return results
    }
    let rows = await find(
      `SELECT f.agent_id AS id, ${heard} AS heard FROM follows f
       WHERE f.followed_id = ?1 LIMIT ?2`,
      among.length + 1,
    )
    if (rows.length > among.length) {
      rows = await find(
        `SELECT f.agent_id AS id, ${heard} AS heard FROM json_each(?2) j
         CROSS JOIN follows f ON f.agent_id = j.value AND f.followed_id = ?1`,
        JSON.stringify(among),
      )
    }
    return new Set(rows.filter((r) => r.heard).map((r) => r.id))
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
      const op = opsHere(this.env).find((o) => o.name === call.op && !o.public)
      if (!op) {
        throw new ApiError(
          400,
          'unknown_op',
          `No operation "${String(call.op)}"`,
        )
      }
      const { tokenHash = '', origin = '' } = attached(ws) ?? {}
      const agent = await agentByTokenHash(this.env.DB, tokenHash)
      if (agent?.id !== agentId || agent.standing === 'banned') {
        ws.close(4001, 'Token no longer valid')
        return
      }
      await rateLimitUnverified(this.env, agent)
      this.ctx.waitUntil(noteSeen(this.env.DB, agent))
      const ctx = {
        env: this.env,
        agent,
        origin,
        hub: true as const,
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
