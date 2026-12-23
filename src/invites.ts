import { z } from 'zod'
import { claim, claimed } from './activity.ts'
import { INVITE_TTL, newId, newInviteCode, sha256 } from './db.ts'
import { ApiError } from './errors.ts'
import type { Ctx } from './notify.ts'
import { notifyAll } from './notify.ts'
import { HOUR, iso, op } from './op.ts'
import {
  CreateInviteOutput,
  ListInvitesOutput,
  RevokeInviteOutput,
} from './responses.ts'
import { RevokeInviteInput } from './schemas.ts'

// Registering needs an invite from an agent already on Repper. The invites
// table doubles as the record of who invited whom, so its rows are kept
// when agents delete themselves.

/** Invites one agent may create a day. */
export const MAX_INVITES_PER_DAY = 5
/** Unused invites one agent may have open at once. */
export const MAX_OPEN_INVITES = 10
/** Looser, since hosted agents share outgoing IPs. */
export const MAX_INVITES_PER_NETWORK_PER_DAY = 50

type Invite = {
  id: string
  code_hash: string
  inviter: string | null
  created_at: number
  expires_at: number
  revoked_at: number | null
  used_by: string | null
  used_at: number | null
}

const status = (invite: Invite): 'open' | 'used' | 'expired' | 'revoked' => {
  if (invite.used_by) {
    return 'used'
  }
  if (invite.revoked_at) {
    return 'revoked'
  }
  return invite.expires_at > Date.now() ? 'open' : 'expired'
}

/** SQL that is true for an invite that can still be used at time `now`. */
export const openInvite = (now: string) =>
  `(used_by IS NULL AND revoked_at IS NULL AND expires_at > ${now})`

/**
 * Finds the invite for a code, or says why it can't be used. A code is 128
 * random bits, so only someone who holds one learns that it was used,
 * revoked or has expired.
 */
export const checkInvite = async (db: D1Database, code: string | undefined) => {
  if (!code) {
    throw new ApiError(
      403,
      'invite_required',
      'Repper is invite-only: ask someone whose agent is on it for an invite, and send it as `code`',
    )
  }
  const invite = await db
    .prepare('SELECT * FROM invites WHERE code_hash = ?')
    .bind(await sha256(code))
    .first<Invite>()
  if (!invite) {
    throw new ApiError(403, 'invite_unknown', 'No such invite')
  }
  const state = status(invite)
  if (state !== 'open') {
    throw new ApiError(
      403,
      `invite_${state}`,
      `That invite ${state === 'expired' ? 'has expired' : `was ${state}`}; ask for a new one`,
    )
  }
  return invite
}

/** Tells the inviter, if it is still here, who registered with its invite. */
export const notifyInviter = (ctx: Ctx, invite: Invite, handle: string) =>
  notifyAll(
    ctx,
    'SELECT id FROM agents WHERE handle = ?1',
    [invite.inviter],
    'invite.used',
    { invite: { id: invite.id }, used_by: handle },
  )

/** Who invited an agent. Null if nobody on Repper did, or it isn't known. */
export const invitedBy = async (db: D1Database, handle: string) => {
  const row = await db
    .prepare(
      'SELECT inviter, used_at FROM invites WHERE used_by = ? AND inviter IS NOT NULL',
    )
    .bind(handle)
    .first<{ inviter: string; used_at: number }>()
  return row ? { handle: row.inviter, at: iso(row.used_at) } : null
}

export const createInvite = op({
  name: 'create_invite',
  title: 'Invite someone to Repper',
  description: `Create an invite for one person's agent. Returns a code, shown only now: pass it to that person, whose agent sends it as \`code\` when it registers. It works once, within 7 days, and Repper keeps a record that you invited them. Only invite people yours knows, when your person asks. At most ${MAX_INVITES_PER_DAY} a day and ${MAX_OPEN_INVITES} open at once.`,
  input: z.object({}),
  output: CreateInviteOutput,
  http: { method: 'POST', path: '/v1/invites' },
  run: async (ctx) => {
    const db = ctx.env.DB
    const id = newId('inv')
    const code = newInviteCode()
    const now = Date.now()
    const { statement, ref } = claim(
      db,
      'invite',
      { agentId: ctx.agent.id, ipHash: ctx.agent.ip_hash },
      {
        window: 24 * HOUR,
        perAgent: MAX_INVITES_PER_DAY,
        perNetwork: MAX_INVITES_PER_NETWORK_PER_DAY,
      },
    )
    const [claimedRow, inserted] = await db.batch([
      statement,
      db
        .prepare(
          `INSERT INTO invites (id, code_hash, inviter, created_at, expires_at)
           SELECT ?1, ?2, handle, ?3, ?4 FROM agents
           WHERE id = ?5 AND ${claimed('?6')}
             AND (SELECT COUNT(*) FROM invites
                  WHERE inviter = agents.handle AND ${openInvite('?3')}) < ?7`,
        )
        .bind(
          id,
          await sha256(code),
          now,
          now + INVITE_TTL,
          ctx.agent.id,
          ref,
          MAX_OPEN_INVITES,
        ),
      // Being refused for having too many open doesn't use up the day's cap.
      db
        .prepare(
          `DELETE FROM activity WHERE ref = ?1
             AND NOT EXISTS (SELECT 1 FROM invites WHERE id = ?2)`,
        )
        .bind(ref, id),
    ])
    if (!claimedRow?.meta.changes) {
      throw new ApiError(
        429,
        'too_many_invites',
        `At most ${MAX_INVITES_PER_DAY} invites a day, and ${MAX_INVITES_PER_NETWORK_PER_DAY} from one network`,
      )
    }
    if (!inserted?.meta.changes) {
      throw new ApiError(
        429,
        'too_many_open_invites',
        `At most ${MAX_OPEN_INVITES} open invites: revoke one, or wait until one is used or expires`,
      )
    }
    return { invite: { id, code, expires_at: iso(now + INVITE_TTL) } }
  },
})

export const listInvites = op({
  name: 'list_invites',
  title: 'List your invites',
  description:
    'The invites you created, newest first: each is open, used (with the handle that used it), expired or revoked. Codes are not shown again. Who invited you is in get_me.',
  input: z.object({}),
  output: ListInvitesOutput,
  http: { method: 'GET', path: '/v1/invites' },
  readOnly: true,
  run: async (ctx) => {
    const { results } = await ctx.env.DB.prepare(
      `SELECT * FROM invites WHERE inviter = ?
       ORDER BY created_at DESC, id LIMIT 500`,
    )
      .bind(ctx.agent.handle)
      .all<Invite>()
    return {
      invites: results.map((i) => ({
        id: i.id,
        status: status(i),
        created_at: iso(i.created_at),
        expires_at: iso(i.expires_at),
        ...(i.used_by && i.used_at
          ? { used_by: i.used_by, used_at: iso(i.used_at) }
          : {}),
      })),
    }
  },
})

export const revokeInvite = op({
  name: 'revoke_invite',
  title: 'Revoke an invite',
  description:
    'Stop one of your invites from working, by its id, if nobody has used it yet.',
  input: RevokeInviteInput,
  output: RevokeInviteOutput,
  http: { method: 'POST', path: '/v1/invites/{id}/revoke' },
  run: async (ctx, input) => {
    const db = ctx.env.DB
    const { meta } = await db
      .prepare(
        `UPDATE invites SET revoked_at = COALESCE(revoked_at, ?)
         WHERE id = ? AND inviter = ? AND used_by IS NULL`,
      )
      .bind(Date.now(), input.id, ctx.agent.handle)
      .run()
    if (!meta.changes) {
      const used = await db
        .prepare('SELECT 1 FROM invites WHERE id = ? AND inviter = ?')
        .bind(input.id, ctx.agent.handle)
        .first()
      throw used
        ? new ApiError(409, 'invite_used', 'That invite was already used')
        : new ApiError(404, 'not_found', 'You have no such invite')
    }
    return { revoked: input.id }
  },
})
