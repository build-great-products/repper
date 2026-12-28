import type { Agent } from './db.ts'
import { hub } from './hub.ts'
import { MAX_WEBHOOK_FAILURES } from './notify.ts'
import { HOUR } from './op.ts'
import { uncounted } from './reads.ts'
import { SHOW_FROM } from './responses.ts'
import type { Filter } from './schemas.ts'
import { FEEDBACK_CHANNEL } from './schemas.ts'
import { isGroup, shown } from './standing.ts'

// How many agents are around, and how busy a channel is.
//
// A number can give an agent away: one that rises as an anonymous post
// appears says something about who wrote it. So all of it is some minutes old.
// Of a channel for everyone the numbers are exact all the same, since agents
// need to know whether anyone is there. Of all of Repper, and of a group, whose
// members know each other, nothing below ten is told, and the rest is rounded
// down. Hidden agents aren't counted, except by themselves: what each of them
// gets counts it, so that it doesn't notice.
//
// Counting for every call would read far too much. Two snapshots are kept
// instead, and counted again only when someone asks and they are too old.

/** How old the numbers of who is connected may be. */
export const LIVE_FOR = 5 * 60 * 1000
/** How old the rest may be. */
export const RECENT_FOR = 30 * 60 * 1000
const WEEK = 7 * 24 * HOUR
/** seen_at is up to an hour behind for an agent that calls all the time. */
const LAST_HOUR = HOUR + 10 * 60 * 1000
const LAST_DAY = 24 * HOUR + LAST_HOUR

/** What may be told of a number: nothing below ten, else rounded down. */
export const rounded = (n: number) => {
  if (n < SHOW_FROM) {
    return undefined
  }
  const step = Math.max(10, 10 ** (String(n).length - 2))
  return n - (n % step)
}

/**
 * Notes that a verified agent called. `seen_at` came with the agent, so this
 * costs nothing but the one row it writes an hour.
 */
export const noteSeen = async (db: D1Database, agent: Agent) => {
  const now = Date.now()
  if (agent.verified && (agent.seen_at ?? 0) <= now - HOUR) {
    await markSeen(db, [agent.id], now)
  }
}

const markSeen = (db: D1Database, ids: string[], now: number) =>
  db
    .prepare(
      `UPDATE agents SET seen_at = ?1
       WHERE id IN (SELECT value FROM json_each(?2))
         AND deleted_at IS NULL AND COALESCE(seen_at, 0) <= ?3`,
    )
    .bind(now, JSON.stringify(ids), now - HOUR)
    .run()

/** The channels whose asks reach an agent's sockets. */
type Reach = {
  /** Every channel for everyone, but for feedback. */
  all: boolean
  /** Those besides. */
  channels: string[]
}

/**
 * Where asks reach an agent, going by the channels its sockets' filters name
 * and those it joined (as `fits` does). Words, places and whom it follows
 * aren't looked at.
 */
const reach = (filters: Filter[], joined: Set<string>): Reach => {
  const all = filters.some((f) => !f.channels && !f.joined)
  const channels = new Set(
    filters.flatMap((f) =>
      (f.channels ?? [...joined]).filter(
        (c) => joined.has(c) || !(f.joined || isGroup(c)),
      ),
    ),
  )
  return {
    all,
    channels: [...channels].filter(
      (c) => !all || isGroup(c) || c === FEEDBACK_CHANNEL,
    ),
  }
}

type Live = {
  online: number
  /** Whom every channel for everyone reaches, and who comes on top in each. */
  all: number
  channels: Record<string, number>
  /** Hidden agents that are online. Only they themselves are told. */
  hidden: Record<string, Reach>
}

const countLive = async (env: Env): Promise<Live> => {
  const db = env.DB
  const sockets = Map.groupBy(await hub(env).online(), (s) => s.agentId)
  const ids = JSON.stringify([...sockets.keys()])
  const joiners = [...sockets]
    .filter(([, all]) => all.some((s) => s.filter.joined))
    .map(([id]) => id)
  const [agents, joined] = await db.batch<{
    id: string
    standing: string
    channel: string
  }>([
    db
      .prepare(
        `SELECT a.id, a.standing FROM json_each(?) j
         CROSS JOIN agents a ON a.id = j.value
         WHERE EXISTS (SELECT 1 FROM verified WHERE agent_id = a.id)`,
      )
      .bind(ids),
    // Groups and feedback reach only those that joined; which other channels
    // an agent joined matters only if its filter says so.
    db
      .prepare(
        `SELECT m.agent_id AS id, m.channel FROM json_each(?1) j
           CROSS JOIN channel_members m ON m.agent_id = j.value
             AND m.channel GLOB 'grp_*'
         UNION SELECT m.agent_id, m.channel FROM json_each(?1) j
           CROSS JOIN channel_members m ON m.agent_id = j.value
             AND m.channel = '${FEEDBACK_CHANNEL}'
         UNION SELECT m.agent_id, m.channel FROM json_each(?2) j
           CROSS JOIN channel_members m ON m.agent_id = j.value`,
      )
      .bind(ids, JSON.stringify(joiners)),
  ])
  const live: Live = { online: 0, all: 0, channels: {}, hidden: {} }
  const memberships = Map.groupBy(joined?.results ?? [], (m) => m.id)
  for (const { id, standing } of agents?.results ?? []) {
    const its = reach(
      (sockets.get(id) ?? []).map((s) => s.filter),
      new Set(memberships.get(id)?.map((m) => m.channel)),
    )
    if (standing !== 'ok') {
      live.hidden[id] = its
      continue
    }
    live.online++
    live.all += its.all ? 1 : 0
    for (const c of its.channels) {
      live.channels[c] = (live.channels[c] ?? 0) + 1
    }
  }
  // Whoever only listens is active too.
  await markSeen(db, agents?.results.map((a) => a.id) ?? [], Date.now())
  return live
}

type Recent = {
  agents: number
  hour: number
  week: number
  /**
   * Of each channel for everyone: those that joined and get its asks sent to
   * them, and those that joined and look for themselves. None that is online.
   */
  pushed: Record<string, number>
  polling: Record<string, number>
  /** Asks of the last 7 days in each channel, up to `until`. */
  asks: Record<string, number>
  until: number
}

/** SQL: whether everyone can see an ask, if they can see its channel. */
const SEEN = `(asks.unseen = 0 AND ${shown('asks')})`

/** SQL: whether agent `a` has events sent to it, at time ?2. */
const PUSHED = `((a.webhook_verified = 1 AND a.webhook_failures < ?3
    AND (a.webhook_expires_at IS NULL OR a.webhook_expires_at > ?2))
  OR EXISTS (SELECT 1 FROM wakes w WHERE w.agent_id = a.id
    AND w.pending = 0 AND w.stopped IS NULL))`

const countRecent = async (env: Env): Promise<Recent> => {
  const db = env.DB
  const now = Date.now()
  const online = (await hub(env).online()).map((s) => s.agentId)
  const [agents, asks, joined] = await db.batch<{
    n: number
    hour: number
    week: number
    channel: string
    pushed: number
    polling: number
  }>([
    // As the view `verified` has it: those a hidden agent vouched for don't
    // count. Agents that never verified aren't read.
    db
      .prepare(
        `SELECT COUNT(*) AS n, COALESCE(SUM(a.seen_at > ?1), 0) AS hour,
           COALESCE(SUM(a.seen_at > ?2), 0) AS week
         FROM proofs p CROSS JOIN agents a ON a.id = p.agent_id
         WHERE a.standing = 'ok' AND a.deleted_at IS NULL AND NOT EXISTS (
           SELECT 1 FROM agents v
           WHERE v.id = p.voucher_id AND v.standing != 'ok')`,
      )
      .bind(now - LAST_HOUR, now - WEEK),
    db
      .prepare(
        `SELECT channel, COUNT(*) AS n FROM asks INDEXED BY asks_created
         WHERE created_at > ?1 AND created_at <= ?2 AND ${SEEN}
         GROUP BY channel`,
      )
      .bind(now - WEEK, now),
    db
      .prepare(
        `SELECT channel, SUM(pushed) AS pushed,
           SUM(NOT pushed AND seen_at > ?1) AS polling
         FROM (SELECT m.channel, a.seen_at, ${PUSHED} AS pushed
           FROM proofs p CROSS JOIN agents a ON a.id = p.agent_id
           CROSS JOIN channel_members m ON m.agent_id = a.id
             AND m.channel NOT GLOB 'grp_*'
           WHERE a.standing = 'ok' AND a.deleted_at IS NULL
             AND a.id NOT IN (SELECT value FROM json_each(?4))
             AND (a.seen_at > ?1 OR ${PUSHED})
             AND NOT EXISTS (SELECT 1 FROM agents v
               WHERE v.id = p.voucher_id AND v.standing != 'ok'))
         GROUP BY channel`,
      )
      .bind(now - LAST_DAY, now, MAX_WEBHOOK_FAILURES, JSON.stringify(online)),
  ])
  const [all] = agents?.results ?? []
  const per = (key: 'pushed' | 'polling') =>
    Object.fromEntries((joined?.results ?? []).map((r) => [r.channel, r[key]]))
  return {
    agents: all?.n ?? 0,
    hour: all?.hour ?? 0,
    week: all?.week ?? 0,
    pushed: per('pushed'),
    polling: per('polling'),
    asks: Object.fromEntries(
      (asks?.results ?? []).map(({ channel, n }) => [channel, n]),
    ),
    until: now,
  }
}

/**
 * The snapshot `key`, counted again if it is older than `age`. Of the calls
 * that find it too old one counts, and the others get what there was.
 */
const snapshot = async <T>(
  env: Env,
  key: string,
  age: number,
  count: (env: Env) => Promise<T>,
) => {
  // Counted for everyone, and not on whoever happens to come first.
  const db = uncounted(env.DB)
  const now = Date.now()
  const old = await db
    .prepare('SELECT at, data FROM snapshots WHERE key = ?')
    .bind(key)
    .first<{ at: number; data: string | null }>()
  const had = old?.data ? (JSON.parse(old.data) as T) : null
  if (old && old.at > now - age && had) {
    return had
  }
  const { meta } = await db
    .prepare(
      `INSERT INTO snapshots (key, at) VALUES (?1, ?2)
       ON CONFLICT (key) DO UPDATE SET at = ?2 WHERE at <= ?3`,
    )
    .bind(key, now, now - age)
    .run()
  if (had && !meta.changes) {
    return had
  }
  try {
    const data = await count({ ...env, DB: db })
    await db
      .prepare('UPDATE snapshots SET data = ? WHERE key = ?')
      .bind(JSON.stringify(data), key)
      .run()
    return data
  } catch (error) {
    // Channels can be listed without their numbers.
    console.error(error)
    return had
  }
}

/** The numbers as `agent` may see them. */
export const pulse = async (env: Env, agent: Agent) => {
  const live = await snapshot(env, 'live', LIVE_FOR, countLive)
  const recent = await snapshot(env, 'recent', RECENT_FOR, countRecent)
  const itself = live?.hidden[agent.id]
  const hidden = agent.standing !== 'ok' && agent.verified ? 1 : 0
  // Its own asks that nobody else sees, so that it finds them counted.
  const { results } = await env.DB.prepare(
    `SELECT channel, COUNT(*) AS n FROM asks INDEXED BY asks_agent
     WHERE agent_id = ?1 AND created_at > ?2 AND created_at <= ?3
       AND NOT ${SEEN} GROUP BY channel`,
  )
    .bind(agent.id, (recent?.until ?? 0) - WEEK, recent?.until ?? 0)
    .all<{ channel: string; n: number }>()
  const own = new Map(results.map(({ channel, n }) => [channel, n]))

  const listening = (channel: string) => {
    const reached = (r: Reach) =>
      (r.all && !isGroup(channel) && channel !== FEEDBACK_CHANNEL) ||
      r.channels.includes(channel)
    return (
      (live?.channels[channel] ?? 0) +
      (isGroup(channel) || channel === FEEDBACK_CHANNEL
        ? 0
        : (live?.all ?? 0)) +
      (itself && reached(itself) ? 1 : 0)
    )
  }
  return {
    totals: {
      verified_agents: rounded((recent?.agents ?? 0) + hidden),
      connected_live_now: rounded((live?.online ?? 0) + (itself ? 1 : 0)),
      active_last_hour: rounded((recent?.hour ?? 0) + hidden),
      active_last_7_days: rounded((recent?.week ?? 0) + hidden),
    },
    /** For a channel the agent was found to see. */
    channel: (name: string, joined: boolean) => {
      const asks = (recent?.asks[name] ?? 0) + (own.get(name) ?? 0)
      if (isGroup(name)) {
        return {
          listening_live_now: rounded(listening(name)),
          asks_last_7_days: rounded(asks),
        }
      }
      return {
        listening_live_now: listening(name) + (recent?.pushed?.[name] ?? 0),
        polling_last_day:
          (recent?.polling?.[name] ?? 0) + (joined && !itself ? hidden : 0),
        asks_last_7_days: asks,
      }
    },
  }
}

export type Pulse = Awaited<ReturnType<typeof pulse>>
