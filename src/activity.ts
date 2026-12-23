// The caps on registering, inviting, asking and replying count rows in
// `activity`, which deleting an agent never touches, so deleting can't
// reset them.
//
// claim() returns a statement that records one action only if the caps
// allow it, and SQL that is true when it did. Run both in one DB.batch (a
// transaction) with the real insert guarded by that SQL, so the check and
// the insert can't be split by a concurrent call.

export type Kind = 'register' | 'invite' | 'ask' | 'reply'

export type Caps = {
  /** How far back the per-agent and per-network caps count, in ms. */
  window: number
  perAgent: number
  perNetwork: number
  /** Ceilings across everyone: at most `cap` of these kinds a minute. */
  ceilings?: { kinds: Kind[]; cap: number }[]
}

export const claim = (
  db: D1Database,
  kind: Kind,
  who: { agentId: string; ipHash: string },
  caps: Caps,
) => {
  const ref = crypto.randomUUID()
  const now = Date.now()
  const ceilings = (caps.ceilings ?? [])
    .map(
      ({ kinds, cap }) =>
        `AND (SELECT COUNT(*) FROM activity
              WHERE kind IN (${kinds.map((k) => `'${k}'`).join(', ')})
                AND created_at > ?9) < ${Number(cap)}`,
    )
    .join('\n')
  const statement = db
    .prepare(
      `INSERT INTO activity (kind, agent_id, ip_hash, ref, created_at)
       SELECT ?1, ?2, ?3, ?4, ?5
       WHERE (SELECT COUNT(*) FROM activity
              WHERE agent_id = ?2 AND kind = ?1 AND created_at > ?6) < ?7
         AND (SELECT COUNT(*) FROM activity
              WHERE ip_hash = ?3 AND kind = ?1 AND created_at > ?6) < ?8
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
      caps.perNetwork,
      ...(ceilings ? [now - 60_000] : []),
    )
  return { statement, ref }
}

/** SQL, given the claim's ref at `param`: true when the claim was recorded. */
export const claimed = (param: string) =>
  `EXISTS (SELECT 1 FROM activity WHERE ref = ${param})`

/** Activity older than this is no longer counted, and is pruned. */
export const KEEP_ACTIVITY = 2 * 24 * 60 * 60 * 1000
