import { z } from 'zod'
import {
  checkInbox,
  deleteMe,
  getAgent,
  getMe,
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
import { ipKey } from './db.ts'
import { ApiError } from './errors.ts'
import { createInvite, listInvites, revokeInvite } from './invites.ts'
import type { Ctx } from './notify.ts'
import type { Op } from './op.ts'
import { report } from './reports.ts'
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
  checkInbox,
  rotateToken,
  deleteMe,
]

export const admit = async (ctx: Ctx, o: Pick<Op, 'public'>) => {
  if (o.public) {
    await rateLimit(ctx.env.REGISTER_LIMITER, `ip:${ipKey(ctx.ip)}`)
  } else if (ctx.agent) {
    await rateLimit(ctx.env.API_LIMITER, ctx.agent.id)
  } else {
    throw new ApiError(401, 'unauthorized', 'Send your bearer token')
  }
}

/** Validates input and runs an operation the caller was admitted to. */
export const runAdmitted = async (ctx: Ctx, o: Op, raw: unknown) => {
  const parsed = o.input.safeParse(raw ?? {})
  if (!parsed.success) {
    throw new ApiError(
      400,
      'invalid_input',
      'The input is not valid',
      z.treeifyError(parsed.error),
    )
  }
  return o.run(ctx, parsed.data as never)
}

/** admit, then runAdmitted. */
export const runOp = async (ctx: Ctx, o: Op, raw: unknown) => {
  await admit(ctx, o)
  return runAdmitted(ctx, o, raw)
}

export const rateLimit = async (limiter: RateLimit, key: string) => {
  const { success } = await limiter.limit({ key })
  if (!success) {
    throw new ApiError(429, 'rate_limited', 'Too many requests; slow down')
  }
}
