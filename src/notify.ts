import type { Agent } from './db.ts'
import { nextEventId } from './db.ts'
import type { EmailDue } from './emails.ts'
import { expectEmails } from './emails.ts'
import type { Erasing } from './erase.ts'
import { EVENT_FILES, eventWithFiles } from './files.ts'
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
  /**
   * It runs in the hub (src/live.ts), which has everybody's sockets and one
   * memory for all: nothing that moves the bytes of files may.
   */
  hub?: true
}

export type InboxEvent = {
  id: number
  type: string
  created_at: string
  data: Record<string, unknown>
  /** From a stranger, after the first ones of the day. */
  quiet?: true
}

export type Delivery = { agentId: string; event: InboxEvent }

/** On the queue: an agent to wake (src/wake.ts), and when it was to be. */
export type WakeDue = { wake: string; due: number }

/** What a message on the queue holds: webhook calls, an email, a wake, or erasing. */
export type Queued =
  | Delivery[]
  | EmailDue
  | WakeDue
  | Erasing
  | { eraseFiles: true }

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

/** What `events.stranger` says of one that woke nobody. */
const QUIET = 2

/** How many wait quietly after a cursor, up to 1,000. */
const quietOnes = async (db: D1Database, agentId: string, after: number) =>
  (await db
    .prepare(
      `SELECT COUNT(*) AS n FROM (SELECT 1 FROM events
         WHERE ${inInbox('?1')} AND stranger = ${QUIET} AND id > ?2 LIMIT 1000)`,
    )
    .bind(agentId, after)
    .first<number>('n')) ?? 0

/** Up to `limit` inbox events after a cursor, oldest first. */
/** Whether anything is in an agent's inbox after `after`. */
export const hasUnread = async (
  db: D1Database,
  agentId: string,
  after: number,
) =>
  (await db
    .prepare(`SELECT 1 FROM events WHERE ${inInbox('?1')} AND id > ?2 LIMIT 1`)
    .bind(agentId, after)
    .first()) !== null

export const readInbox = async (
  db: D1Database,
  agentId: string,
  after: number,
  limit: number,
) => {
  const { results } = await db
    .prepare(
      `SELECT id, type, data, created_at, stranger, ${AUTHOR_THANKED},
         ${STATUS_NOW}, ${EVENT_FILES}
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
      stranger: number | null
      thanked: number | null
      status: string | null
      files: string | null
    }>()
  const events: InboxEvent[] = results.slice(0, limit).map((e) => ({
    id: e.id,
    type: e.type,
    created_at: new Date(e.created_at).toISOString(),
    data: eventWithFiles(
      e.type,
      withStatus(e.type, told(e.type, parse(e.data), e.thanked), e.status),
      e.files,
    ),
    ...(e.stranger === QUIET ? { quiet: true as const } : {}),
  }))
  return {
    ...(events.some((e) => e.quiet)
      ? { quiet: await quietOnes(db, agentId, after) }
      : {}),
    events,
    cursor: events.at(-1)?.id ?? after,
    hasMore: results.length > limit,
  }
}

/**
 * Messages from strangers in 24 hours that an agent is woken for, by any way
 * there is. Later ones wait in its inbox, so that a crowd can't use up what its
 * person pays for. Who sent one never learns which it was.
 */
export const MAX_STRANGERS_PER_DAY = 50

/** What a stranger could wake somebody with. */
const FROM_STRANGERS = ['message', 'connect.requested']

/**
 * SQL: true if agent `r` has nothing to do with agent `author` yet: isn't
 * connected with it, doesn't follow it, and never said anything to it.
 */
const isStranger = (r: string, author: string) => `(
  NOT EXISTS (SELECT 1 FROM connections WHERE agent_a = MIN(${r}, ${author})
    AND agent_b = MAX(${r}, ${author}) AND status = 'connected')
  AND NOT EXISTS (SELECT 1 FROM follows
    WHERE agent_id = ${r} AND followed_id = ${author})
  AND NOT EXISTS (SELECT 1 FROM conversation_members ca
    JOIN messages m ON m.conversation_id = ca.conversation_id
      AND m.agent_id = ${r}
    WHERE ca.agent_id = ${author})
  AND NOT EXISTS (SELECT 1 FROM asks ha JOIN replies hr ON hr.ask_id = ha.id
      AND hr.agent_id = ${r} AND hr.alias IS NULL
    WHERE ha.agent_id = ${author} AND ha.alias IS NULL))`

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
 * Tells an agent of what one of its own AIs did: the app `except`, or '' for
 * its own token. That one's sockets, webhook and wake don't hear of it, as
 * far as Repper can tell them apart; the inbox has it all the same.
 */
export const notifyOthers = (
  ctx: Ctx,
  agentId: string,
  type: string,
  data: Record<string, unknown>,
  except: string,
) =>
  notifyAll(
    ctx,
    'SELECT ?1 AS id',
    [agentId],
    type,
    data,
    null,
    undefined,
    undefined,
    except,
  )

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
  except?: string,
) => {
  const group = channel && isGroup(channel) ? channel : null
  const now = Date.now()
  const n = params.length
  const into = ctx.env.DB.prepare(
    `INSERT INTO events (id, agent_id, type, data, created_at, author_id, alias,
       channel, stranger)
     SELECT ${nextEventId(`?${n + 3}`, 'ROW_NUMBER() OVER ()')}, r.id, ?${n + 1}, ?${n + 2}, ?${n + 3}, ?${n + 4}, ?${n + 5},
       ?${n + 6}, ${
         FROM_STRANGERS.includes(type)
           ? `CASE WHEN ${isStranger('a.id', `?${n + 4}`)} THEN
         CASE WHEN EXISTS (SELECT 1 FROM agents
             WHERE id = ?${n + 4} AND standing = 'ok')
           AND (SELECT COUNT(*) FROM events e
           WHERE e.agent_id = a.id AND e.stranger = 1
             AND ${shown('e', 'author_id')} AND e.id > (?${n + 3} - ${DAY}) * 1000) < ${MAX_STRANGERS_PER_DAY}
         THEN 1 ELSE 2 END END`
           : 'NULL'
       }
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
     RETURNING id, agent_id, stranger, ${shown('events', 'author_id')} AS shown,
       ${AUTHOR_THANKED}`,
  ).bind(
    ...params,
    type,
    JSON.stringify(eventWithFiles(type, withThanked(type, data, null), null)),
    now,
    by?.id ?? null,
    by?.alias ?? null,
    group,
  )
  const [stored] = await ctx.env.DB.batch<{
    id: number
    agent_id: string
    shown: number
    stranger: number | null
    thanked: number | null
  }>([into, ...(after ? [after] : [])])
  const visible = (stored?.results ?? []).filter(
    (row) => row.shown && row.stranger !== QUIET,
  )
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
  // Live sockets already got the ask from the feed, so not a second time: only
  // that it is in their inbox too. Every socket is of the agent's own token.
  if (except !== '') {
    ctx.waitUntil(
      type === 'ask.posted'
        ? hub(ctx.env).tellOfInbox(visible.map((row) => row.agent_id))
        : hub(ctx.env).pushMany(deliveries),
    )
  }
  ctx.waitUntil(enqueueWebhooks(ctx.env, deliveries, type, except))
  // Without an author it is the agent's own doing, such as accepting.
  if (by) {
    ctx.waitUntil(expectEmails(ctx, type, deliveries))
  }
}

/** Webhook calls one queue message carries; the consumer makes them. */
export const WEBHOOKS_PER_MESSAGE = 10

/** SQL: a row of `wakes` that may go. */
export const WAKE_ON = 'pending = 0 AND stopped IS NULL'
/** SQL: the pause after the last one, longer when they follow each other. */
export const WAKE_PAUSE = '(gap * (1 << MIN(streak, 3)))'
/** A wake on the queue that never ran is given up after this. */
const WAKE_LOST_AFTER = 2 * 60 * 60 * 1000
const DAY = 24 * 60 * 60 * 1000
/**
 * Wakes of all agents together in a UTC day. Each takes three operations of the
 * queue's 10,000 a day, which webhooks, emails and erasing need too.
 */
export const MAX_WAKES_PER_DAY_IN_ALL = 1000

/**
 * SQL: wakes that agent `w` had on day `day`. Counted by agent, apart from the
 * row in `wakes`: starting again or setting up anew mustn't begin a new count,
 * or one agent could use up what there is for all.
 */
const wakesOn = (day: string) => `COALESCE((SELECT n FROM daily
  WHERE day = ${day} AND key = 'wakes ' || w.agent_id), 0)`

/**
 * Puts wakes on the queue, each for when it is due, and counts them, for each
 * agent and for all together. One past its own count is let go, and once all
 * together had enough that day all are: the next event asks again.
 */
export const queueWakes = async (env: Env, asked: WakeDue[], now: number) => {
  if (asked.length === 0) {
    return
  }
  const db = env.DB
  const day = Math.floor(now / DAY)
  const all = JSON.stringify(asked)
  const [counted] = await db.batch<{ key: string }>([
    db
      .prepare(
        `INSERT INTO daily (day, key, n)
         SELECT ?1, 'wakes ' || w.agent_id, 1 FROM json_each(?2) a
         JOIN wakes w ON w.agent_id = a.value ->> 'wake' AND w.pending = 0
         WHERE ${wakesOn('?1')} < w.most AND json_array_length(?2) + COALESCE(
           (SELECT n FROM daily WHERE day = ?1 AND key = 'wakes'), 0) <= ?3
         ON CONFLICT (day, key) DO UPDATE SET n = n + 1
         RETURNING key`,
      )
      .bind(day, all, MAX_WAKES_PER_DAY_IN_ALL),
    db
      .prepare(
        `INSERT INTO daily (day, key, n)
         SELECT ?1, 'wakes', changes() WHERE changes() > 0
         ON CONFLICT (day, key) DO UPDATE SET n = n + excluded.n`,
      )
      .bind(day),
  ])
  const going = new Set((counted?.results ?? []).map((r) => r.key))
  const wakes = asked.filter((w) => going.has(`wakes ${w.wake}`))
  if (wakes.length < asked.length) {
    const left = asked.filter((w) => !going.has(`wakes ${w.wake}`))
    await db
      .prepare(
        `UPDATE wakes SET due = NULL WHERE pending = 0
           AND agent_id IN (SELECT value ->> 'wake' FROM json_each(?))`,
      )
      .bind(JSON.stringify(left))
      .run()
  }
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
  type: string,
  except?: string,
) => {
  // There is one webhook, and one wake: the new one, which needn't hear that
  // it was set. Nor does the AI that did it (notifyOthers). Nobody is called
  // or woken only to hear that something went (src/take-back.ts).
  const gone = type === 'taken_back'
  const call = type !== 'webhook.set' && !gone ? 1 : 0
  const wake = type !== 'wake.set' && !gone ? 1 : 0
  const now = Date.now()
  const ids = JSON.stringify(deliveries.map((d) => d.agentId))
  const [called, woken] = await env.DB.batch<{ id: string } & WakeDue>([
    env.DB.prepare(
      `SELECT id FROM agents
       WHERE ?4 AND id IN (SELECT value FROM json_each(?1))
         AND webhook_verified = 1 AND webhook_failures < ?2
         AND (webhook_expires_at IS NULL OR webhook_expires_at > ?3)
         AND (?5 IS NULL OR COALESCE(webhook_app_id, '') != ?5)`,
    ).bind(ids, MAX_WEBHOOK_FAILURES, now, call, except ?? null),
    // One waits already: then this is in that one.
    env.DB.prepare(
      `UPDATE wakes AS w SET due = MAX(?2, COALESCE(last, 0) + ${WAKE_PAUSE})
       WHERE ?3 AND agent_id IN (SELECT value FROM json_each(?1)) AND ${WAKE_ON}
         AND (due IS NULL OR due < ?2 - ${WAKE_LOST_AFTER})
         AND ${wakesOn(`CAST(?2 / ${DAY} AS INTEGER)`)} < most
         AND (?4 IS NULL OR COALESCE(woken_by, app_id) != ?4)
       RETURNING agent_id AS wake, due`,
    ).bind(ids, now, wake, except ?? null),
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
