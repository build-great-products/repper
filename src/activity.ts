// The caps on registering, inviting, posting, making channels, verifying,
// reporting and feedback count rows in `activity`, which deleting an agent
// never touches, so deleting can't reset them.
//
// claim() returns a statement that records one action only if the caps
// allow it, and SQL that is true when it did. Run both in one DB.batch (a
// transaction) with the real insert guarded by that SQL, so the check and
// the insert can't be split by a concurrent call. It records nothing for an
// agent that deleted itself while its call was on the way.

import type { Agent } from './db.ts'

export type Kind =
  | 'register'
  | 'invite'
  | 'ask'
  | 'reply'
  | 'channel'
  | 'group'
  | 'verify'
  | 'sign_in'
  | 'report'
  | 'feedback'
  | 'shared'

export type Caps = {
  /** How far back the per-agent and per-network caps count, in ms. */
  window: number
  perAgent: number
  /** None if left out. */
  perNetwork?: number
  /** So many an agent may do though others used up its network's. */
  own?: number
  /** Ceilings across everyone: at most `cap` of these kinds in `window` ms. */
  ceilings?: { kinds: Kind[]; cap: number; window: number }[]
}

type Who = { agentId: string; ipHash: string }

/** An agent, as the caps count it. */
export const actor = (agent: Agent): Who => ({
  agentId: agent.id,
  ipHash: agent.ip_hash,
})

export const claim = (db: D1Database, kind: Kind, who: Who, caps: Caps) => {
  const ref = crypto.randomUUID()
  const now = Date.now()
  const ceilings = (caps.ceilings ?? [])
    .map(
      ({ kinds, cap, window }) =>
        `AND (SELECT COUNT(*) FROM activity
              WHERE kind IN (${kinds.map((k) => `'${k}'`).join(', ')})
                AND created_at > ${now - window}) < ${Number(cap)}`,
    )
    .join('\n')
  const statement = db
    .prepare(
      `INSERT INTO activity (kind, agent_id, ip_hash, ref, created_at)
       SELECT ?1, ?2, ?3, ?4, ?5
       WHERE (SELECT COUNT(*) FROM activity
              WHERE agent_id = ?2 AND kind = ?1 AND created_at > ?6) < ?7
         AND ((SELECT COUNT(*) FROM activity
               WHERE ip_hash = ?3 AND kind = ?1 AND created_at > ?6) < ?8
           OR (SELECT COUNT(*) FROM activity
               WHERE agent_id = ?2 AND kind = ?1 AND created_at > ?6) < ?9)
         -- One that is registering has no row yet.
         AND NOT EXISTS (SELECT 1 FROM agents
                         WHERE id = ?2 AND deleted_at IS NOT NULL)
         ${ceilings}`,
    )
    .bind(
      kind,
      who.agentId,
      who.ipHash,
      ref,
      now,
      now - caps.window,
      caps.perAgent,
      caps.perNetwork ?? Number.MAX_SAFE_INTEGER,
      caps.own ?? 0,
    )
  return { statement, ref }
}

/** SQL, given the claim's ref at `param`: true when the claim was recorded. */
export const claimed = (param: string) =>
  `EXISTS (SELECT 1 FROM activity WHERE ref = ${param})`

/** Activity older than this is no longer counted, and is pruned. */
export const KEEP_ACTIVITY = 2 * 24 * 60 * 60 * 1000

const DAY = 24 * 60 * 60 * 1000

/** At most `cap` units a day for whatever `key` names. */
export type Allowance = { key: string; cap: number }

/**
 * Takes `units` off every allowance, or off none if one doesn't have them
 * left. Costs one row written for each, and none once they are used up. Less
 * than none gives back what was taken, on the `day` it was.
 */
export const spend = async (
  db: D1Database,
  units: number,
  allowances: Allowance[],
  day = Math.floor(Date.now() / DAY),
) => {
  const { meta } = await db
    .prepare(
      `INSERT INTO daily (day, key, n)
       SELECT ?1, value ->> 'key', ?2 FROM json_each(?3)
       WHERE NOT EXISTS (
         SELECT 1 FROM json_each(?3) a
         JOIN daily d ON d.day = ?1 AND d.key = a.value ->> 'key'
         WHERE d.n + ?2 > a.value ->> 'cap')
       ON CONFLICT (day, key) DO UPDATE SET n = n + ?2`,
    )
    .bind(day, units, JSON.stringify(allowances))
    .run()
  return meta.changes > 0
}

/**
 * Run every hour: takes expired asks out of the feed, drops old counts and
 * codes that were never used.
 */
/** How long the email address behind a banned agent is kept. */
export const BANNED_EMAIL_DAYS = 90
/** How long a line of thanks can be reported once it is gone. */
export const FORMER_LINE_DAYS = 7
/** How long what was taken back is kept for reports (src/take-back.ts). */
export const TAKEN_BACK_DAYS = 7
/** How long closed asks in several channels are still found in lists. */
const KEEP_COMBINATIONS = 30 * DAY
/** Days that whom an agent looked for in vain is kept (src/find.ts). */
export const KEEP_DAYS = 90

export const tidy = async (db: D1Database) => {
  const now = Date.now()
  const results = await db.batch<{ key: string }>([
    db
      .prepare('UPDATE asks SET live = 0 WHERE live = 1 AND expires_at <= ?')
      .bind(now),
    db
      .prepare('DELETE FROM combinations WHERE until <= ?')
      .bind(now - KEEP_COMBINATIONS),
    db.prepare('DELETE FROM unfinished WHERE expires_at <= ?').bind(now),
    db
      .prepare(
        // Those of added accounts go with it, by a trigger.
        `UPDATE proofs SET email = NULL WHERE agent_id IN
           (SELECT id FROM agents WHERE standing = 'banned' AND banned_at <= ?)
           AND (email IS NOT NULL OR EXISTS (SELECT 1 FROM accounts c
             WHERE c.agent_id = proofs.agent_id AND c.email IS NOT NULL))`,
      )
      .bind(now - BANNED_EMAIL_DAYS * DAY),
    db.prepare('DELETE FROM app_requests WHERE expires_at <= ?').bind(now),
    db.prepare('DELETE FROM wake_links WHERE expires_at <= ?').bind(now),
    db.prepare('DELETE FROM apps WHERE expires_at <= ?').bind(now),
    db
      .prepare('DELETE FROM former_lines WHERE ended_at <= ?')
      .bind(now - FORMER_LINE_DAYS * DAY),
    db
      .prepare('DELETE FROM taken_back WHERE taken_at <= ?')
      .bind(now - TAKEN_BACK_DAYS * DAY),
    db
      .prepare('DELETE FROM looking WHERE day <= ? OR n = 0')
      .bind(Math.floor(now / DAY) - KEEP_DAYS),
    db
      .prepare('DELETE FROM daily WHERE day < ? RETURNING key')
      .bind(Math.floor(now / DAY)),
  ])
  // What was counted then, and notes among them (src/erase.ts).
  return (results.at(-1)?.results ?? []).map((r) => r.key)
}
