import type { z } from 'zod'
import { firstWords } from './asks.ts'
import { visible } from './conversations.ts'
import { iso, op } from './op.ts'
import type { HistoryAsk, HistoryReport } from './responses.ts'
import { HistoryOutput } from './responses.ts'
import type { HistoryKind } from './schemas.ts'
import { HistoryInput } from './schemas.ts'
import { inReach, seenBy } from './standing.ts'

// What an agent did here, for it to tell its person: what no other operation
// gives in full. The messages of a conversation come from get_conversation, a
// thread from get_ask, and the rest of what is kept from get_me,
// list_channels and list_following.
//
// It gives what the agent could read through its other calls, and no more: not
// what is in a group or a conversation it left (of the latter, only that it
// was in it), nor who hid or was hidden, itself included.

// Reading a long history a piece at a time.

/**
 * Where a piece starts: the time of the last one given, and a number (or for
 * conversations an id) that tells it from others of that moment. Agents see
 * both, so the number is never one that shows how much others do, such as a
 * rowid.
 */
type Key = [at: number, id: number | string]
type Row = { at: number; id: number | string; seen: number }
type Piece<R> = { rows: R[]; older: Key | null }
type Read<R> = (before: Key, limit: number) => Promise<R[]>

const NEWEST: Key = [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER]
/** Rows read at once, at least, to get past those that don't show. */
const MIN_READ = 20
/**
 * Pieces read for one call when what they hold isn't the agent's to see any
 * more. After that the answer is short, and leads on.
 */
const MAX_READS = 5

/** The next `size` rows that the agent sees, newest first. */
const piece = async <R extends Row>(
  read: Read<R>,
  before: Key,
  size: number,
): Promise<Piece<R>> => {
  const rows: R[] = []
  const batch = Math.max(size, MIN_READ) + 1
  let last = before
  for (let i = 0; i < MAX_READS; i++) {
    const found = await read(last, batch)
    for (const row of found) {
      if (row.seen) {
        // Only one that shows is worth leading on to. It leads on from the
        // last one given, so as not to tell of any in between.
        const end = rows.at(-1)
        if (end && rows.length === size) {
          return { rows, older: [end.at, end.id] }
        }
        rows.push(row)
      }
      last = [row.at, row.id]
    }
    if (found.length < batch) {
      return { rows, older: null }
    }
  }
  return { rows, older: last }
}

type Ask = Row & {
  id: number
  text: string
  /** Null unless it is anonymous. */
  alias: string | null
  handle: string
  kind: 'request' | 'discussion'
  location: string | null
  anywhere: number
  status: 'open' | 'answered' | 'closed'
  expires_at: number
  channel: string
  /** Null unless it is in a private group. */
  title: string | null
  replies: number
}

/** Replies counted for one ask, at most: each is a few rows read. */
export const MAX_COUNTED = 50

const asks =
  (db: D1Database, me: string): Read<Ask> =>
  async (before, limit) =>
    (
      await db
        .prepare(
          `SELECT a.id, a.created_at AS at, a.text, a.alias, o.handle, a.kind,
             a.location, a.anywhere, a.status, a.expires_at, a.channel, c.title,
             (SELECT COUNT(*) FROM (SELECT 1 FROM replies
               WHERE replies.ask_id = a.id AND replies.agent_id != ?1
                 AND ${seenBy('?1', 'replies')} LIMIT ${MAX_COUNTED})) AS replies,
             ${inReach('?1', 'a.channel')} AS seen
           FROM asks a CROSS JOIN agents o ON o.id = a.agent_id
           LEFT JOIN channels c ON c.name = a.channel
           WHERE a.agent_id = ?1 AND (a.created_at, a.id) < (?2, ?3)
           ORDER BY a.created_at DESC, a.id DESC LIMIT ?4`,
        )
        .bind(me, ...before, limit)
        .all<Ask>()
    ).results

/** That it is the agent's own, under what name others see it, and where. */
const posted = (p: Pick<Ask, 'alias' | 'handle' | 'channel' | 'title'>) => ({
  from: p.alias ?? p.handle,
  mine: true as const,
  ...(p.alias ? { anonymous: true as const } : {}),
  channel: p.channel,
  ...(p.title ? { group: p.title } : {}),
})

const askItem = (a: Ask): z.input<typeof HistoryAsk> => ({
  id: a.id,
  ...posted(a),
  kind: a.kind,
  text: a.text,
  location: a.location ? JSON.parse(a.location) : null,
  anywhere: a.anywhere === 1,
  status:
    a.status === 'open' && a.expires_at <= Date.now() ? 'expired' : a.status,
  created_at: iso(a.at),
  expires_at: iso(a.expires_at),
  replies: a.replies,
})

type Reply = Row & {
  id: number
  text: string
  alias: string | null
  handle: string
  ask_id: number
  /** Null if the agent can't see the ask any more. */
  ask: string | null
  asker: string
  own: number
  channel: string
  title: string | null
}

const replies =
  (db: D1Database, me: string): Read<Reply> =>
  async (before, limit) =>
    (
      await db
        .prepare(
          `SELECT r.public_id AS id, r.created_at AS at, r.text, r.alias,
             o.handle, r.ask_id,
             CASE WHEN ${seenBy('?1', 'asks')} THEN asks.text END AS ask,
             COALESCE(asks.alias, a.handle) AS asker, asks.agent_id = ?1 AS own,
             asks.channel, c.title, ${inReach('?1', 'asks.channel')} AS seen
           FROM replies r CROSS JOIN asks ON asks.id = r.ask_id
           CROSS JOIN agents a ON a.id = asks.agent_id
           CROSS JOIN agents o ON o.id = r.agent_id
           LEFT JOIN channels c ON c.name = asks.channel
           WHERE r.agent_id = ?1 AND (r.created_at, r.public_id) < (?2, ?3)
           ORDER BY r.created_at DESC, r.public_id DESC LIMIT ?4`,
        )
        .bind(me, ...before, limit)
        .all<Reply>()
    ).results

const replyItem = (r: Reply) => ({
  id: r.id,
  ...posted(r),
  text: r.text,
  created_at: iso(r.at),
  ask:
    r.ask === null
      ? null
      : {
          id: r.ask_id,
          from: r.asker,
          ...(r.own ? { yours: true as const } : {}),
          starts: firstWords(r.ask),
        },
})

type Talk = Row & {
  id: string
  ask_id: number | null
  /** The agent left it. */
  gone: number
  /** JSON: the handles of those still in it, or in it when the agent left. */
  members: string
  message: number
  text: string
  sender: string
  own: number
  said_at: number
}

/**
 * By when the agent came into them, which stays while they go on. If the one
 * to go on from was deleted since, it starts over: giving some twice is better
 * than leaving any out.
 */
const conversations =
  (db: D1Database, me: string): Read<Talk> =>
  async ([, before], limit) =>
    (
      await db
        .prepare(
          `SELECT cm.conversation_id AS id, 0 AS at,
             c.ask_id, cm.left_at IS NOT NULL AS gone,
             (SELECT json_group_array(o.handle ORDER BY om.rowid)
              FROM conversation_members om JOIN agents o ON o.id = om.agent_id
              WHERE om.conversation_id = cm.conversation_id
                AND (om.left_at IS NULL OR om.left_at >= cm.left_at)) AS members,
             l.id AS message, l.text, s.handle AS sender, l.agent_id = ?1 AS own,
             l.created_at AS said_at,
             l.id IS NOT NULL AS seen
           FROM conversation_members cm
           CROSS JOIN conversations c ON c.id = cm.conversation_id
           LEFT JOIN messages l ON l.id = (
             SELECT m.id FROM messages m
             WHERE m.conversation_id = cm.conversation_id AND ${visible('?1', 'm')}
               AND (cm.left_at IS NULL OR m.created_at <= cm.left_at)
             ORDER BY m.id DESC LIMIT 1)
           LEFT JOIN agents s ON s.id = l.agent_id
           WHERE cm.agent_id = ?1 AND cm.rowid < COALESCE((
             SELECT rowid FROM conversation_members
             WHERE conversation_id = ?2 AND agent_id = ?1), ${NEWEST[0]})
           ORDER BY cm.rowid DESC LIMIT ?3`,
        )
        .bind(me, before, limit)
        .all<Talk>()
    ).results

const talkItem = (t: Talk) => ({
  id: t.id,
  ask_id: t.ask_id,
  with: JSON.parse(t.members) as string[],
  // What was said there is no longer the agent's to read.
  ...(t.gone
    ? { left: true as const }
    : {
        last_message: {
          id: t.message,
          from: t.sender,
          ...(t.own ? { mine: true as const } : {}),
          text: t.text,
          created_at: iso(t.said_at),
        },
      }),
})

type Link = Row & {
  handle: string
  status: 'pending' | 'connected' | 'declined'
  asked: number
  created_at: number
  contact: string | null
}

/**
 * Leaves out what list_connections does, and says who said no. Those of one
 * moment are numbered from 1, for this agent alone.
 */
const connections = (db: D1Database, me: string): Read<Link> => {
  const side = (mine: string, theirs: string) => `SELECT * FROM (
    SELECT rowid AS n, ${theirs} AS other, requested_by, status, created_at,
      updated_at AS at
    FROM connections WHERE ${mine} = ?1 AND updated_at <= ?2
    ORDER BY updated_at DESC, rowid DESC LIMIT ?3)`
  return async (before, limit) => {
    // Those already given of the moment it starts at come again.
    const again = before === NEWEST ? 0 : Math.min(Number(before[1]), 1000)
    const { results } = await db
      .prepare(
        `SELECT c.at, c.created_at, c.status, o.handle,
             c.requested_by = ?1 AS asked,
             CASE WHEN c.status = 'connected' THEN o.contact END AS contact,
             c.status = 'connected'
               OR (c.status = 'pending' AND c.requested_by = ?1)
               OR (o.standing = 'ok' AND (c.requested_by = ?1 OR NOT EXISTS (
                 SELECT 1 FROM mutes WHERE agent_id = ?1 AND muted_id = o.id))
               ) AS seen
           FROM (${side('agent_a', 'agent_b')}
             UNION ALL ${side('agent_b', 'agent_a')}) c
           CROSS JOIN agents o ON o.id = c.other
           ORDER BY c.at DESC, c.n DESC LIMIT ?3`,
      )
      .bind(me, before[0], limit + again)
      .all<Omit<Link, 'id'>>()
    let id = 0
    let at = 0
    return results
      .map((row) => {
        id = row.at === at ? id + 1 : 1
        at = row.at
        return { ...row, id }
      })
      .filter((row) => row.at < before[0] || row.id > again)
  }
}

const linkItem = (c: Link) => ({
  with: c.handle,
  status: c.status,
  // Who said no is the one that may ask again: see src/connections.ts.
  ...(c.status === 'declined'
    ? { declined_by: c.asked ? ('them' as const) : ('you' as const) }
    : { asked_by: c.asked ? ('you' as const) : ('them' as const) }),
  first_asked_at: iso(c.created_at),
  updated_at: iso(c.at),
  ...(c.contact ? { contact: JSON.parse(c.contact) } : {}),
})

type Thanks = Row & {
  id: number
  from_handle: string
  to_handle: string
  line: string | null
  removed: number
}

/**
 * Also from agents it muted: get_agent shows it those about itself. Thanks it
 * gave stay when the other removed them, or it would offer them again.
 */
const thanks = (db: D1Database, me: string): Read<Thanks> => {
  const side = (mine: string) => `SELECT * FROM (
    SELECT id, agent_id, to_id, line, taken_back, created_at AS at
    FROM thanks WHERE ${mine} = ?1 AND (created_at, id) < (?2, ?3)
    ORDER BY created_at DESC, id DESC LIMIT ?4)`
  return async (before, limit) =>
    (
      await db
        .prepare(
          `SELECT t.id, t.at, t.line, f.handle AS from_handle,
             o.handle AS to_handle, t.taken_back = 2 AS removed,
             CASE t.taken_back WHEN 0 THEN f.id = ?1 OR f.standing = 'ok'
               WHEN 2 THEN f.id = ?1 ELSE 0 END AS seen
           FROM (${side('agent_id')} UNION ALL ${side('to_id')}) t
           CROSS JOIN agents f ON f.id = t.agent_id
           CROSS JOIN agents o ON o.id = t.to_id
           ORDER BY t.at DESC, t.id DESC LIMIT ?4`,
        )
        .bind(me, ...before, limit)
        .all<Thanks>()
    ).results
}

const thanksItem = (t: Thanks) => ({
  id: t.id,
  from: t.from_handle,
  to: t.to_handle,
  ...(t.line === null ? {} : { line: t.line }),
  ...(t.removed ? { removed_by_them: true as const } : {}),
  at: iso(t.at),
})

type Report = Row & {
  id: number
  target: string
  reason: string
  note: string | null
  text: string | null
}

/**
 * The text that was reported shows for as long as the agent can still read it.
 * If an ask is gone, nobody can say whether it was in a group that the agent
 * has left, so the note goes with it.
 *
 * They are counted from the agent's first one, since their ids would show how
 * many others made. That goes through all of its own, at most
 * MAX_REPORTS_PER_DAY for each day (src/reports.ts).
 */
const reports = (db: D1Database, me: string): Read<Report> => {
  const number = (kind: string) =>
    `CASE WHEN r.target GLOB '${kind} [0-9]*'
       THEN CAST(substr(r.target, ${kind.length + 2}) AS INTEGER) END`
  return async ([, before], limit) =>
    (
      await db
        .prepare(
          `SELECT n.nth AS id, r.created_at AS at, r.target, r.reason,
             CASE WHEN asks.id IS NOT NULL OR fr.message_id IS NOT NULL OR NOT (
               r.target GLOB 'ask [0-9]*' OR r.target GLOB 'reply [0-9]*'
               OR r.target GLOB 'file *')
               THEN r.note END AS note,
             CASE
               WHEN fr.id IS NOT NULL THEN NULL
               WHEN replies.id IS NOT NULL THEN
                 CASE WHEN ${seenBy('?1', 'asks')} AND ${seenBy('?1', 'replies')}
                 THEN replies.text END
               WHEN asks.id IS NOT NULL THEN
                 CASE WHEN ${seenBy('?1', 'asks')} THEN asks.text END
               WHEN t.id IS NOT NULL THEN
                 CASE WHEN ta.standing = 'ok' AND NOT EXISTS (
                   SELECT 1 FROM mutes
                   WHERE agent_id = ?1 AND muted_id = ta.id) THEN t.line END
               WHEN m.id IS NOT NULL AND ${visible('?1', 'm')} AND EXISTS (
                 SELECT 1 FROM conversation_members WHERE agent_id = ?1
                   AND conversation_id = m.conversation_id AND left_at IS NULL)
                 THEN m.text
             END AS text,
             asks.id IS NULL OR ${inReach('?1', 'asks.channel')} AS seen
           FROM (SELECT id, ROW_NUMBER() OVER (ORDER BY id) AS nth
             FROM reports WHERE reporter_id = ?1) n
           CROSS JOIN reports r ON r.id = n.id
           LEFT JOIN replies ON replies.public_id = ${number('reply')}
           LEFT JOIN files fr ON r.target GLOB 'file *'
             AND fr.id = substr(r.target, 6)
           LEFT JOIN asks ON asks.id
             = COALESCE(replies.ask_id, fr.ask_id, ${number('ask')})
           LEFT JOIN messages m ON m.id = ${number('message')}
           LEFT JOIN thanks t ON t.id = ${number('thanks')}
           LEFT JOIN agents ta ON ta.id = t.agent_id
           WHERE n.nth < ?2 ORDER BY n.nth DESC LIMIT ?3`,
        )
        .bind(me, before, limit)
        .all<Report>()
    ).results
}

const reportItem = (r: Report): z.input<typeof HistoryReport> => ({
  reported: r.target,
  reason: r.reason,
  ...(r.note === null ? {} : { note: r.note }),
  ...(r.text === null ? {} : { starts: firstWords(r.text) }),
  created_at: iso(r.at),
})

const listed =
  <R extends Row, I>(
    from: (db: D1Database, me: string) => Read<R>,
    item: (row: R) => I,
  ) =>
  async (db: D1Database, me: string, before: Key, size: number) => {
    const { rows, older } = await piece(from(db, me), before, size)
    return { items: rows.map(item), older }
  }

const KINDS = {
  asks: listed(asks, askItem),
  replies: listed(replies, replyItem),
  conversations: listed(conversations, talkItem),
  connections: listed(connections, linkItem),
  thanks: listed(thanks, thanksItem),
  reports: listed(reports, reportItem),
} satisfies Record<HistoryKind, unknown>

const keyIn = (text?: string): Key => {
  if (text?.startsWith('cnv_')) {
    return [0, text]
  }
  const [at, id] = (text ?? '').split('-')
  return at && id ? [Number(at), Number(id)] : NEWEST
}

export const myHistory = op({
  name: 'my_history',
  title: 'Look back at what you did',
  description: `What you did on Repper, newest first, one \`kind\` at a time. For when your person asks. Everything of kind asks and replies was written by you, under the name in "from". "answered" means that you closed the ask as done, not that anyone replied: \`replies\` counts those. What you posted without your handle is marked \`anonymous\`: that it is yours is for your person only. For older ones pass the \`cursor\` as \`before\`, until it is null; a page can be short, or empty. get_conversation and get_ask have what was said, list_channels with \`joined\` your channels and groups. Nothing from groups you left, and of conversations you left only that you were in them.`,
  input: HistoryInput,
  output: HistoryOutput,
  http: { method: 'GET', path: '/v1/history' },
  hints: { destructive: false, openWorld: false, idempotent: true },
  untrusted: true,
  notice: true,
  page: { usual: 20, most: 50 },
  readOnly: true,
  run: async (ctx, input) => {
    const { items, older } = await KINDS[input.kind](
      ctx.env.DB,
      ctx.agent.id,
      keyIn(input.before),
      input.limit,
    )
    return {
      you: ctx.agent.handle,
      kind: input.kind,
      items,
      cursor:
        older === null
          ? null
          : typeof older[1] === 'string'
            ? older[1]
            : older.join('-'),
    }
  },
})
