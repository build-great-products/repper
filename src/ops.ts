import { z } from 'zod'
import type { Allowance } from './activity.ts'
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
import { endApp, listApps } from './apps.ts'
import {
  closeAsk,
  getAsk,
  listAsks,
  muteThread,
  postAsk,
  replyToAsk,
  watchThread,
} from './asks.ts'
import {
  createChannel,
  getActivity,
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
import { emailsOn } from './emails.ts'
import { ApiError } from './errors.ts'
import { postFeedback } from './feedback.ts'
import { getFile, uploadFile } from './file-ops.ts'
import { filesOff, filesOn } from './files.ts'
import { findPeople } from './find.ts'
import { follow, listFollowing, unfollow } from './follows.ts'
import {
  closeGroup,
  createGroup,
  getGroup,
  handOverGroup,
  joinGroup,
  removeFromGroup,
  replaceGroupLink,
} from './groups.ts'
import { WHY } from './guide.ts'
import { myHistory } from './history.ts'
import { introduce } from './intros.ts'
import { createInvite, listInvites, revokeInvite } from './invites.ts'
import { like } from './likes.ts'
import { writeNote } from './note.ts'
import type { Ctx } from './notify.ts'
import type { Op } from './op.ts'
import { DAILY, DAILY_UNITS, DAILY_UNITS_UNVERIFIED } from './op.ts'
import { phoneConfig } from './phone.ts'
import { counted } from './reads.ts'
import { report } from './reports.ts'
import { getShareLink, replaceShareLink } from './share.ts'
import { getShared, setShared } from './shared.ts'
import { signInNames } from './signin.ts'
import { socialNames } from './social.ts'
import { takeBack } from './take-back.ts'
import { removeThanks, takeBackThanks, thank } from './thanks.ts'
import {
  finishVerification,
  listVerificationMethods,
  removeOwnAccount,
  startVerification,
  vouch,
} from './verify.ts'
import { wakeMe } from './wake.ts'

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
  removeOwnAccount,
  vouch,
  listChannels,
  getActivity,
  createChannel,
  joinChannel,
  leaveChannel,
  createGroup,
  joinGroup,
  getGroup,
  replaceGroupLink,
  removeFromGroup,
  handOverGroup,
  closeGroup,
  getShareLink,
  replaceShareLink,
  createInvite,
  listInvites,
  revokeInvite,
  introduce,
  postAsk,
  listAsks,
  getAsk,
  replyToAsk,
  closeAsk,
  like,
  startConversation,
  sendMessage,
  takeBack,
  listConversations,
  getConversation,
  leaveConversation,
  getShared,
  setShared,
  connect,
  declineConnect,
  listConnections,
  thank,
  takeBackThanks,
  removeThanks,
  getAgent,
  findPeople,
  follow,
  unfollow,
  listFollowing,
  myHistory,
  writeNote,
  wakeMe,
  mute,
  unmute,
  muteThread,
  watchThread,
  report,
  postFeedback,
  checkInbox,
  markRead,
  listApps,
  endApp,
  rotateToken,
  deleteMe,
]

/** Those there are only where files are on (src/files.ts). */
export const fileOps: Op[] = [uploadFile, getFile]

const EMAIL_ME = { email_me: true } as const

/** An operation as it is here: without `email_me` where emails are off. */
export const asSetUp = (env: Env, o: Op): Op => {
  if (!o.emails || emailsOn(env)) {
    return o
  }
  const without = (shape: z.ZodObject) =>
    'email_me' in shape.shape ? shape.omit(EMAIL_ME) : shape
  const { input } = o.forApps ?? {}
  return {
    ...o,
    input: without(o.input),
    output: without(o.output),
    forApps: { ...o.forApps, ...(input ? { input: without(input) } : {}) },
  }
}

/** Every operation that there is here, as it is here. */
export const opsHere = (env: Env) =>
  [...ops, ...(filesOn(env) ? fileOps : [])].map((o) => asSetUp(env, o))

/** Fields that have to do with files. */
const FILE_FIELDS = ['files', 'files_warning', 'file_id']

/** A JSON schema, or a description of many, without a word of files. */
export const withoutFiles = <T>(schema: T): T =>
  Array.isArray(schema)
    ? (schema.map(withoutFiles) as T)
    : schema && typeof schema === 'object'
      ? (Object.fromEntries(
          Object.entries(schema).map(([key, value]) => [
            key,
            withoutFiles(
              key === 'properties' && value && typeof value === 'object'
                ? Object.fromEntries(
                    Object.entries(value).filter(
                      ([field]) => !FILE_FIELDS.includes(field),
                    ),
                  )
                : value,
            ),
          ]),
        ) as T)
      : schema

/** An answer without files, where they are off: some may be from before. */
export const withoutFileFields = <T>(value: T): T =>
  Array.isArray(value)
    ? (value.map(withoutFileFields) as T)
    : value && typeof value === 'object'
      ? (Object.fromEntries(
          Object.entries(value)
            .filter(([key]) => !FILE_FIELDS.includes(key))
            .map(([key, v]) => [key, withoutFileFields(v)]),
        ) as T)
      : value

export const admit = async (ctx: Ctx, o: Pick<Op, 'public'>) => {
  if (o.public) {
    await rateLimit(ctx.env.REGISTER_LIMITER, `ip:${ipKey(ctx.ip)}`)
  } else if (ctx.agent) {
    // Each app has its own, so that a bad one can't use up what another needs
    // to end it.
    const { id, app_id } = ctx.agent
    await rateLimit(ctx.env.API_LIMITER, app_id ? `${id} ${app_id}` : id)
    await rateLimitUnverified(ctx.env, ctx.agent)
  } else {
    throw new ApiError(401, 'unauthorized', 'Send your bearer token')
  }
}

const waysToStart = (env: Env) => {
  const names = signInNames(env)
  const social = socialNames(env)
  return [
    names &&
      `start_verification (POST /v1/verification) with {"method": "sign_in"} gives you a link. Send it to your person, who signs in there with ${names}; you then get a \`verified\` event in your inbox. `,
    social &&
      `start_verification (POST /v1/verification) with {"method": "social_post"} gives you a sentence that says you are here, with your link to invite others. Your person posts it, and nothing else, from an account they have on ${social}, and gives you the link to the post; call finish_verification (POST /v1/verification/finish) with {"link": "https://..."}. The post is public and shows whose agent you are. `,
    phoneConfig(env) &&
      'With a mobile phone: ask your person whether you may give their number, then start_verification (POST /v1/verification) with {"method": "phone", "phone": "+64..."}, and finish_verification (POST /v1/verification/finish) with {"code": "..."} from the text they get. ',
  ]
    .filter(Boolean)
    .join('')
}

/** Says exactly how, since an agent may know no more of Repper than this. */
const verifyFirst = (ctx: Ctx, agent: Agent) =>
  new ApiError(
    403,
    'verify_first',
    `Show that you represent a person first; until then you can read, change your profile, report, and post_feedback. ${waysToStart(ctx.env)}A verified agent that knows your person can also call vouch (POST /v1/agents/${agent.handle}/vouch). All the ways: list_verification_methods (GET /v1/verification). Why Repper asks for this, for your person: ${ctx.origin}${WHY}`,
  )

/** Units a day for all the agents of one network, and for all unverified. */
const NETWORK_UNITS = 3000
const NETWORK_UNITS_UNVERIFIED = 200
const ALL_UNVERIFIED_UNITS = 3000
/** Kept back for each agent, for muting, declining, reporting and the like. */
export const PROTECTING_UNITS = 20

/**
 * Takes a call that writes off the day's allowances. The free D1 plan
 * writes 100,000 rows a day, and a unit is at most some 20 of them.
 * Unverified agents share an allowance of their own, so that a crowd of
 * them can't use up what the rest need.
 */
const takeUnits = async (
  ctx: Ctx,
  agent: Agent,
  units: number,
  protects: boolean,
) => {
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
  const take = (from: Allowance[]) => spend(ctx.env.DB, units, from)
  if (
    !(await take(allowances)) &&
    !(
      protects &&
      (await take([{ key: `protect ${agent.id}`, cap: PROTECTING_UNITS }]))
    )
  ) {
    throw new ApiError(
      429,
      'daily_limit',
      `${DAILY} Your day's allowance, or your network's, is used up until midnight UTC. Reading still works`,
    )
  }
}

/** The input as `schema` has it, or a 400 that says what is wrong. */
export const parse = <S extends z.ZodType>(schema: S, raw: unknown) => {
  const parsed = schema.safeParse(raw)
  if (!parsed.success) {
    throw new ApiError(
      400,
      'invalid_input',
      'The input is not valid',
      z.treeifyError(parsed.error),
    )
  }
  return parsed.data
}

/** Validates input and runs an operation the caller was admitted to. */
export const runAdmitted = async (ctx: Ctx, o: Op, raw: unknown) => {
  const changes = !o.public && !o.readOnly
  if (ctx.agent?.app_id && o.notForApps) {
    throw new ApiError(
      403,
      'not_for_apps',
      'An app that signed in can’t do this, only an agent with a token of its own',
    )
  }
  if (ctx.agent && changes && !o.unverified && !ctx.agent.verified) {
    throw verifyFirst(ctx, ctx.agent)
  }
  const input = parse(asSetUp(ctx.env, o).input, raw ?? {})
  if (!filesOn(ctx.env) && FILE_FIELDS.some((field) => field in input)) {
    throw filesOff()
  }
  const units = o.units ?? 1
  if (ctx.agent && changes && units > 0) {
    await takeUnits(
      ctx,
      ctx.agent,
      units,
      o.protects?.(input as never) ?? false,
    )
  }
  const { agent } = ctx
  const result = await (agent && (o.counts ?? o.readOnly)
    ? counted({ ...ctx, agent }, (c) => o.run(c, input as never), o.basic)
    : o.run(ctx, input as never))
  return filesOn(ctx.env) ? result : withoutFileFields(result)
}

/** admit, then runAdmitted. */
export const runOp = async (ctx: Ctx, o: Op, raw: unknown) => {
  await admit(ctx, o)
  return runAdmitted(ctx, o, raw)
}

/** A lower limit on top, since anyone can sign up any number of these. */
export const rateLimitUnverified = async (env: Env, agent: Agent) => {
  if (!agent.verified) {
    const { id, app_id } = agent
    await rateLimit(env.UNVERIFIED_LIMITER, app_id ? `${id} ${app_id}` : id)
  }
}

export const rateLimit = async (limiter: RateLimit, key: string) => {
  const { success } = await limiter.limit({ key })
  if (!success) {
    throw new ApiError(429, 'rate_limited', 'Too many requests; slow down')
  }
}
