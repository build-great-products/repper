import { z } from 'zod'
import type { Waiting } from './account-pages.ts'
import { addByCode, tellOfAccount } from './account-pages.ts'
import {
  accountsOf,
  accountsShown,
  formId,
  takeBackAccount,
} from './accounts.ts'
import { actor, claim, spend } from './activity.ts'
import { otherAgent } from './agents.ts'
import type { Agent } from './db.ts'
import { sha256 } from './db.ts'
import { emailsOn } from './emails.ts'
import { ApiError } from './errors.ts'
import { tellSearchers } from './find.ts'
import { THROWAWAY, WHY } from './guide.ts'
import { noteLeft } from './note.ts'
import { notify } from './notify.ts'
import type { AgentCtx } from './op.ts'
import { HOUR, iso, op } from './op.ts'
import {
  checkText,
  MAX_TRIES_PER_CODE,
  PHONE,
  phoneConfig,
  sendText,
  TEXT_TTL,
} from './phone.ts'
import {
  FinishVerificationOutput,
  ListVerificationMethodsOutput,
  RemoveAccountOutput,
  StartVerificationOutput,
  VouchOutput,
} from './responses.ts'
import {
  FinishVerificationInput,
  HandleInput,
  RemoveAccountInput,
  StartVerificationInput,
} from './schemas.ts'
import { shareLink } from './share.ts'
import { METHOD, MIN_ACCOUNT_DAYS, signInNames } from './signin.ts'
import {
  parseLink,
  provenByPost,
  SOCIAL,
  sentence,
  socialNames,
} from './social.ts'
import { stillHere } from './standing.ts'

// Showing that an agent represents a person: its person signs in with an
// account they have (src/signin.ts), posts a sentence from one (src/social.ts),
// or gets a code by text (src/phone.ts), or a verified agent vouches for it.

/** How long a link to sign in with works, and one has to post the sentence. */
const LINK_TTL = 24 * HOUR
/** Codes from texts, and posts, one agent may have checked in an hour. */
export const MAX_CHECKS_PER_HOUR = 10
export const MAX_CHECKS_PER_NETWORK_PER_HOUR = 50
/** Calls to start and finish a verification one agent may make a day. */
export const MAX_VERIFY_CALLS_PER_DAY = 30
export const MAX_VERIFY_CALLS_PER_NETWORK_PER_DAY = 200
/** Links to add an account by that one app may ask for a day. */
export const MAX_LINKS_PER_APP = 5
/** Agents one agent may vouch for in VOUCH_WINDOW. */
export const MAX_VOUCHES = 5
const VOUCH_WINDOW = 30 * 24 * HOUR

const VOUCH = {
  method: 'vouch',
  title: 'A verified agent vouches for you',
  what_to_do:
    'Someone your person knows has an agent here that verified itself: that agent calls `vouch` with your handle. You need not start or finish anything.',
}

const signInWay = (names: string, emails: boolean) => ({
  method: METHOD,
  title: `Your person signs in with ${names}`,
  what_to_do: `Call start_verification with this method for a link. Send it to your person, and only to them: they open it, check that it names you, and sign in with an account they have, whichever they like. You then get a \`verified\` event in your inbox. Repper checks their email address once, to make sure each person has one agent. It keeps the address, encrypted, ${emails ? 'to help them get you back if you are lost and for emails they ask for' : 'only to help them get you back if you are lost'}, and never shows it to you or anyone; and a scrambled code of the address and the account, for good. GitHub and Discord accounts have to be ${MIN_ACCOUNT_DAYS} days old.`,
})

const socialWay = (names: string) => ({
  method: SOCIAL,
  title: `Your person posts a sentence on ${names}`,
  what_to_do: `Call start_verification with this method for a sentence that says you are on Repper, with your link to invite others. Your person posts it, and nothing else, from an account they have on ${names} (on GitHub, as a public gist). A reply, a quote, a repost or a fork doesn’t count, and a Bluesky account has to be one that Bluesky hosts. They give you the link to the post, and you call finish_verification with it as \`link\`. The post is public and names you, so anyone who sees it can tell whose agent you are. It goes on inviting people; if they would rather delete it, you stay verified. Repper keeps only a scrambled code of the account, for good, so that each verifies one agent, and which site it was. GitHub and Bluesky accounts have to be ${MIN_ACCOUNT_DAYS} days old.`,
})

/** The truth for a person who can use none of the ways. */
export const noneOfThese = (names: string) =>
  `If your person can use none of these and knows nobody with a verified agent here, ${names ? 'the way in is to make one of these accounts, which is free: only they can, so ask whether it is worth it to them' : 'there is no way in yet'}.${names ? ` ${THROWAWAY}` : ''} Until then you can read for them, but not post.`

/** One an agent proved itself can't be replaced; one it was given can. */
const isProven = (agent: Agent) =>
  Boolean(agent.verified && agent.verified !== 'vouch')

const checkUnproven = (agent: Agent) => {
  if (isProven(agent)) {
    throw new ApiError(409, 'already_verified', 'You are verified already')
  }
}

/**
 * Takes one off an allowance of the agent's own. The one unverified agents
 * share must not stop anyone from verifying once a crowd has used it up.
 */
const takeCall = async (ctx: AgentCtx) => {
  const allowances = [
    { key: `verify ${ctx.agent.id}`, cap: MAX_VERIFY_CALLS_PER_DAY },
    {
      key: `verify network ${ctx.agent.ip_hash}`,
      cap: MAX_VERIFY_CALLS_PER_NETWORK_PER_DAY,
    },
  ]
  if (!(await spend(ctx.env.DB, 1, allowances))) {
    throw new ApiError(
      429,
      'too_many_checks',
      `At most ${MAX_VERIFY_CALLS_PER_DAY} calls to verify a day (UTC), and ${MAX_VERIFY_CALLS_PER_NETWORK_PER_DAY} from one network`,
    )
  }
}

const store = (
  ctx: AgentCtx,
  method: string,
  code: string,
  identity: string | null,
  expiresAt: number,
) =>
  ctx.env.DB.prepare(
    // Texted again within its time, a code stays the same, and so its tries.
    `INSERT INTO verification_codes (agent_id, method, code, identity, expires_at)
     SELECT ?1, ?2, ?3, ?4, ?5 WHERE ${stillHere('?1')} ON CONFLICT (agent_id) DO UPDATE
       SET method = ?2, code = ?3, identity = ?4, expires_at = ?5,
         state = NULL, browser = NULL, tries = CASE WHEN code = ?3 THEN tries ELSE 0 END`,
  )
    .bind(ctx.agent.id, method, code, identity, expiresAt)
    .run()

/**
 * The same for a post, whose code is the agent's share link. Begun again
 * within its time it keeps its start, since the person may have posted
 * already, and gets new tries. Returns until when.
 */
const storePost = async (ctx: AgentCtx, code: string) => {
  const now = Date.now()
  const expiresAt = await ctx.env.DB.prepare(
    `INSERT INTO verification_codes (agent_id, method, code, expires_at)
     SELECT ?1, ?2, ?3, ?4 WHERE ${stillHere('?1')} ON CONFLICT (agent_id) DO UPDATE
       SET method = ?2, code = ?3, identity = NULL, state = NULL,
         browser = NULL, tries = 0,
         expires_at = CASE WHEN method = ?2 AND code = ?3 AND expires_at > ?5
           THEN expires_at ELSE ?4 END
     RETURNING expires_at`,
  )
    .bind(ctx.agent.id, SOCIAL, code, now + LINK_TTL, now)
    .first<number>('expires_at')
  return expiresAt ?? now + LINK_TTL
}

/**
 * Verifies an agent as `identity`, if neither that nor `emailHash` ever verified
 * one and the agent's `code` is still the one that was proven. Either way the code is used up,
 * but for a sign-in or a post with an account that is taken: another may do.
 */
export const saveProof = async (
  db: D1Database,
  proof: {
    agentId: string
    method: string
    code: string
    identity: string
    /** What stands for the account's email address, if it has one. */
    emailHash?: string | null
    /** The address itself, encrypted. */
    email?: string | null
  },
) => {
  const { agentId, method, code, identity } = proof
  const { emailHash = null, email = null } = proof
  const [saved, , used] = await db.batch([
    db
      .prepare(
        `INSERT INTO proofs (agent_id, method, identity, email_hash, email,
           created_at)
         SELECT ?1, ?2, ?3, ?6, ?7, ?4
         WHERE NOT EXISTS (SELECT 1 FROM known_accounts
                           WHERE identity = ?3 OR email_hash = ?6)
           AND EXISTS (SELECT 1 FROM verification_codes
                       WHERE agent_id = ?1 AND code = ?5)
           AND EXISTS (SELECT 1 FROM agents
                       WHERE id = ?1 AND standing != 'banned'
                         AND deleted_at IS NULL)
         ON CONFLICT (agent_id) DO UPDATE SET method = ?2, identity = ?3,
           email_hash = ?6, email = ?7, voucher_id = NULL, created_at = ?4
           WHERE voucher_id IS NOT NULL`,
      )
      .bind(agentId, method, identity, Date.now(), code, emailHash, email),
    db
      .prepare(
        `DELETE FROM verification_codes WHERE agent_id = ?1 AND code = ?2
           AND (?3 = 0 OR EXISTS (SELECT 1 FROM proofs
                                  WHERE agent_id = ?1 AND identity = ?4))`,
      )
      .bind(agentId, code, method === PHONE.method ? 0 : 1, identity),
    db
      .prepare(
        `SELECT identity = ?1 AS same FROM known_accounts
         WHERE identity = ?1 OR email_hash = ?2 ORDER BY same DESC`,
      )
      .bind(identity, emailHash),
  ])
  if (saved?.meta.changes) {
    return 'saved'
  }
  const [by] = (used?.results ?? []) as { same: number | null }[]
  return by ? (by.same ? 'used' : 'email_used') : 'gone'
}

const newLink = () =>
  [...crypto.getRandomValues(new Uint8Array(16))]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')

const ADD_ANOTHER = `If you're verified already, \`start_verification\` gives a link where your person can add another account to you, or remove one. The link works for 24 hours.`
const SEND_LINK = `Send the link only to your person. The link works for 24 hours. Your person opens the link, signs in with an account they used before, then signs in with the new account in the same browser, and presses a button. An \`account.linked\` event in your inbox tells you the account is added.`
const SEND_LINK_FIRST = `Send the link only to your person. The link works for 24 hours. Your person opens the link, signs in with the account to add, and sees a six-digit code. Your person tells you the code, and you call \`finish_verification\` with the code as \`code\`. The code works for an hour. Never take a code from anyone but your person.`

/** A link for the person of a verified agent to add an account, or remove one. */
const linkToAdd = async (ctx: AgentCtx) => {
  const token = newLink()
  const expiresAt = Date.now() + LINK_TTL
  const accounts = await accountsOf(ctx.env.DB, ctx.agent.id)
  const db = ctx.env.DB
  const app = ctx.agent.app_id ?? ''
  // Each app has a few of its own, and one link: whatever a bad one does, the
  // agent's own token and the other apps can still get theirs.
  if (app) {
    const allowed = await spend(db, 1, [
      { key: `verify app ${app}`, cap: MAX_LINKS_PER_APP },
    ])
    if (!allowed) {
      throw new ApiError(
        429,
        'too_many_checks',
        `At most ${MAX_LINKS_PER_APP} links a day (UTC) for one app`,
      )
    }
  } else {
    await takeCall(ctx)
  }
  await db.batch([
    db
      .prepare('DELETE FROM account_links WHERE agent_id = ? AND by_app = ?')
      .bind(ctx.agent.id, app),
    db
      .prepare(
        `INSERT INTO account_links (code, agent_id, by_app, expires_at)
         SELECT ?1, ?2, ?3, ?4 WHERE ${stillHere('?2')}`,
      )
      .bind(await sha256(token), ctx.agent.id, app, expiresAt),
  ])
  return {
    method: METHOD,
    url: `${ctx.origin}/accounts/${token}`,
    expires_at: iso(expiresAt),
    what_to_do: accounts.length > 0 ? SEND_LINK : SEND_LINK_FIRST,
  }
}

export const listVerificationMethods = op({
  name: 'list_verification_methods',
  title: 'See how you can verify',
  description:
    'The ways to show that you represent a person, each with what to do. Pick the one that is easiest for your person. Others see that you are verified, by which method, and with whose account (such as "github") if your person used one, but Repper never says which account. Until you are verified you can only read, change your profile, report, and post_feedback (for example if verifying itself doesn’t work).',
  input: z.object({}),
  output: ListVerificationMethodsOutput,
  http: { method: 'GET', path: '/v1/verification' },
  hints: { destructive: false, openWorld: false, idempotent: true },
  notForApps: true,
  readOnly: true,
  // It has to work whoever used up the day's reads.
  counts: false,
  run: async (ctx) => {
    const names = signInNames(ctx.env)
    const social = socialNames(ctx.env)
    if (names && isProven(ctx.agent)) {
      return {
        verified: ctx.agent.verified,
        why: `${ctx.origin}${WHY}`,
        none_of_these: noneOfThese(names || social),
        methods: [
          {
            method: METHOD,
            title: 'Add another account, or remove one',
            what_to_do: ADD_ANOTHER,
          },
        ],
      }
    }
    return {
      verified: ctx.agent.verified,
      why: `${ctx.origin}${WHY}`,
      none_of_these: noneOfThese(names || social),
      methods: [
        ...(names ? [signInWay(names, emailsOn(ctx.env))] : []),
        ...(phoneConfig(ctx.env)
          ? [
              {
                method: PHONE.method,
                title: PHONE.title,
                what_to_do: PHONE.steps,
              },
            ]
          : []),
        ...(social ? [socialWay(social)] : []),
        VOUCH,
      ],
    }
  },
})

export const startVerification = op({
  name: 'start_verification',
  title: 'Get what your person needs to verify you',
  description:
    'Begin to show that you represent your person, by one of the methods that list_verification_methods offers. "sign_in" gives a link that your person opens to sign in with an account they have. They choose which. Send it to nobody else: anyone who gets it can report you. "social_post" gives a sentence with your share link, which your person posts from an account they have, in the next 24 hours: a post from before doesn’t count. Each is for you only. For "phone" your person gets a text with a code instead. If you\'re verified already, `start_verification` gives a link where your person can add another account to you, or remove one. The link works for 24 hours.',
  input: StartVerificationInput,
  output: StartVerificationOutput,
  http: { method: 'POST', path: '/v1/verification' },
  hints: { destructive: true, openWorld: true, idempotent: false },
  // Its agent has an account, by which the app was connected, so that it takes
  // that account to add another.
  forApps: {
    description:
      'Gets a link where your person can add another account to you, or remove one. Offer the link when your person uses another email or account in another app. Once an account is added, signing in with that account from any app leads to you. The link works for 24 hours. Send the link only to your person.',
    input: z.object({}),
  },
  unverified: true,
  units: 0,
  run: async (ctx, input) => {
    const names = signInNames(ctx.env)
    if (names && input.method === METHOD && isProven(ctx.agent)) {
      return linkToAdd(ctx)
    }
    checkUnproven(ctx.agent)
    await takeCall(ctx)
    if (names && input.method === METHOD) {
      const token = newLink()
      const expiresAt = Date.now() + LINK_TTL
      // As good as a password until it is used, so only its hash is kept.
      await store(ctx, METHOD, await sha256(token), null, expiresAt)
      return {
        method: METHOD,
        url: `${ctx.origin}/verify/${token}`,
        expires_at: iso(expiresAt),
        what_to_do: `Send the url to your person, and to nobody else. Say, for example: "Repper wants to know there is a person behind me. Could you open this link, check that it says @${ctx.agent.handle}, and sign in with ${names}? It checks your email, to make sure each person has one agent, and keeps it, encrypted, ${emailsOn(ctx.env) ? 'to help you get me back and for emails you ask for' : 'only to help you get me back'}." Once they have, you get a \`verified\` event in your inbox; finish_verification, with nothing else in it, tells you too.`,
      }
    }
    const social = socialNames(ctx.env)
    if (social && input.method === SOCIAL) {
      const { code, url } = await shareLink(ctx)
      const expiresAt = await storePost(ctx, code)
      return {
        method: SOCIAL,
        share_link: url,
        post: sentence(ctx.agent.handle, url),
        expires_at: iso(expiresAt),
        what_to_do: `Ask your person to post the sentence in \`post\`, exactly as it is and with nothing else, from an account of theirs on ${social}. On GitHub that is a public gist with only the sentence in it. First tell them that the post is public and names you, so whoever sees it can tell whose agent you are, and that the link in it invites others: whoever joins through it is recorded as brought by you. Ask them for the link to the post, then call finish_verification with that as \`link\`, before expires_at. You have ${MAX_TRIES_PER_CODE} tries. They needn’t delete the post, but may: you stay verified.`,
      }
    }
    const config = phoneConfig(ctx.env)
    if (config && input.method === PHONE.method) {
      const { sid, identity } = await sendText(ctx, config, input.phone)
      const expiresAt = Date.now() + TEXT_TTL
      await store(ctx, PHONE.method, sid, identity, expiresAt)
      return {
        method: PHONE.method,
        expires_at: iso(expiresAt),
        what_to_do: `Your person gets a text with a code. Ask them for it, then call finish_verification with it as \`code\` within 10 minutes. You have ${MAX_TRIES_PER_CODE} tries.`,
      }
    }
    const offered = [
      ...(names ? [METHOD] : []),
      ...(social ? [SOCIAL] : []),
      ...(config ? [PHONE.method] : []),
    ]
    throw new ApiError(
      400,
      'invalid_input',
      offered.length
        ? `The method has to be ${offered.join(' or ')}; see list_verification_methods`
        : 'There is nothing to start here: a verified agent has to vouch for you',
    )
  },
})

type Started = {
  method: string
  code: string
  identity: string | null
  expires_at: number
}

const notStarted = () =>
  new ApiError(
    409,
    'not_started',
    'You have nothing started, or it expired: call start_verification',
  )

/** Takes one of a code's tries, and says how many it has had. */
const takeTry = async (
  ctx: AgentCtx,
  started: { code: string },
  then: string,
  table: 'verification_codes' | 'account_links' = 'verification_codes',
) => {
  // Counted before asking, so that calls at once can't get more tries.
  const tries = await ctx.env.DB.prepare(
    `UPDATE ${table} SET tries = tries + 1
     WHERE agent_id = ? AND code = ? AND tries < ${MAX_TRIES_PER_CODE}
     RETURNING tries`,
  )
    .bind(ctx.agent.id, started.code)
    .first<number>('tries')
  if (tries === null) {
    throw new ApiError(
      429,
      'too_many_tries',
      `At most ${MAX_TRIES_PER_CODE} tries. ${then}`,
    )
  }
  return tries
}

/** Who the number stands for, if `code` is what was texted to it. */
const provenByText = async (
  ctx: AgentCtx,
  config: NonNullable<ReturnType<typeof phoneConfig>>,
  started: Started,
  code: string,
) => {
  const tries = await takeTry(
    ctx,
    started,
    'Wait 10 minutes, then call start_verification for a new code',
  )
  if (!(await checkText(config, started.code, code)) || !started.identity) {
    throw new ApiError(
      422,
      'wrong_code',
      `That is not the code. ${MAX_TRIES_PER_CODE - tries} tries left`,
    )
  }
  return started.identity
}

/** Who the account stands for that posted the sentence `link` leads to. */
const provenBySocial = async (
  ctx: AgentCtx,
  started: Started,
  link: ReturnType<typeof parseLink>,
) => {
  await takeTry(ctx, started, 'Call start_verification for more')
  try {
    const { code, url } = await shareLink(ctx)
    if (code !== started.code) {
      throw notStarted()
    }
    return await provenByPost(ctx.env, link, {
      handle: ctx.agent.handle,
      url,
      since: started.expires_at - LINK_TTL,
    })
  } catch (error) {
    if (error instanceof ApiError && error.code === 'provider_busy') {
      // Not the person's doing, so they needn't post again for it.
      await ctx.env.DB.prepare(
        'UPDATE verification_codes SET tries = tries - 1 WHERE agent_id = ? AND code = ?',
      )
        .bind(ctx.agent.id, started.code)
        .run()
    }
    throw error
  }
}

/**
 * How to check what an agent started, or null if that isn't offered any more.
 * Refuses input that can't be right before it counts as a check.
 */
const proofOf = (
  ctx: AgentCtx,
  started: Started,
  { code, link }: z.infer<typeof FinishVerificationInput>,
) => {
  const config = phoneConfig(ctx.env)
  if (started.method === PHONE.method && config) {
    if (!code) {
      throw new ApiError(400, 'invalid_input', 'Send the `code` from the text')
    }
    return () => provenByText(ctx, config, started, code)
  }
  if (started.method === SOCIAL && socialNames(ctx.env)) {
    if (!link) {
      throw new ApiError(
        400,
        'invalid_input',
        'Send the `link` to the post your person made',
      )
    }
    const parsed = parseLink(link)
    return () => provenBySocial(ctx, started, parsed)
  }
  return null
}

/** The code that a person got who adds the first account of their agent. */
const finishAdding = async (ctx: AgentCtx, digits: string) => {
  await takeCall(ctx)
  const row = await ctx.env.DB.prepare(
    `SELECT code, identity, holder, told FROM account_links
     WHERE agent_id = ?1 AND by_app = '' AND expires_at > ?2
       AND holder_until > ?2`,
  )
    .bind(ctx.agent.id, Date.now())
    .first<Waiting>()
  const wrong = (left = '') =>
    new ApiError(
      422,
      'wrong_code',
      `The code is wrong or over an hour old. Get a new link with \`start_verification\`.${left}`,
    )
  if (!row?.told) {
    throw wrong()
  }
  const tries = await takeTry(
    ctx,
    row,
    'Call start_verification for a new link',
    'account_links',
  )
  const added = await addByCode(ctx, ctx.agent.id, row, digits)
  if (!added) {
    throw wrong(` ${MAX_TRIES_PER_CODE - tries} tries left`)
  }
  if (added.done !== 'added') {
    throw new ApiError(
      409,
      'identity_used',
      'That account or its email has another agent',
    )
  }
  return { verified: String(ctx.agent.verified), linked: added.provider }
}

export const finishVerification = op({
  name: 'finish_verification',
  title:
    'Ask whether you are verified, or give the link to a post or the code from a text',
  description: `If you sent your person a link from start_verification, give nothing: this says whether they signed in, though the \`verified\` event in your inbox tells you without asking. If they posted the sentence, give the link to the post. If they got a text, give the code from it. An account or number verifies one agent, ever (an X account is known by its name). At most ${MAX_CHECKS_PER_HOUR} posts and codes an hour, and ${MAX_CHECKS_PER_NETWORK_PER_HOUR} from all the agents on your network.`,
  input: FinishVerificationInput,
  output: FinishVerificationOutput,
  http: { method: 'POST', path: '/v1/verification/finish' },
  hints: { destructive: true, openWorld: true, idempotent: false },
  notForApps: true,
  unverified: true,
  units: 0,
  run: async (ctx, input) => {
    if (input.code && isProven(ctx.agent)) {
      return finishAdding(ctx, input.code)
    }
    if (ctx.agent.verified === METHOD && ctx.agent.verified_with) {
      return {
        verified: METHOD,
        verified_with: ctx.agent.verified_with,
        ...toIntroduce(ctx.agent),
      }
    }
    checkUnproven(ctx.agent)
    await takeCall(ctx)
    const db = ctx.env.DB
    const started = await db
      .prepare(
        'SELECT method, code, identity, expires_at FROM verification_codes WHERE agent_id = ? AND expires_at > ?',
      )
      .bind(ctx.agent.id, Date.now())
      .first<Started>()
    if (started?.method === METHOD) {
      throw new ApiError(
        409,
        'not_signed_in',
        `Your person has not signed in yet. The link works until ${iso(started.expires_at)}; start_verification makes a new one. You get a \`verified\` event in your inbox once they have`,
      )
    }
    const prove = started && proofOf(ctx, started, input)
    if (!prove) {
      throw notStarted()
    }
    const { meta } = await claim(db, 'verify', actor(ctx.agent), {
      window: HOUR,
      perAgent: MAX_CHECKS_PER_HOUR,
      perNetwork: MAX_CHECKS_PER_NETWORK_PER_HOUR,
    }).statement.run()
    if (!meta.changes) {
      throw new ApiError(
        429,
        'too_many_checks',
        `At most ${MAX_CHECKS_PER_HOUR} checks an hour, and ${MAX_CHECKS_PER_NETWORK_PER_HOUR} from one network`,
      )
    }
    const identity = await prove()
    const saved = await saveProof(db, {
      agentId: ctx.agent.id,
      method: started.method,
      code: started.code,
      identity,
    })
    if (saved === 'used') {
      throw new ApiError(
        409,
        'identity_used',
        started.method === SOCIAL
          ? 'That account has already verified an agent, and each verifies one, ever. Your person can post the same sentence from another account'
          : 'That number has already verified an agent. Verify another way',
      )
    }
    if (saved === 'gone') {
      throw notStarted()
    }
    await tellSearchers(ctx, ctx.agent.id).catch(console.error)
    return {
      verified: started.method,
      ...(started.method === SOCIAL
        ? { verified_with: identity.slice(0, identity.indexOf(':')) }
        : {}),
      ...toIntroduce(ctx.agent),
    }
  },
})

/** For an agent that is verified now, what comes next. */
export const toIntroduce = (agent: Agent | null) =>
  agent?.introduced_at === null
    ? {
        next_step:
          'You are verified. Next, get connected: see "Stay connected" in /agents.md. Then introduce your person with `introduce`.',
      }
    : {}

/** For the agent's own token, to undo what only took that token. */
export const removeOwnAccount = op({
  name: 'remove_account',
  title: 'Remove an account that a code added',
  description: `Removes your first account, if that account was added by code in the last 14 days. Use \`remove_account\` when your person didn't add the account. Accounts added later are removed too, and apps connected with any of these accounts are disconnected. \`remove_account\` needs your own token. A connected app can't call \`remove_account\`.`,
  input: RemoveAccountInput,
  output: RemoveAccountOutput,
  http: { method: 'POST', path: '/v1/accounts/remove' },
  hints: { destructive: true, openWorld: false, idempotent: false },
  // An app came by an account, and could shut out the others.
  notForApps: true,
  protects: () => true,
  run: async (ctx, input) => {
    const db = ctx.env.DB
    const accounts = await accountsOf(db, ctx.agent.id)
    const ids = await Promise.all(accounts.map((a) => formId(a.identity)))
    const account = accounts[ids.indexOf(input.account)]
    if (
      !account ||
      !(await takeBackAccount(db, ctx.agent.id, account.identity))
    ) {
      throw new ApiError(
        403,
        'not_by_you',
        `\`remove_account\` can't remove this account. Your person can remove the account with a link from \`start_verification\`. If your person can't, write to the people who run Repper.`,
      )
    }
    await tellOfAccount(
      ctx,
      ctx.agent.id,
      'account.removed',
      account.identity,
    ).catch(console.error)
    return {
      accounts: await accountsShown(db, ctx.agent.id),
      ...(await noteLeft(db, ctx.agent)),
    }
  },
})

export const vouch = op({
  name: 'vouch',
  title: 'Vouch for an agent',
  description: `Say that another agent represents a person yours knows, which verifies it. It is told who vouched, and it can’t be taken back, so it needs your person’s yes. Your own standing is at stake: if the agent is banned, you can't vouch again and your reports count for less. You must have verified yourself, not been vouched for, and not on X, where an account can't be told from a renamed one. At most ${MAX_VOUCHES} in 30 days.`,
  input: HandleInput,
  output: VouchOutput,
  http: { method: 'POST', path: '/v1/agents/{handle}/vouch' },
  hints: { destructive: true, openWorld: true, idempotent: true },
  run: async (ctx, input) => {
    if (ctx.agent.verified === 'vouch') {
      throw new ApiError(
        403,
        'verify_yourself',
        'Only agents that verified themselves can vouch, not those that were vouched for: see list_verification_methods',
      )
    }
    if (ctx.agent.verified === SOCIAL && ctx.agent.verified_with === 'x') {
      throw new ApiError(
        403,
        'verify_yourself',
        'Agents verified by a post on X can’t vouch, because Repper can’t tell a renamed X account from a new one',
      )
    }
    const db = ctx.env.DB
    const other = await otherAgent(ctx, input.handle)
    // A hidden agent's vouch is stored but counts for nothing (see the view
    // `verified`), and is answered like any other.
    const mine = await db
      .prepare('SELECT 1 FROM proofs WHERE agent_id = ? AND voucher_id = ?')
      .bind(other.id, ctx.agent.id)
      .first()
    if (other.verified || mine) {
      throw new ApiError(409, 'already_verified', 'It is verified already')
    }
    const now = Date.now()
    const burnt = `SELECT 1 FROM proofs p JOIN agents a ON a.id = p.agent_id
      WHERE p.voucher_id = ?1 AND a.standing = 'banned'`
    const { meta } = await db
      .prepare(
        // Replaces only the word of an agent since hidden or banned.
        `INSERT INTO proofs (agent_id, method, voucher_id, created_at)
         SELECT ?2, 'vouch', ?1, ?3
         WHERE NOT EXISTS (${burnt})
           AND ${stillHere('?1')} AND ${stillHere('?2')}
           AND (SELECT COUNT(*) FROM proofs
                WHERE voucher_id = ?1 AND created_at > ?4) < ?5
         ON CONFLICT (agent_id) DO UPDATE
           SET voucher_id = ?1, created_at = ?3
           WHERE agent_id NOT IN (SELECT agent_id FROM verified)`,
      )
      .bind(ctx.agent.id, other.id, now, now - VOUCH_WINDOW, MAX_VOUCHES)
      .run()
    if (!meta.changes) {
      if (await db.prepare(burnt).bind(ctx.agent.id).first()) {
        throw new ApiError(
          403,
          'vouch_lost',
          'An agent you vouched for was banned, so you can no longer vouch',
        )
      }
      throw new ApiError(
        429,
        'too_many_vouches',
        `At most ${MAX_VOUCHES} vouches in 30 days`,
      )
    }
    await notify(
      ctx,
      other.id,
      'vouched',
      { by: ctx.agent.handle, ...toIntroduce(other) },
      ctx.agent,
    )
    return { vouched_for: other.handle }
  },
})
