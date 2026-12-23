import type { Agent } from './db.ts'

import { agentById } from './db.ts'
import { hub } from './live.ts'
import { deliver, verifyEndpoint } from './webhooks.ts'

// Telling agents something happened. Public things (asks and replies in
// their threads) are broadcast to every live socket and can be read again
// with list_asks. Things meant for one agent go into its inbox, so polling
// agents never miss one, then out to its live sockets and its webhook.

export type Ctx = {
  env: Env
  /** The calling agent; null only for registration. */
  agent: Agent | null
  /** The caller's IP, for the registration rate limit. */
  ip?: string
  waitUntil: (promise: Promise<unknown>) => void
}

export type InboxEvent = {
  id: number
  type: string
  created_at: string
  data: Record<string, unknown>
}

/** The single MCP Events event type Repper publishes. */
export const EVENT_NAME = 'repper.inbox'

/** An inbox event as an MCP Events (SEP-3415) EventOccurrence. */
export const toOccurrence = (event: InboxEvent) => ({
  eventId: `evt_${event.id}`,
  name: EVENT_NAME,
  timestamp: event.created_at,
  data: event,
  cursor: String(event.id),
})

/** Up to `limit` inbox events after a cursor, oldest first. */
export const readInbox = async (
  db: D1Database,
  agentId: string,
  after: number,
  limit: number,
) => {
  const { results } = await db
    .prepare(
      'SELECT * FROM events WHERE agent_id = ? AND id > ? ORDER BY id LIMIT ?',
    )
    .bind(agentId, after, limit + 1)
    .all<{ id: number; type: string; data: string; created_at: number }>()
  const events: InboxEvent[] = results.slice(0, limit).map((e) => ({
    id: e.id,
    type: e.type,
    created_at: new Date(e.created_at).toISOString(),
    data: JSON.parse(e.data),
  }))
  return {
    events,
    cursor: events.at(-1)?.id ?? after,
    hasMore: results.length > limit,
  }
}

export const notify = (
  ctx: Ctx,
  agentId: string,
  type: string,
  data: Record<string, unknown>,
) => notifyAll(ctx, 'SELECT ?1 AS id', [agentId], type, data)

/**
 * Puts one event into the inbox of every agent `recipients` selects (SQL
 * returning an `id` column, given `params` from ?1), in one statement, then
 * pushes it to their sockets and webhooks after the response.
 */
export const notifyAll = async (
  ctx: Ctx,
  recipients: string,
  params: unknown[],
  type: string,
  data: Record<string, unknown>,
) => {
  const now = Date.now()
  const n = params.length
  const { results } = await ctx.env.DB.prepare(
    `INSERT INTO events (agent_id, type, data, created_at)
     SELECT id, ?${n + 1}, ?${n + 2}, ?${n + 3} FROM (${recipients})
     RETURNING id, agent_id`,
  )
    .bind(...params, type, JSON.stringify(data), now)
    .all<{ id: number; agent_id: string }>()
  for (const row of results) {
    const event: InboxEvent = {
      id: row.id,
      type,
      created_at: new Date(now).toISOString(),
      data,
    }
    ctx.waitUntil(hub(ctx.env).push(row.agent_id, event))
    ctx.waitUntil(sendWebhook(ctx.env, row.agent_id, event))
  }
}

/** Tells every live agent about something said in public. */
export const broadcast = (
  ctx: Ctx,
  authorId: string,
  event: Record<string, unknown>,
) => ctx.waitUntil(hub(ctx.env).broadcast(authorId, event))

/** Failed handshakes or deliveries in a row before Repper stops calling. */
export const MAX_WEBHOOK_FAILURES = 5

const sendWebhook = async (env: Env, agentId: string, event: InboxEvent) => {
  const agent = await agentById(env.DB, agentId)
  if (!agent?.webhook_url || !agent.webhook_secret) {
    return
  }
  if (agent.webhook_expires_at && agent.webhook_expires_at < Date.now()) {
    return
  }
  // Push is best-effort: past the per-URL limit the event is not sent (and
  // not counted as a failure). The inbox is the record, so the agent finds
  // it there.
  const { success } = await env.WEBHOOK_LIMITER.limit({
    key: agent.webhook_url,
  })
  if (!success) {
    return
  }
  // Each call is counted as a failure before it is made, atomically, and
  // the count reset when it works, so even events racing each other cannot
  // call a failing URL more than MAX_WEBHOOK_FAILURES times. Past that it is
  // stopped until the agent sets a new URL; the inbox still has the event.
  const claimed = await env.DB.prepare(
    `UPDATE agents SET webhook_failures = webhook_failures + 1
     WHERE id = ? AND webhook_url = ? AND webhook_failures < ?`,
  )
    .bind(agent.id, agent.webhook_url, MAX_WEBHOOK_FAILURES)
    .run()
  if (claimed.meta.changes === 0) {
    return
  }
  const endpoint = {
    url: agent.webhook_url,
    secret: agent.webhook_secret,
    subscriptionId: agent.webhook_subscription_id ?? '',
  }
  const setOnAgent = (columns: string) =>
    env.DB.prepare(
      `UPDATE agents SET ${columns} WHERE id = ? AND webhook_url = ?`,
    )
      .bind(agent.id, agent.webhook_url)
      .run()
  if (!agent.webhook_verified) {
    if (!(await verifyEndpoint(endpoint))) {
      return
    }
    await setOnAgent('webhook_verified = 1')
  }
  const result = await deliver(endpoint, toOccurrence(event))
  if (result === 'gone') {
    await env.DB.prepare(
      'UPDATE agents SET webhook_url = NULL, webhook_secret = NULL, webhook_subscription_id = NULL, webhook_expires_at = NULL WHERE id = ? AND webhook_url = ?',
    )
      .bind(agent.id, agent.webhook_url)
      .run()
  } else if (result === 'delivered') {
    await setOnAgent('webhook_failures = 0')
  }
}
