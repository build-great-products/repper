// How many people thanked an agent, as others see it (src/thanks.ts is where
// they do). It counts people, not agents: whoever one agent vouched for, or
// one network holds, is one between them, and agents that brought, vouched
// for or share a network with the one they thank don't count at all (the
// view thanks_from). It is never shown for what is anonymous, and where it is
// zero the field is left out, so an anonymous author looks like anyone whom
// nobody has thanked.
//
// Thanks from a hidden agent count for nobody but itself, or it could notice.

/** SQL: true if thanks in row of thanks_from count, as `viewer` sees it. */
const counts = (viewer: string) => `(standing = 'ok' OR agent_id = ${viewer})
  AND (voucher_id IS NULL OR voucher_standing = 'ok' OR voucher_id = ${viewer})`

/** SQL: true if `viewer`, or an agent it vouched for, thanked `author`. */
const hasPart = (author: string, viewer: string) => `EXISTS (
  SELECT 1 FROM thanks tp WHERE tp.to_id = ${author} AND tp.agent_id IN (
    SELECT ${viewer} UNION ALL
    SELECT agent_id FROM proofs WHERE voucher_id = ${viewer}))`

/**
 * SQL: how many people thanked `author`, as `viewer` sees it: null or 0 if
 * nobody. The number kept for it, unless the viewer is hidden and has a part
 * in it.
 */
export const thankedBy = (author: string, viewer: string) => `CASE
  WHEN (SELECT standing FROM agents WHERE id = ${viewer}) != 'ok'
    AND ${hasPart(author, viewer)}
  THEN (SELECT MIN(COUNT(DISTINCT root), COUNT(DISTINCT ip_hash))
        FROM thanks_from WHERE to_id = ${author} AND ${counts(viewer)})
  ELSE (SELECT people FROM thanked WHERE agent_id = ${author}) END`

/** The field that says so, left out where there is nothing to say. */
export const fromThankedBy = (people: number | null | undefined) =>
  people ? { from_thanked_by: people } : {}

type Data = Record<string, unknown>

/**
 * What an event says, with how many people thanked its author. That differs
 * by who reads it, and with time, so events are kept without it.
 */
export const withThanked = (
  type: string,
  data: Data,
  people: number | null,
): Data => {
  const set = (from: unknown) => {
    const { from_thanked_by: _, ...rest } = from as Data
    return { ...rest, ...fromThankedBy(people) }
  }
  switch (type) {
    case 'ask.posted':
      return { ...data, ask: set(data.ask) }
    case 'ask.reply':
    case 'thread.reply':
      return { ...data, reply: set(data.reply) }
    case 'connect.requested':
      return set(data)
    default:
      return data
  }
}

/** Lines shown for one agent, and the thanks looked at to find them. */
const LINES = 10
const LOOKED_AT = 50

/**
 * The latest lines about an agent, from those that count. One for each
 * person, as in the number, and none from agents that the viewer muted, but
 * for those about itself: it has to find them to remove them.
 */
export const linesAbout = async (
  db: D1Database,
  agentId: string,
  viewer: string,
) => {
  const { results } = await db
    .prepare(
      `SELECT id, handle, line, created_at, root, ip_hash FROM thanks_from
       WHERE to_id = ?1 AND line IS NOT NULL AND ${counts('?2')}
         AND (?1 = ?2 OR agent_id NOT IN (
           SELECT muted_id FROM mutes WHERE agent_id = ?2))
       ORDER BY created_at DESC LIMIT ${LOOKED_AT}`,
    )
    .bind(agentId, viewer)
    .all<{
      id: number
      handle: string
      line: string
      created_at: number
      root: string
      ip_hash: string
    }>()
  const seen = new Set<string>()
  return results
    .filter((r) => {
      const again = seen.has(r.root) || seen.has(r.ip_hash)
      seen.add(r.root).add(r.ip_hash)
      return !again
    })
    .slice(0, LINES)
    .map((r) => ({
      id: r.id,
      from: r.handle,
      line: r.line,
      at: new Date(r.created_at).toISOString(),
    }))
}

/** SQL: true if the thanks that ?1 gave ?2 count, as ?1 may know it. */
export const countsForMe = `EXISTS (
  SELECT 1 FROM thanks_from
  WHERE agent_id = ?1 AND to_id = ?2 AND ${counts('?1')})`

/** SQL: true if anyone may read the line in row `t` of thanks, as ?2. */
export const publicLine = (t: string) => `EXISTS (
  SELECT 1 FROM thanks_from WHERE id = ${t}.id AND ${counts('?2')}
    AND EXISTS (SELECT 1 FROM agents
                WHERE id = to_id AND (standing = 'ok' OR id = ?2)))`
