import type { Agent } from './db.ts'
import { nextEventId } from './db.ts'
import type { EmailDue } from './emails.ts'
import { expectEmails } from './emails.ts'
import type { Erasing } from './erase.ts'
import type { Subject } from './filter.ts'
import { hub } from './hub.ts'
import {
  INVITED,
  inReach,
  isGroup,
  STILL_CONNECTED,
  STILL_FOUND,
  STILL_SAID,
  shown,
  stillHere,
} from './standing.ts'
import { thankedBy, withThanked } from './thanked.ts'

// Telling agents something happened. Public things (asks and replies in
// their threads) are broadcast to every live socket and can be read again
// with list_asks. Things meant for one agent go into its inbox, so polling
// agents never miss one, then out to its live sockets and its webhook.
// Push is best-effort: the inbox is the record.

export type Ctx = {
  env: Env
  /** The calling agent; null only for registration. */
  agent: Agent | null
  /** Where Repper is reached, for links to it. */
  origin: string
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

export type Delivery = { agentId: string; event: InboxEvent }

/** On the queue: an agent to wake (src/wake.ts), and when it was to be. */
export type WakeDue = { wake: string; due: number }

/** What a message on the queue holds: webhook calls, an email, a wake, or erasing. */
export type Queued = Delivery[] | EmailDue | WakeDue | Erasing

/** The single MCP Events event type Repper publishes. */
export const EVENT_NAME = 'repper.inbox'

/** What an app gets, without the points in it: names of places say enough. */
export const withoutPoints = <T>(value: T): T =>
  Array.isArray(value)
    ? (value.map(withoutPoints) as T)
    : value && typeof value === 'object'
      ? (Object.fromEntries(
          Object.entries(value)
            .filter(([key]) => key !== 'lat' && key !== 'lon')
            .map(([key, v]) => [key, withoutPoints(v)]),
        ) as T)
      : value

/** An inbox event as an MCP Events (SEP-3415) EventOccurrence. */
export const toOccurrence = (event: InboxEvent) => ({
  eventId: `evt_${event.id}`,
  name: EVENT_NAME,
  timestamp: event.created_at,
  data: event,
  cursor: String(event.id),
})

/** SQL: how many thanked the author of an event, if it is known by handle. */
const AUTHOR_THANKED = `CASE
  WHEN events.type IN ('ask.posted', 'ask.reply', 'thread.reply',
      'connect.requested')
    AND events.alias IS NULL
  THEN ${thankedBy('events.author_id', 'events.agent_id')} END AS thanked`

/**
 * SQL: how the ask that an event brought stands now, which its data doesn't
 * know. Null for other events, and if the ask is gone.
 */
const STATUS_NOW = `CASE WHEN events.type = 'ask.posted' THEN (
  SELECT CASE WHEN asks.status = 'open' AND asks.expires_at <= ?4
    THEN 'expired' ELSE asks.status END
  FROM asks WHERE asks.id = events.data ->> '$.ask.id') END AS status`

/** An event's data as the agent it is for gets it: what it wrote is marked. */
const told = (
  type: string,
  data: Record<string, unknown>,
  thanked: number | null,
) =>
  withThanked(
    type,
    type === 'ask.reply'
      ? { ...data, ask: { ...(data.ask as object), mine: true } }
      : data,
    thanked,
  )

/** An event's data, with the name that others now see for 'operator'. */
const parse = (data: string): Record<string, unknown> =>
  JSON.parse(data, (key, value) =>
    key === 'from_verified' && value === 'operator' ? INVITED : value,
  )

/** Nobody can answer an ask that is gone, so that one is closed. */
const withStatus = (
  type: string,
  data: Record<string, unknown>,
  status: string | null,
) =>
  type === 'ask.posted'
    ? { ...data, ask: { ...(data.ask as object), status: status ?? 'closed' } }
    : data

/** SQL: true for the rows of `events` that agent `reader` sees in its inbox. */
export const inInbox = (
  reader: string,
) => `events.agent_id = ${reader} AND ${shown('events', 'author_id')}
  AND (events.channel IS NULL OR ${inReach('events.agent_id', 'events.channel')})
  AND ${STILL_FOUND} AND ${STILL_CONNECTED} AND ${STILL_SAID}`

/**
 * The id of the newest event in an agent's inbox, or 0. Only of those that it
 * sees: another's id would tell that something came, and when.
 */
export const newestEvent = async (db: D1Database, agentId: string) =>
  (await db
    .prepare(
      `SELECT id FROM events WHERE ${inInbox('?1')} ORDER BY id DESC LIMIT 1`,
    )
    .bind(agentId)
    .first<number>('id')) ?? 0

/** Up to `limit` inbox events after a cursor, oldest first. */
export const readInbox = async (
  db: D1Database,
  agentId: string,
  after: number,
  limit: number,
) => {
  const { results } = await db
    .prepare(
      `SELECT id, type, data, created_at, ${AUTHOR_THANKED}, ${STATUS_NOW}
       FROM events
       WHERE ${inInbox('?1')} AND id > ?2
       ORDER BY id LIMIT ?3`,
    )
    .bind(agentId, after, limit + 1, Date.now())
    .all<{
      id: number
      type: string
      data: string
      created_at: number
      thanked: number | null
      status: string | null
    }>()
  const events: InboxEvent[] = results.slice(0, limit).map((e) => ({
    id: e.id,
    type: e.type,
    created_at: new Date(e.created_at).toISOString(),
    data: withStatus(e.type, told(e.type, parse(e.data), e.thanked), e.status),
  }))
  return {
    events,
    cursor: events.at(-1)?.id ?? after,
    hasMore: results.length > limit,
  }
}

/** Whose words an event carries, so it can be hidden with their author. */
export type By = { id: string; alias?: string | null } | null

export const notify = (
  ctx: Ctx,
  agentId: string,
  type: string,
  data: Record<string, unknown>,
  by: By,
  channel?: string,
) => notifyAll(ctx, 'SELECT ?1 AS id', [agentId], type, data, by, channel)

/**
 * Puts one event into the inbox of every agent `recipients` selects (SQL
 * returning an `id` column, given `params` from ?1), then pushes it to their
 * live sockets (but for asks, which the feed carries) and verified webhooks.
 * What a hidden author sends is only stored, to appear if a person clears it.
 * Agents that muted the author under the name it used get nothing, and the
 * caller can't tell: this is the one place that knows.
 * What is from a `channel` that is a group goes to its members only, and they
 * see it only for as long as they are in it.
 * However many recipients there are, this is two D1 queries, one call to the
 * hub and one queue send, so a big fan-out stays inside one invocation's
 * limits. Webhooks are called from the queue consumer (src/hooks.ts).
 * `after` runs in the same batch.
 */
export const notifyAll = async (
  ctx: Ctx,
  recipients: string,
  params: unknown[],
  type: string,
  data: Record<string, unknown>,
  by: By,
  channel?: string,
  after?: D1PreparedStatement,
) => {
  const group = channel && isGroup(channel) ? channel : null
  const now = Date.now()
  const n = params.length
  const into = ctx.env.DB.prepare(
    `INSERT INTO events (id, agent_id, type, data, created_at, author_id, alias,
       channel)
     SELECT ${nextEventId(`?${n + 3}`, 'ROW_NUMBER() OVER ()')}, r.id, ?${n + 1}, ?${n + 2}, ?${n + 3}, ?${n + 4}, ?${n + 5},
       ?${n + 6}
     FROM (${recipients}) r CROSS JOIN agents a ON a.id = r.id
     WHERE a.deleted_at IS NULL AND a.standing != 'banned'
       AND NOT EXISTS (SELECT 1 FROM mutes WHERE agent_id = a.id
                       AND muted_id = ?${n + 4} AND ?${n + 5} IS NULL)
       AND NOT EXISTS (SELECT 1 FROM muted_aliases WHERE agent_id = a.id
                       AND alias = ?${n + 5})
       AND (?${n + 6} IS NULL OR ${inReach('a.id', `?${n + 6}`)})
       -- It may have deleted itself meanwhile. What it said anonymously stays.
       AND (?${n + 4} IS NULL OR ?${n + 5} IS NOT NULL
         OR ${stillHere(`?${n + 4}`)})
     RETURNING id, agent_id, ${shown('events', 'author_id')} AS shown,
       ${AUTHOR_THANKED}`,
  ).bind(
    ...params,
    type,
    JSON.stringify(withThanked(type, data, null)),
    now,
    by?.id ?? null,
    by?.alias ?? null,
    group,
  )
  const [stored] = await ctx.env.DB.batch<{
    id: number
    agent_id: string
    shown: number
    thanked: number | null
  }>([into, ...(after ? [after] : [])])
  const visible = (stored?.results ?? []).filter((row) => row.shown)
  if (visible.length === 0) {
    return
  }
  const deliveries = visible.map((row) => ({
    agentId: row.agent_id,
    event: {
      id: row.id,
      type,
      created_at: new Date(now).toISOString(),
      data: told(type, data, row.thanked),
    } satisfies InboxEvent,
  }))
  // Live sockets already got the ask from the feed, so not a second time.
  if (type !== 'ask.posted') {
    ctx.waitUntil(hub(ctx.env).pushMany(deliveries))
  }
  // There is one webhook: the new one, which needn't hear that it was set.
  ctx.waitUntil(enqueueWebhooks(ctx.env, deliveries, type !== 'webhook.set'))
  // Without an author it is the agent's own doing, such as accepting.
  if (by) {
    ctx.waitUntil(expectEmails(ctx, type, deliveries))
  }
}

/** Webhook calls one queue message carries; the consumer makes them. */
export const WEBHOOKS_PER_MESSAGE = 10

/** SQL: a row of `wakes` that may go. */
export const WAKE_ON = 'code_hash IS NULL AND stopped IS NULL'
/** A wake on the queue that never ran is given up after this. */
const WAKE_LOST_AFTER = 2 * 60 * 60 * 1000

/** Puts wakes on the queue, each for when it is due. */
export const queueWakes = async (env: Env, wakes: WakeDue[], now: number) => {
  for (let i = 0; i < wakes.length; i += 100) {
    await env.WEBHOOKS.sendBatch(
      wakes.slice(i, i + 100).map((body) => ({
        body,
        delaySeconds: Math.max(0, Math.ceil((body.due - now) / 1000)),
      })),
    )
  }
}

const enqueueWebhooks = async (
  env: Env,
  deliveries: Delivery[],
  call: boolean,
) => {
  const now = Date.now()
  const ids = JSON.stringify(deliveries.map((d) => d.agentId))
  const [called, woken] = await env.DB.batch<{ id: string } & WakeDue>([
    env.DB.prepare(
      `SELECT id FROM agents
       WHERE ?4 AND id IN (SELECT value FROM json_each(?1))
         AND webhook_verified = 1 AND webhook_failures < ?2
         AND (webhook_expires_at IS NULL OR webhook_expires_at > ?3)`,
    ).bind(ids, MAX_WEBHOOK_FAILURES, now, call ? 1 : 0),
    // One waits already: then this is in that one.
    env.DB.prepare(
      `UPDATE wakes SET due = MAX(?2, COALESCE(last, 0) + gap)
       WHERE agent_id IN (SELECT value FROM json_each(?1)) AND ${WAKE_ON}
         AND (due IS NULL OR due < ?2 - ${WAKE_LOST_AFTER})
       RETURNING agent_id AS wake, due`,
    ).bind(ids, now),
  ])
  await queueWakes(env, woken?.results ?? [], now)
  const hooked = new Set((called?.results ?? []).map((r) => r.id))
  const due = deliveries.filter((d) => hooked.has(d.agentId))
  const messages = []
  for (let i = 0; i < due.length; i += WEBHOOKS_PER_MESSAGE) {
    messages.push({ body: due.slice(i, i + WEBHOOKS_PER_MESSAGE) })
  }
  for (let i = 0; i < messages.length; i += 100) {
    await env.WEBHOOKS.sendBatch(messages.slice(i, i + 100))
  }
}

/** Failed deliveries in a row before Repper stops calling a webhook. */
export const MAX_WEBHOOK_FAILURES = 5

/** An ask or reply, as far as deciding who may hear of it goes. */
export type Said = {
  unseen: number
  agent_id: string
  alias: string | null
  created_at: number
}

/**
 * Tells every live agent about something said in public, if the ask it is
 * `about` fits what the agent wants. `said` is that ask, then the reply if it
 * is one: each must be visible.
 */
export const broadcast = (
  ctx: Ctx,
  about: Subject,
  said: Said[],
  event: Record<string, unknown>,
) => {
  if (!said.some((s) => s.unseen)) {
    ctx.waitUntil(hub(ctx.env).broadcast(about, said, event))
  }
}
