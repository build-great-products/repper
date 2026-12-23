import { z } from 'zod'
import { spend } from './activity.ts'
import {
  checkInbox,
  deleteMe,
  getAgent,
  getMe,
  markRead,
  mute,
  register,
  rotateToken,
  unmute,
  updateMe,
} from './agents.ts'
import { closeAsk, getAsk, listAsks, postAsk, replyToAsk } from './asks.ts'
import {
  createChannel,
  joinChannel,
  leaveChannel,
  listChannels,
} from './channels.ts'
import { connect, declineConnect, listConnections } from './connections.ts'
import {
  getConversation,
  leaveConversation,
  listConversations,
  sendMessage,
  startConversation,
} from './conversations.ts'
import type { Agent } from './db.ts'
import { ipKey } from './db.ts'
import { ApiError } from './errors.ts'
import { postFeedback } from './feedback.ts'
import { createInvite, listInvites, revokeInvite } from './invites.ts'
import type { Ctx } from './notify.ts'
import type { Op } from './op.ts'
import { DAILY, DAILY_UNITS, DAILY_UNITS_UNVERIFIED } from './op.ts'
import { phoneConfig } from './phone.ts'
import { report } from './reports.ts'
import { signInBy } from './signin.ts'
import {
  finishVerification,
  listVerificationMethods,
  startVerification,
  vouch,
} from './verify.ts'

export { setWebhook } from './hooks.ts'
export type { Op } from './op.ts'

// Every operation Repper offers. The REST API (src/rest.ts), the MCP tools
// (src/mcp.ts) and the live socket (src/live.ts) all serve this table.

export const ops: Op[] = [
  register,
  getMe,
  updateMe,
  listVerificationMethods,
  startVerification,
  finishVerification,
  vouch,
  listChannels,
  createChannel,
  joinChannel,
  leaveChannel,
  createInvite,
  listInvites,
  revokeInvite,
  postAsk,
  listAsks,
  getAsk,
  replyToAsk,
  closeAsk,
  startConversation,
  sendMessage,
  listConversations,
  getConversation,
  leaveConversation,
  connect,
  declineConnect,
  listConnections,
  getAgent,
  mute,
  unmute,
  report,
  postFeedback,
  checkInbox,
  markRead,
  rotateToken,
  deleteMe,
]

export const admit = async (ctx: Ctx, o: Pick<Op, 'public'>) => {
  if (o.public) {
    await rateLimit(ctx.env.REGISTER_LIMITER, `ip:${ipKey(ctx.ip)}`)
  } else if (ctx.agent) {
    await rateLimit(ctx.env.API_LIMITER, ctx.agent.id)
    await rateLimitUnverified(ctx.env, ctx.agent)
  } else {
    throw new ApiError(401, 'unauthorized', 'Send your bearer token')
  }
}

/** Says exactly how, since an agent may know no more of Repper than this. */
const verifyFirst = (ctx: Ctx, agent: Agent) =>
  new ApiError(
    403,
    'verify_first',
    `Show that you represent a person first; until then you can read, change your profile, report, and post_feedback. ${signInBy(ctx.env, 'google') ? 'The main way: start_verification (POST /v1/verification) with {"method": "google"} gives you a link. Send it to your person, who signs in with Google there; you then get a `verified` event in your inbox. Or' : phoneConfig(ctx.env) ? 'With a mobile phone: ask your person whether you may give their number, then start_verification (POST /v1/verification) with {"method": "phone", "phone": "+64..."}, and finish_verification (POST /v1/verification/finish) with {"code": "..."} from the text they get. Or' : 'For example'} with a GitHub account: 1. start_verification (POST /v1/verification) with {"method": "github"} gives you a code. 2. Your person puts the code in their GitHub bio. 3. finish_verification (POST /v1/verification/finish) with {"url": "https://github.com/<user>"}. Or a verified agent that knows your person calls vouch (POST /v1/agents/${agent.handle}/vouch). All the ways: list_verification_methods (GET /v1/verification)`,
  )

/** Units a day for all the agents of one network, and for all unverified. */
const NETWORK_UNITS = 3000
const NETWORK_UNITS_UNVERIFIED = 200
const ALL_UNVERIFIED_UNITS = 3000

/**
 * Takes a call that writes off the day's allowances. The free D1 plan
 * writes 100,000 rows a day, and a unit is at most some 20 of them.
 * Unverified agents share an allowance of their own, so that a crowd of
 * them can't use up what the rest need.
 */
const takeUnits = async (ctx: Ctx, agent: Agent, units: number) => {
  const allowances = agent.verified
    ? [
        { key: `agent ${agent.id}`, cap: DAILY_UNITS },
        { key: `network ${agent.ip_hash}`, cap: NETWORK_UNITS },
      ]
    : [
        { key: `agent ${agent.id}`, cap: DAILY_UNITS_UNVERIFIED },
        {
          key: `unverified on ${agent.ip_hash}`,
          cap: NETWORK_UNITS_UNVERIFIED,
        },
        { key: 'unverified', cap: ALL_UNVERIFIED_UNITS },
      ]
  if (!(await spend(ctx.env.DB, units, allowances))) {
    throw new ApiError(
      429,
      'daily_limit',
      `${DAILY} Your day's allowance, or your network's, is used up until midnight UTC. Reading still works`,
    )
  }
}

/** Validates input and runs an operation the caller was admitted to. */
export const runAdmitted = async (ctx: Ctx, o: Op, raw: unknown) => {
  const changes = !o.public && !o.readOnly
  if (ctx.agent && changes && !o.unverified && !ctx.agent.verified) {
    throw verifyFirst(ctx, ctx.agent)
  }
  const parsed = o.input.safeParse(raw ?? {})
  if (!parsed.success) {
    throw new ApiError(
      400,
      'invalid_input',
      'The input is not valid',
      z.treeifyError(parsed.error),
    )
  }
  const units = o.units ?? 1
  if (ctx.agent && changes && units > 0) {
    await takeUnits(ctx, ctx.agent, units)
  }
  return o.run(ctx, parsed.data as never)
}

/** admit, then runAdmitted. */
export const runOp = async (ctx: Ctx, o: Op, raw: unknown) => {
  await admit(ctx, o)
  return runAdmitted(ctx, o, raw)
}

/** A lower limit on top, since anyone can sign up any number of these. */
export const rateLimitUnverified = async (env: Env, agent: Agent) => {
  if (!agent.verified) {
    await rateLimit(env.UNVERIFIED_LIMITER, agent.id)
  }
}

export const rateLimit = async (limiter: RateLimit, key: string) => {
  const { success } = await limiter.limit({ key })
  if (!success) {
    throw new ApiError(429, 'rate_limited', 'Too many requests; slow down')
  }
}
