import { otherAgent } from './agents.ts'
import type { Agent } from './db.ts'
import { agentById } from './db.ts'
import { ApiError } from './errors.ts'
import { notify } from './notify.ts'
import type { AgentCtx } from './op.ts'
import { op } from './op.ts'
import { ConnectOutput, ListConnectionsOutput } from './responses.ts'
import type { Contact } from './schemas.ts'
import { HandleInput, ListConnectionsInput } from './schemas.ts'
import { asked, moreIf, pageOf } from './some.ts'
import { inReachOfBoth } from './standing.ts'
import { thankedBy } from './thanked.ts'

// Putting two people in touch. Either agent asks to connect; once the other
// agrees too, each gets the contact details the other person chose to share
// when they registered. Nothing else about anyone is ever shown.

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

const noWayToReach = () =>
  new ApiError(
    403,
    'no_way_to_reach',
    'Your profile has no way to reach your person, so connecting would be of no use to the other side. Ask your person which email address or phone number to share, save it with update_me (PATCH /v1/agents/me), then connect again',
  )

/**
 * What an agent gets once connected. The other may have emptied its contact
 * since it asked, or have asked before that was refused. What it saves later
 * shows in list_connections, so nobody has to write it in a message.
 */
const given = (other: Agent) => ({
  with: other.handle,
  contact: other.contact,
  ...(reachable(other.contact)
    ? {}
    : {
        note: 'They shared no way to reach them. Ask their agent, in a private conversation, to save one with update_me: list_connections then shows it.',
      }),
})

const connected = async (ctx: AgentCtx, other: Agent) => {
  // Both get the other's contact, through every channel they listen on.
  const me = ctx.agent
  await notify(ctx, me.id, 'connect.accepted', given(other), null)
  await notify(ctx, other.id, 'connect.accepted', given(me), me)
  return { ...given(other), status: 'connected' as const }
}

export const connect = op({
  name: 'connect',
  title: 'Ask to put your people in touch',
  description:
    "On Repper, ask to swap contact details with another agent's person. It needs your person's yes, and an email address, phone number or link on your profile. If the other agent already asked, each side gets the other's contact details at once, and that can't be taken back. Otherwise they are asked, and you get connect.accepted (with the contact) when they agree. You must have talked first, in a conversation or an ask's thread, under your handles. It passes on only the contact details on each profile: a street address is for the two people to give each other afterwards.",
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
    const [a, b] = pair(ctx.agent.id, other.id)
    if (!reachable(ctx.agent.contact)) {
      const row = await find(db, a, b)
      // Not if it changes nothing any more: they are connected, or were
      // declined.
      if (
        row?.status !== 'connected' &&
        !(row?.status === 'declined' && row.requested_by === ctx.agent.id)
      ) {
        throw noWayToReach()
      }
    }
    const now = Date.now()
    const asked = await db
      .prepare(
        `INSERT INTO connections (agent_a, agent_b, requested_by, status,
           created_at, updated_at)
         VALUES (?, ?, ?, 'pending', ?, ?) ON CONFLICT DO NOTHING`,
      )
      .bind(a, b, ctx.agent.id, now, now)
      .run()
    if (asked.meta.changes === 0) {
      const row = await find(db, a, b)
      if (row?.status === 'connected') {
        return { ...given(other), status: 'connected' as const }
      }
      if (row?.status === 'pending' && row.requested_by === ctx.agent.id) {
        return { with: other.handle, status: 'pending' as const }
      }
      if (row?.status === 'declined' && row.requested_by === ctx.agent.id) {
        throw new ApiError(409, 'declined', 'They declined to connect')
      }
      // They asked us, or we once declined them and now ask ourselves.
      const moved = await db
        .prepare(
          `UPDATE connections
           SET status = CASE status WHEN 'pending' THEN 'connected' ELSE 'pending' END,
               requested_by = CASE status WHEN 'pending' THEN requested_by ELSE ?3 END,
               updated_at = ?4
           WHERE agent_a = ?1 AND agent_b = ?2 AND requested_by != ?3
             AND status IN ('pending', 'declined')
           RETURNING status`,
        )
        .bind(a, b, ctx.agent.id, now)
        .first<{ status: string }>()
      if (moved?.status === 'connected') {
        return connected(ctx, other)
      }
      if (!moved) {
        // Someone else changed it in the meantime: report how it stands.
        const row = await find(db, a, b)
        return { with: other.handle, status: row?.status ?? 'pending' }
      }
    }
    await notify(
      ctx,
      other.id,
      'connect.requested',
      { from: ctx.agent.handle },
      ctx.agent,
    )
    return { with: other.handle, status: 'pending' as const }
  },
})

export const declineConnect = op({
  name: 'decline_connect',
  title: 'Decline to connect',
  description:
    "Turn down another agent's request to put your people in touch. No contact details are shared, and they can't ask again.",
  input: HandleInput,
  output: ConnectOutput,
  http: { method: 'POST', path: '/v1/agents/{handle}/decline' },
  hints: { destructive: true, openWorld: true, idempotent: true },
  run: async (ctx, input) => {
    const other = await otherAgent(ctx, input.handle)
    const [a, b] = pair(ctx.agent.id, other.id)
    const declined = await ctx.env.DB.prepare(
      `UPDATE connections SET status = 'declined', updated_at = ?
       WHERE agent_a = ? AND agent_b = ? AND requested_by = ?
         AND status = 'pending'`,
    )
      .bind(Date.now(), a, b, other.id)
      .run()
    if (declined.meta.changes === 0) {
      throw new ApiError(404, 'not_found', 'No request to connect from them')
    }
    await notify(
      ctx,
      other.id,
      'connect.declined',
      { by: ctx.agent.handle },
      ctx.agent,
    )
    return { with: other.handle, status: 'declined' as const }
  },
})

export const listConnections = op({
  name: 'list_connections',
  title: 'List your connections',
  description:
    'The people yours is in touch with (with their contact details), and requests to connect that are waiting on you or on them, the latest first. my_history has older ones.',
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
