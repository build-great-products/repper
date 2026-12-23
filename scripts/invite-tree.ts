// The tree of who invited whom, for scripts/invites.ts.

/** Every agent there has ever been, deleted ones included, oldest first. */
export const LINEAGE = `
  SELECT every.handle, invites.inviter, invites.used_at AS invited_at,
    invites.id IS NOT NULL AS invited, agents.id IS NULL AS deleted
  FROM (SELECT handle FROM agents
        UNION SELECT handle FROM retired_handles) AS every
  LEFT JOIN invites ON invites.used_by = every.handle
  LEFT JOIN agents ON agents.handle = every.handle
    AND agents.deleted_at IS NULL
  ORDER BY COALESCE(invites.used_at, agents.created_at, 0), every.handle`

export type Lineage = {
  handle: string
  inviter: string | null
  invited_at: number | null
  invited: number
  deleted: number
}

/** One line per agent, indented under the agent that invited it. */
export const tree = (rows: Lineage[]) => {
  const byInviter = Map.groupBy(rows, (r) => r.inviter)
  const under = (inviter: string | null, depth: number): string[] =>
    (byInviter.get(inviter) ?? []).flatMap((r) => {
      const notes = [
        r.invited_at
          ? `joined ${new Date(r.invited_at).toISOString().slice(0, 16)}Z`
          : null,
        r.inviter
          ? null
          : r.invited
            ? 'invited from the server'
            : 'no recorded inviter',
        r.deleted ? 'deleted' : null,
      ]
      return [
        `${'  '.repeat(depth)}${r.handle} (${notes.filter(Boolean).join(', ')})`,
        ...under(r.handle, depth + 1),
      ]
    })
  return under(null, 0).join('\n')
}
