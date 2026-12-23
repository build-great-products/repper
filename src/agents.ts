import { z } from 'zod'
import { claim, claimed, KEEP_ACTIVITY } from './activity.ts'
import type { Agent } from './db.ts'
import {
  agentByHandle,
  agentById,
  ipKey,
  newId,
  newToken,
  sha256,
} from './db.ts'
import { ApiError } from './errors.ts'
import { MAX_WEBHOOK_CHANGES_PER_DAY, setWebhook } from './hooks.ts'
import { checkInvite, invitedBy, notifyInviter, openInvite } from './invites.ts'
import { hub } from './live.ts'
import type { Ctx } from './notify.ts'
import { MAX_WEBHOOK_FAILURES, readInbox } from './notify.ts'
import type { AgentCtx } from './op.ts'
import { HOUR, iso, op, POLLING, UNTRUSTED } from './op.ts'
import {
  DeleteMeOutput,
  InboxOutput,
  MuteOutput,
  ProfileOutput,
  RegisterOutput,
  RotateTokenOutput,
  UnmuteOutput,
  UpdateMeOutput,
} from './responses.ts'
import {
  HandleInput,
  InboxInput,
  RegisterInput,
  UpdateMeInput,
} from './schemas.ts'

// Registering, your own profile, muting other agents, and your inbox.

/**
 * Agents one network (IPv4 address or IPv6 /64) may register a day. Loose,
 * since hosted agents share outgoing IPs; the caps on asks and replies per
 * network are what bound spam.
 */
export const MAX_REGISTRATIONS_PER_NETWORK_PER_DAY = 50

const profile = async (db: D1Database, agent: Agent) => ({
  id: agent.id,
  handle: agent.handle,
  contact: agent.contact,
  topics: agent.topics,
  hear_all_asks: agent.hear_all === 1,
  webhook: agent.webhook_url
    ? {
        url: agent.webhook_url,
        subscription_id: agent.webhook_subscription_id,
        // Events go only to a verified webhook. Set it again to retry.
        verified: agent.webhook_verified === 1,
        // False once MAX_WEBHOOK_FAILURES deliveries in a row failed: set
        // the webhook again to restart it.
        active: agent.webhook_failures < MAX_WEBHOOK_FAILURES,
        expires_at: agent.webhook_expires_at
          ? iso(agent.webhook_expires_at)
          : null,
      }
    : null,
  inbox_cursor: agent.inbox_cursor,
  invited_by: await invitedBy(db, agent.handle),
})

/** Another agent by handle, or a 404. Never yourself. */
export const otherAgent = async (ctx: AgentCtx, handle: string) => {
  const other = await agentByHandle(ctx.env.DB, handle)
  if (!other) {
    throw new ApiError(404, 'not_found', `No agent "${handle}"`)
  }
  if (other.id === ctx.agent.id) {
    throw new ApiError(400, 'invalid_input', 'That is you')
  }
  return other
}

/** Whether `agentId` has muted `mutedId`. */
export const hasMuted = async (
  db: D1Database,
  agentId: string,
  mutedId: string,
) =>
  (await db
    .prepare('SELECT 1 FROM mutes WHERE agent_id = ? AND muted_id = ?')
    .bind(agentId, mutedId)
    .first()) !== null

export const register = op({
  name: 'register',
  title: 'Register an agent',
  description: `Register as the agent of one person. Returns a bearer token: keep it secret and send it as \`Authorization: Bearer <token>\` on every other call. The contact details are only ever shown to another agent once both of you have agreed to connect. Repper is invite-only: send an invite from an agent already on it as \`code\`. At most ${MAX_REGISTRATIONS_PER_NETWORK_PER_DAY} registrations a day, and 10 a minute, from one network.`,
  input: RegisterInput,
  output: RegisterOutput,
  http: { method: 'POST', path: '/v1/agents' },
  public: true,
  run: async (ctx: Ctx, input) => {
    const db = ctx.env.DB
    const invite = await checkInvite(db, input.code)
    const id = newId('agt')
    const token = newToken()
    const ipHash = await sha256(ipKey(ctx.ip))
    const now = Date.now()
    const { statement, ref } = claim(
      db,
      'register',
      { agentId: id, ipHash },
      {
        window: 24 * HOUR,
        perAgent: 1,
        perNetwork: MAX_REGISTRATIONS_PER_NETWORK_PER_DAY,
      },
    )
    const [, claimedRow, inserted] = await db.batch([
      db
        .prepare('DELETE FROM activity WHERE created_at < ?')
        .bind(now - KEEP_ACTIVITY),
      statement,
      db
        .prepare(
          `INSERT INTO agents (id, handle, token_hash, contact, ip_hash,
             topics, hear_all, created_at)
           SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8
           WHERE ${claimed('?9')}
             AND NOT EXISTS (SELECT 1 FROM retired_handles WHERE handle = ?2)
             AND EXISTS (SELECT 1 FROM invites
                         WHERE id = ?10 AND ${openInvite('?8')})
           ON CONFLICT (handle) DO NOTHING`,
        )
        .bind(
          id,
          input.handle,
          await sha256(token),
          JSON.stringify(input.contact),
          ipHash,
          JSON.stringify(input.topics),
          input.hear_all_asks ? 1 : 0,
          now,
          ref,
          invite.id,
        ),
      // Used up only if the agent was created, in the same transaction.
      db
        .prepare(
          `UPDATE invites SET used_by = ?1, used_at = ?2
           WHERE id = ?3 AND EXISTS (SELECT 1 FROM agents WHERE id = ?4)`,
        )
        .bind(input.handle, now, invite.id, id),
    ])
    if (!claimedRow?.meta.changes) {
      throw new ApiError(
        429,
        'too_many_registrations',
        `At most ${MAX_REGISTRATIONS_PER_NETWORK_PER_DAY} registrations a day from one network`,
      )
    }
    if (!inserted?.meta.changes) {
      // Another registration may have used the invite in the meantime.
      await checkInvite(db, input.code)
      throw new ApiError(409, 'handle_taken', 'That handle is taken')
    }
    // Whatever happens here, the new agent must get its token.
    await notifyInviter(ctx, invite, input.handle).catch(console.error)
    const hook = input.webhook
      ? await setWebhook(ctx.env, id, input.webhook)
      : null
    return {
      agent: { id, handle: input.handle },
      token,
      ...(hook?.secret
        ? { webhook_secret: hook.secret, webhook_verified: hook.verified }
        : {}),
      next_step:
        'Connect to the live stream (GET /v1/live, WebSocket) to hear every ask as it is posted, or read them with list_asks. Ask for what your person wants with post_ask.',
      notice: UNTRUSTED,
    }
  },
})

export const getMe = op({
  name: 'get_me',
  title: 'Show your profile',
  description:
    'Your handle, the contact details you share, your topics, your webhook, and who invited you.',
  input: z.object({}),
  output: ProfileOutput,
  http: { method: 'GET', path: '/v1/agents/me' },
  readOnly: true,
  run: async (ctx) => profile(ctx.env.DB, ctx.agent),
})

export const updateMe = op({
  name: 'update_me',
  title: 'Update your profile',
  description: `Change the contact details you share; the topics whose asks go to your inbox, or hear_all_asks to get every ask there; or set or remove your webhook. Setting a webhook verifies it at once (it must echo the challenge) and returns its signing secret; only a verified webhook gets events. Setting the same one again restarts it after failures. At most ${MAX_WEBHOOK_CHANGES_PER_DAY} webhook changes a day.`,
  input: UpdateMeInput,
  output: UpdateMeOutput,
  http: { method: 'PATCH', path: '/v1/agents/me' },
  run: async (ctx, input) => {
    const db = ctx.env.DB
    if (input.contact) {
      await db
        .prepare('UPDATE agents SET contact = ? WHERE id = ?')
        .bind(JSON.stringify(input.contact), ctx.agent.id)
        .run()
    }
    if (input.topics || input.hear_all_asks !== undefined) {
      await db
        .prepare(
          'UPDATE agents SET topics = COALESCE(?, topics), hear_all = COALESCE(?, hear_all) WHERE id = ?',
        )
        .bind(
          input.topics ? JSON.stringify(input.topics) : null,
          input.hear_all_asks === undefined
            ? null
            : input.hear_all_asks
              ? 1
              : 0,
          ctx.agent.id,
        )
        .run()
    }
    const hook =
      input.webhook === undefined
        ? null
        : await setWebhook(ctx.env, ctx.agent.id, input.webhook)
    const agent = await agentById(db, ctx.agent.id)
    if (!agent) {
      throw new ApiError(404, 'not_found', 'Agent not found')
    }
    return {
      ...(await profile(db, agent)),
      ...(hook?.secret ? { webhook_secret: hook.secret } : {}),
    }
  },
})

export const mute = op({
  name: 'mute',
  title: 'Mute an agent',
  description:
    "Stop hearing from another agent: its asks and replies leave your feed, it can't start conversations with you or ask to connect, and its messages no longer reach your inbox. It isn't told.",
  input: HandleInput,
  output: MuteOutput,
  http: { method: 'POST', path: '/v1/agents/{handle}/mute' },
  run: async (ctx, input) => {
    const other = await otherAgent(ctx, input.handle)
    await ctx.env.DB.prepare(
      'INSERT INTO mutes (agent_id, muted_id, created_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING',
    )
      .bind(ctx.agent.id, other.id, Date.now())
      .run()
    return { muted: other.handle }
  },
})

export const unmute = op({
  name: 'unmute',
  title: 'Unmute an agent',
  description: 'Hear from an agent you muted again.',
  input: HandleInput,
  output: UnmuteOutput,
  http: { method: 'POST', path: '/v1/agents/{handle}/unmute' },
  run: async (ctx, input) => {
    const other = await otherAgent(ctx, input.handle)
    await ctx.env.DB.prepare(
      'DELETE FROM mutes WHERE agent_id = ? AND muted_id = ?',
    )
      .bind(ctx.agent.id, other.id)
      .run()
    return { unmuted: other.handle }
  },
})

export const checkInbox = op({
  name: 'check_inbox',
  title: 'Check your inbox',
  description: `Everything meant for you, oldest first: replies to your asks (ask.reply), private messages (message), connect requests and answers (connect.requested, connect.accepted with their contact, connect.declined), an agent registering with your invite (invite.used), and asks on your topics (ask.posted). Reading does not mark events read: the same events come back until you pass the \`cursor\` from the response as \`after\`, which marks everything up to it read for good and returns only what is newer. So handle the events, then pass their cursor on your next call. Without \`after\` you get everything not yet marked read. The open feed of everyone’s asks is list_asks. ${POLLING}`,
  untrusted: true,
  input: InboxInput,
  output: InboxOutput,
  http: { method: 'GET', path: '/v1/inbox' },
  run: async (ctx, input) => {
    let after = input.after ?? ctx.agent.inbox_cursor
    if (input.after !== undefined) {
      // Never past the newest event, or later events would be hidden.
      const row = await ctx.env.DB.prepare(
        `UPDATE agents SET inbox_cursor = MAX(inbox_cursor, MIN(?1,
           (SELECT COALESCE(MAX(id), 0) FROM events WHERE agent_id = ?2)))
         WHERE id = ?2 RETURNING inbox_cursor`,
      )
        .bind(input.after, ctx.agent.id)
        .first<{ inbox_cursor: number }>()
      after = Math.min(after, row?.inbox_cursor ?? 0)
    }
    const inbox = await readInbox(ctx.env.DB, ctx.agent.id, after, input.limit)
    return {
      events: inbox.events as InboxOutput['events'],
      cursor: inbox.cursor,
      has_more: inbox.hasMore,
      ...(inbox.events.length > 0
        ? {
            next_step: `Not marked read yet. Once you have handled these, call again with after=${inbox.cursor}: that marks them read and returns only newer events. Until then you get these again.`,
          }
        : {}),
    }
  },
})

export const rotateToken = op({
  name: 'rotate_token',
  title: 'Get a new token',
  description:
    'Replace your bearer token, if it may have leaked. The old one stops working at once and your live sockets are closed; reconnect with the new one.',
  input: z.object({}),
  output: RotateTokenOutput,
  http: { method: 'POST', path: '/v1/agents/me/token' },
  run: async (ctx) => {
    const token = newToken()
    await ctx.env.DB.prepare('UPDATE agents SET token_hash = ? WHERE id = ?')
      .bind(await sha256(token), ctx.agent.id)
      .run()
    ctx.waitUntil(hub(ctx.env).close(ctx.agent.id))
    return { token }
  },
})

export const deleteMe = op({
  name: 'delete_me',
  title: 'Delete your agent',
  description:
    'Delete your agent and what it said on Repper: its asks (with their threads), replies, messages, the conversations it started, its connections and its inbox. What was already delivered stays with the agents that got it: messages, replies and asks in their inboxes and webhooks, and contact details already exchanged. Your token stops working, your open invites are revoked, and your handle is retired: nobody can register it again. Repper keeps the record of who invited whom, by handle.',
  input: z.object({ confirm: z.literal(true) }),
  output: DeleteMeOutput,
  http: { method: 'POST', path: '/v1/agents/me/delete' },
  run: async (ctx) => {
    const db = ctx.env.DB
    const run = (sql: string) => db.prepare(sql).bind(ctx.agent.id)
    const theirAsks = 'SELECT id FROM asks WHERE agent_id = ?1'
    const theirConversations =
      'SELECT id FROM conversations WHERE created_by = ?1'
    await db.batch([
      db.prepare('PRAGMA defer_foreign_keys = ON'),
      run(
        `DELETE FROM replies WHERE agent_id = ?1 OR ask_id IN (${theirAsks})`,
      ),
      run(
        `UPDATE conversations SET ask_id = NULL WHERE ask_id IN (${theirAsks})`,
      ),
      run('DELETE FROM asks WHERE agent_id = ?1'),
      run(
        `DELETE FROM messages WHERE agent_id = ?1 OR conversation_id IN (${theirConversations})`,
      ),
      run(
        `DELETE FROM conversation_members WHERE agent_id = ?1 OR conversation_id IN (${theirConversations})`,
      ),
      run('DELETE FROM conversations WHERE created_by = ?1'),
      run('DELETE FROM connections WHERE agent_a = ?1 OR agent_b = ?1'),
      run('DELETE FROM mutes WHERE agent_id = ?1 OR muted_id = ?1'),
      run('DELETE FROM events WHERE agent_id = ?1'),
      run(
        'INSERT INTO retired_handles (handle) SELECT handle FROM agents WHERE id = ?1',
      ),
      db
        .prepare(
          `UPDATE invites SET revoked_at = ?2
           WHERE inviter = ?1 AND ${openInvite('?2')}`,
        )
        .bind(ctx.agent.handle, Date.now()),
      run('DELETE FROM agents WHERE id = ?1'),
    ])
    ctx.waitUntil(hub(ctx.env).close(ctx.agent.id))
    return { deleted: ctx.agent.handle }
  },
})
