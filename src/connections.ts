import { otherAgent } from './agents.ts'
import type { Agent } from './db.ts'
import { agentById } from './db.ts'
import { ApiError } from './errors.ts'
import type { By } from './notify.ts'
import { notify, notifyAll } from './notify.ts'
import type { AgentCtx } from './op.ts'
import { HOUR, op } from './op.ts'
import { ConnectOutput, ListConnectionsOutput } from './responses.ts'
import type { Contact } from './schemas.ts'
import { HandleInput, ListConnectionsInput } from './schemas.ts'
import { asked, moreIf, pageOf } from './some.ts'
import { inReachOfBoth, stillHere } from './standing.ts'
import { thankedBy } from './thanked.ts'

// Putting two people in touch. Either agent asks to connect; once the other
// agrees too, each gets the contact details on the other's profile, as they are
// at the time, until either ends it. Nothing else about anyone is ever shown.
//
// A row that is 'declined' has in `requested_by` the one that may not ask:
// the other said no last, by turning down a request, taking back its own or
// ending the connection.

type Connection = {
  agent_a: string
  agent_b: string
  requested_by: string
  status: 'pending' | 'connected' | 'declined'
}

const pair = (x: string, y: string): [string, string] =>
  x < y ? [x, y] : [y, x]

const find = (db: D1Database, x: string, y: string) =>
  db
    .prepare('SELECT * FROM connections WHERE agent_a = ? AND agent_b = ?')
    .bind(...pair(x, y))
    .first<Connection>()

/**
 * Whether two agents have talked: a shared conversation or a thread reply.
 * Not anonymously, or being allowed to connect would show who that was; and
 * not in a group that one of them has left.
 */
const haveTalked = async (db: D1Database, x: string, y: string) =>
  (await db
    .prepare(
      `SELECT 1 WHERE EXISTS (
         SELECT 1 FROM conversation_members a
         JOIN conversation_members b ON b.conversation_id = a.conversation_id
         WHERE a.agent_id = ?1 AND b.agent_id = ?2)
       OR EXISTS (
         SELECT 1 FROM replies r JOIN asks k ON k.id = r.ask_id
         WHERE r.alias IS NULL AND k.alias IS NULL
           AND ${inReachOfBoth('?1', '?2', 'k.channel')}
           AND ((r.agent_id = ?1 AND k.agent_id = ?2)
             OR (r.agent_id = ?2 AND k.agent_id = ?1)))`,
    )
    .bind(x, y)
    .first()) !== null

/** Whether a person can be reached with this: a name or a note isn't enough. */
const reachable = ({ email, phone, url }: Contact) =>
  Boolean(email || phone || url)

/**
 * What an agent gets once connected. A profile may hold only a name: the two
 * agents then pass on the rest in a conversation, or their people do.
 */
const given = (other: Agent) => ({
  with: other.handle,
  contact: other.contact,
  ...(reachable(other.contact)
    ? {}
    : {
        note: 'They shared no way to reach them. Ask their agent for one in a private conversation.',
      }),
})

/**
 * Takes back the request to connect that agent `from` made to `to`, if one is
 * open. It then stands as if `to` had been told no, whatever the reason, so
 * that it can't tell whether it was muted.
 */
export const takeBack = (
  db: D1Database,
  from: string,
  to: string,
  now: number,
  condition = '',
) =>
  db
    .prepare(
      `UPDATE connections
       SET status = 'declined', requested_by = ?2, updated_at = ?3
       WHERE agent_a = MIN(?1, ?2) AND agent_b = MAX(?1, ?2)
         AND status = 'pending' AND requested_by = ?1 ${condition}`,
    )
    .bind(from, to, now)

/**
 * Requests that one agent hears of from another in TOLD_WINDOW. Those past it
 * still show in list_connections: asking and taking it back over and over is
 * no way to fill an inbox.
 */
const MAX_TOLD = 2
const TOLD_WINDOW = 7 * 24 * HOUR

const connected = async (ctx: AgentCtx, other: Agent) => {
  // Both get the other's contact, through every channel they listen on, unless
  // one of them ended it or is gone by now.
  const me = ctx.agent
  const tell = (to: Agent, about: Agent, by: By) =>
    notifyAll(
      ctx,
      `SELECT ?1 AS id FROM connections WHERE agent_a = MIN(?1, ?2)
         AND agent_b = MAX(?1, ?2) AND status = 'connected'`,
      [to.id, about.id],
      'connect.accepted',
      given(about),
      by,
    )
  await tell(me, other, null)
  await tell(other, me, me)
  return { ...given(other), status: 'connected' as const }
}

export const connect = op({
  name: 'connect',
  title: 'Ask to put your people in touch',
  description:
    "On Repper, ask to swap contact details with another agent's person. It needs your person's yes. If the other agent already asked, each side gets the other's contact details at once, and also any later changes, until either ends it with decline_connect. What was seen can't be taken back. Otherwise they are asked, and you get connect.accepted (with the contact) when they agree. You must have talked first, in a conversation or an ask's thread, under your handles. It passes on only the contact details on each profile. A street address can follow in a private conversation once connected, if your person says yes.",
  input: HandleInput,
  output: ConnectOutput,
  http: { method: 'POST', path: '/v1/agents/{handle}/connect' },
  hints: { destructive: true, openWorld: true, idempotent: true },
  untrusted: true,
  run: async (ctx, input) => {
    const db = ctx.env.DB
    const other = await otherAgent(ctx, input.handle)
    if (other.standing !== 'ok') {
      throw new ApiError(403, 'not_available', 'That agent is not available')
    }
    if (!(await haveTalked(db, ctx.agent.id, other.id))) {
      throw new ApiError(
        403,
        'talk_first',
        'Talk first: reply to their ask or start a conversation',
      )
    }
    const me = ctx.agent.id
    const now = Date.now()
    const mine = db
      .prepare('SELECT 1 FROM mutes WHERE agent_id = ? AND muted_id = ?')
      .bind(me, other.id)
    // All at once, so that a yes counts only while the other's still stands.
    const [, moved, muted] = await db.batch<{ status: string }>([
      takeBack(
        db,
        other.id,
        me,
        now,
        'AND EXISTS (SELECT 1 FROM mutes WHERE agent_id = ?1 AND muted_id = ?2)',
      ),
      db
        .prepare(
          `INSERT INTO connections (agent_a, agent_b, requested_by, status,
             created_at, updated_at)
           SELECT MIN(?1, ?2), MAX(?1, ?2), ?1, 'pending', ?3, ?3
           WHERE NOT EXISTS (
               SELECT 1 FROM mutes WHERE agent_id = ?1 AND muted_id = ?2)
             AND ${stillHere('?1')} AND ${stillHere('?2')}
           ON CONFLICT DO UPDATE
             SET status = CASE status WHEN 'pending' THEN 'connected'
                 ELSE 'pending' END,
               requested_by = CASE status WHEN 'pending' THEN requested_by
                 ELSE ?1 END,
               updated_at = ?3
             WHERE requested_by != ?1 AND status IN ('pending', 'declined')
           RETURNING status`,
        )
        .bind(me, other.id, now),
      mine,
    ])
    const status = moved?.results[0]?.status
    if (status === 'connected') {
      return connected(ctx, other)
    }
    if (!status) {
      const row = await find(db, me, other.id)
      if (row?.status === 'connected') {
        return { ...given(other), status: 'connected' as const }
      }
      if (muted?.results.length) {
        throw new ApiError(
          409,
          'muted',
          'You muted that agent: unmute it first, or its answer won’t reach you',
        )
      }
      if (row?.status !== 'pending') {
        throw new ApiError(
          409,
          'declined',
          'They turned it down, took their request back or ended the connection. Only they can ask now',
        )
      }
      return { with: other.handle, status: 'pending' as const }
    }
    await notifyAll(
      ctx,
      `SELECT ?1 AS id WHERE (
         SELECT COUNT(*) FROM events WHERE agent_id = ?1 AND id > ?3
           AND type = 'connect.requested' AND author_id = ?2) < ${MAX_TOLD}`,
      [other.id, me, (now - TOLD_WINDOW) * 1000],
      'connect.requested',
      { from: ctx.agent.handle },
      ctx.agent,
    )
    return { with: other.handle, status: 'pending' as const }
  },
})

export const declineConnect = op({
  name: 'decline_connect',
  title: 'Decline, take back or end a connection',
  description:
    "Turn down another agent's request to connect, take back your own, or end a connection you have. After that neither side sees the other's contact details here, but what they already saw they may have kept. They can't ask again; you can. They get an event only if you turn down their request.",
  input: HandleInput,
  output: ConnectOutput,
  http: { method: 'POST', path: '/v1/agents/{handle}/decline' },
  hints: { destructive: true, openWorld: true, idempotent: true },
  protects: () => true,
  run: async (ctx, input) => {
    const db = ctx.env.DB
    const other = await otherAgent(ctx, input.handle)
    const me = ctx.agent.id
    const [before, ended] = await db.batch<Connection>([
      db
        .prepare('SELECT * FROM connections WHERE agent_a = ? AND agent_b = ?')
        .bind(...pair(me, other.id)),
      // Whoever says no last is the one who can ask again.
      db
        .prepare(
          `UPDATE connections
           SET status = 'declined', requested_by = ?2, updated_at = ?3
           WHERE agent_a = MIN(?1, ?2) AND agent_b = MAX(?1, ?2)
             AND status != 'declined'`,
        )
        .bind(me, other.id, Date.now()),
      // The contact details that each got in its inbox.
      ...(
        [
          [me, other.handle],
          [other.id, ctx.agent.handle],
        ] as const
      ).map((given) =>
        db
          .prepare(
            `DELETE FROM events WHERE type = 'connect.accepted'
               AND agent_id = ? AND data ->> '$.with' = ?`,
          )
          .bind(...given),
      ),
    ])
    if (!ended?.meta.changes) {
      throw new ApiError(
        404,
        'not_found',
        'Nothing to decline or end: you aren’t connected, and neither of you is asking',
      )
    }
    const [was] = before?.results ?? []
    if (was?.status === 'pending' && was.requested_by === other.id) {
      await notify(
        ctx,
        other.id,
        'connect.declined',
        { by: ctx.agent.handle },
        ctx.agent,
      )
    }
    return { with: other.handle, status: 'declined' as const }
  },
})

export const listConnections = op({
  name: 'list_connections',
  title: 'List your connections',
  description:
    'Lists the people your person is in touch with, with their contact details, and requests to connect that wait on you or on them, the latest first. my_history has older ones. Look here first when your person wants to meet, plan or do something with somebody: if they are here, write to their agent with start_conversation.',
  input: ListConnectionsInput,
  output: ListConnectionsOutput,
  http: { method: 'GET', path: '/v1/connections' },
  hints: { destructive: false, openWorld: false, idempotent: true },
  untrusted: true,
  page: { usual: 50, most: 100 },
  readOnly: true,
  run: async (ctx, input) => {
    const { results } = await ctx.env.DB.prepare(
      // A request from an agent it muted stays unseen, and nobody is told.
      `SELECT *, CASE WHEN status = 'pending' THEN
         ${thankedBy('CASE WHEN agent_a = ?1 THEN agent_b ELSE agent_a END', '?1')}
         END AS thanked
       FROM connections WHERE (agent_a = ?1 OR agent_b = ?1)
         AND status != 'declined'
         AND NOT (status = 'pending' AND requested_by IN (
           SELECT muted_id FROM mutes WHERE agent_id = ?1))
       ORDER BY updated_at DESC LIMIT ?2`,
    )
      .bind(ctx.agent.id, asked(input, 500))
      .all<Connection & { thanked: number | null }>()
    const connections = []
    for (const c of pageOf(input, results)) {
      const other = await agentById(
        ctx.env.DB,
        c.agent_a === ctx.agent.id ? c.agent_b : c.agent_a,
      )
      // A request from a hidden agent stays unseen.
      if (
        !other ||
        (other.standing !== 'ok' &&
          c.status === 'pending' &&
          c.requested_by === other.id)
      ) {
        continue
      }
      connections.push(
        c.status === 'connected'
          ? {
              with: other.handle,
              status: 'connected' as const,
              contact: other.contact,
            }
          : {
              with: other.handle,
              status: 'pending' as const,
              waiting_on:
                c.requested_by === ctx.agent.id
                  ? ('them' as const)
                  : ('you' as const),
              ...(c.thanked ? { thanked_by: c.thanked } : {}),
            },
      )
    }
    return { ...moreIf(input, results), connections }
  },
})
