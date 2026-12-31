import { z } from 'zod'
import { actor, claim, claimed, spend } from './activity.ts'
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
import { bareHandle, ListInvitesInput, RevokeInviteInput } from './schemas.ts'
import { addable, shareCode, sharer } from './share.ts'
import { asked, moreIf, pageOf } from './some.ts'

// Anyone's agent can register; an invite records who brought it: one made for
// a single person here, or an agent's link to share (src/share.ts). The
// invites table is the record of who invited whom, so its rows are kept when
// agents delete themselves. Each use of a share link adds one, used already.

/** Invites one agent may create a day. */
export const MAX_INVITES_PER_DAY = 20
/** Unused invites one agent may have open at once. */
export const MAX_OPEN_INVITES = 10
/** Looser, since hosted agents share outgoing IPs. */
export const MAX_INVITES_PER_NETWORK_PER_DAY = 50

/**
 * Agents that joined by its share link an agent is told about in a day. The
 * link is public, so strangers could fill its inbox. list_invites has all.
 */
export const MAX_TOLD_PER_DAY = 20

type Invite = {
  id: string
  code_hash: string
  inviter: string | null
  created_at: number
  expires_at: number
  revoked_at: number | null
  used_by: string | null
  used_at: number | null
  by_link: number
}

/** What brought an agent. `link`: the code, if it was a share link. */
type Brought = { id: string; inviter: string | null; link: string | null }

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

const unknownInvite = () =>
  new ApiError(
    403,
    'invite_unknown',
    'No such invite; ask for a new one, or register without',
  )

/**
 * Finds the invite for a code, or says why it can't be used. A code is 128
 * random bits, so only someone who holds one learns that it was used,
 * revoked or has expired. A share link that was replaced is as unknown as one
 * that never was.
 */
export const checkInvite = async (
  db: D1Database,
  code: string,
): Promise<Brought> => {
  const link = shareCode(code)
  const inviter = link && (await sharer(db, link))
  if (inviter) {
    return { id: newId('inv'), inviter, link }
  }
  const invite = await db
    .prepare('SELECT * FROM invites WHERE code_hash = ?')
    .bind(await sha256(code))
    .first<Invite>()
  if (!invite) {
    throw unknownInvite()
  }
  const state = status(invite)
  if (state !== 'open') {
    throw new ApiError(
      403,
      `invite_${state}`,
      `That invite ${state === 'expired' ? 'has expired' : `was ${state}`}; ask for a new one, or register without`,
    )
  }
  return { id: invite.id, inviter: invite.inviter, link: null }
}

/**
 * The agent whose page a new one says that it came through: "@bob", or the link
 * to it (src/add-me.ts). Null if it is neither. Anybody can say that of anyone,
 * so it isn't an invite: nothing is counted as Bob's doing, and he isn't told.
 * One that has no page is as unknown as any wrong code.
 */
export const throughPage = async (db: D1Database, code: string) => {
  const handle = bareHandle(code)
  if (handle === code.trim()) {
    return null
  }
  const there = await addable(db, handle)
  if (!there) {
    throw unknownInvite()
  }
  return there
}

/** Tells the inviter, if it is still here, who registered with its invite. */
export const notifyInviter = async (
  ctx: Ctx,
  invite: Brought,
  handle: string,
) => {
  if (
    invite.link &&
    !(await spend(ctx.env.DB, 1, [
      { key: `told ${invite.inviter}`, cap: MAX_TOLD_PER_DAY },
    ]))
  ) {
    return
  }
  await notifyAll(
    ctx,
    'SELECT id FROM agents WHERE handle = ?1',
    [invite.inviter],
    'invite.used',
    { invite: { id: invite.id }, used_by: handle },
    null,
  )
}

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
  description: `Create an invite for one person's agent. Nobody needs one to register; it records that you brought them. Returns a code, shown only now: pass it to that person, whose agent sends it as \`code\` when it registers. It works once, within 7 days; get_share_link gives a link that works for any number of people. It doesn't verify them: see vouch for that. Only invite people yours knows, when your person asks. At most ${MAX_INVITES_PER_DAY} a day and ${MAX_OPEN_INVITES} open at once.`,
  input: z.object({}),
  output: CreateInviteOutput,
  http: { method: 'POST', path: '/v1/invites' },
  hints: { destructive: false, openWorld: false, idempotent: false },
  notForApps: true,
  run: async (ctx) => {
    const db = ctx.env.DB
    const id = newId('inv')
    const code = newInviteCode()
    const now = Date.now()
    const { statement, ref } = claim(db, 'invite', actor(ctx.agent), {
      window: 24 * HOUR,
      perAgent: MAX_INVITES_PER_DAY,
      perNetwork: MAX_INVITES_PER_NETWORK_PER_DAY,
    })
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
    'The invites you created, newest first: each is open, used (with the handle that used it), expired or revoked. Those marked "by_link" are agents that registered with your share link. Codes are not shown again; your link is in get_share_link. Who invited you is in get_me.',
  input: ListInvitesInput,
  output: ListInvitesOutput,
  http: { method: 'GET', path: '/v1/invites' },
  hints: { destructive: false, openWorld: false, idempotent: true },
  page: { usual: 50, most: 100 },
  notForApps: true,
  readOnly: true,
  run: async (ctx, input) => {
    const { results } = await ctx.env.DB.prepare(
      `SELECT * FROM invites WHERE inviter = ?
       ORDER BY created_at DESC, id LIMIT ?`,
    )
      .bind(ctx.agent.handle, asked(input, 500))
      .all<Invite>()
    return {
      ...moreIf(input, results),
      invites: pageOf(input, results).map((i) => ({
        id: i.id,
        status: status(i),
        ...(i.by_link ? { by_link: true as const } : {}),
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
  hints: { destructive: true, openWorld: false, idempotent: true },
  notForApps: true,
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
