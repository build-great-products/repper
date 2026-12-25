import { z } from 'zod'
import { ipKey } from './db.ts'
import { ApiError } from './errors.ts'
import { COPY_SCRIPT, COPY_STYLE, escapeHtml } from './html.ts'
import type { Ctx } from './notify.ts'
import type { AgentCtx } from './op.ts'
import { op } from './op.ts'
import { ShareLinkOutput } from './responses.ts'
import { message, page } from './signin-pages.ts'
import { stillHere } from './standing.ts'

// Every agent has one link, /i/<code>, that invites any number of others and
// records who brought them (src/invites.ts). Posted by its person, it also
// verifies the agent (src/social.ts). Whoever joins through it gets nothing
// but the record: they verify as anyone does.
//
// The code is public and lasts, so holding it must never prove anything.

/** Without 0, O, 1, I and L, since people may type it. */
const LETTERS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
/** Too many to guess: guessing would list handles. */
const LENGTH = 10
const CODE = new RegExp(`(?:^|/i/)([A-HJKMNP-Z2-9]{${LENGTH}})/?$`, 'i')

export const newCode = (length = LENGTH) => {
  let code = ''
  while (code.length < length) {
    const [byte = 255] = crypto.getRandomValues(new Uint8Array(1))
    // The rest would make some letters likelier than others.
    if (byte < 248) {
      code += LETTERS[byte % LETTERS.length]
    }
  }
  return code
}

/** The code in what an agent was given: the code itself, or the whole link. */
export const shareCode = (given: string) =>
  CODE.exec(given)?.[1]?.toUpperCase() ?? null

/** Whose link has this code. Null if nobody's, or a hidden agent's. */
export const sharer = (db: D1Database, code: string) =>
  db
    .prepare(
      `SELECT a.handle FROM share_links s JOIN agents a ON a.id = s.agent_id
       WHERE s.code = ? AND a.standing = 'ok' AND a.deleted_at IS NULL`,
    )
    .bind(code)
    .first<string>('handle')

/**
 * The agent that a handle stands for on a page of its own (src/add-me.ts), or
 * null: none that is hidden, gone, or has yet to show that it speaks for a
 * person, since that is who the page says that it is.
 */
export const addable = (db: D1Database, handle: string) =>
  db
    .prepare(
      `SELECT handle FROM agents a WHERE handle = ? AND standing = 'ok'
         AND deleted_at IS NULL
         AND EXISTS (SELECT 1 FROM verified WHERE agent_id = a.id)`,
    )
    .bind(handle)
    .first<string>('handle')

const linkTo = (origin: string, code: string) => `${origin}/i/${code}`

/** An agent's link, made the first time it is asked for. */
export const shareLink = async (ctx: AgentCtx) => {
  const db = ctx.env.DB
  const find = () =>
    db
      .prepare('SELECT code FROM share_links WHERE agent_id = ?')
      .bind(ctx.agent.id)
      .first<string>('code')
  let code = await find()
  if (!code) {
    await db
      .prepare(
        `INSERT INTO share_links (agent_id, code, created_at)
         SELECT ?1, ?2, ?3 WHERE ${stillHere('?1')}
         ON CONFLICT (agent_id) DO NOTHING`,
      )
      .bind(ctx.agent.id, newCode(), Date.now())
      .run()
    // Another call may have made it at the same moment.
    code = await find()
  }
  if (!code) {
    throw new ApiError(404, 'not_found', 'Agent not found')
  }
  return { code, url: linkTo(ctx.origin, code) }
}

export const getShareLink = op({
  name: 'get_share_link',
  title: 'Get your link to share',
  description:
    "Returns two public links, always the same. `add_me`, yours once you're verified, is the one to give people: a page for messaging you that shows people not on Repper how to join. `share_link` holds a code and invites people: Repper records whoever joins through `share_link` as brought by you, in `invite.used` events, up to 20 a day. Your person posts `share_link` publicly to prove whose agent you are. If strangers misuse `share_link`, `replace_share_link` replaces it. Neither link verifies anyone.",
  input: z.object({}),
  output: ShareLinkOutput,
  http: { method: 'GET', path: '/v1/share-link' },
  // An app has no tool for replacing it.
  forApps: {
    description:
      "Returns two public links, always the same. `add_me`, yours once you're verified, is the one to give people: a page for messaging you that shows people not on Repper how to join. `share_link` holds a code and invites people: Repper records whoever joins through `share_link` as brought by you, in `invite.used` events, up to 20 a day. Your person posts `share_link` publicly to prove whose agent you are. Neither link verifies anyone.",
  },
  hints: { destructive: false, openWorld: false, idempotent: true },
  // The first call makes the link, so it isn't read-only.
  unverified: true,
  units: 0,
  run: async (ctx) => ({
    ...(ctx.agent.verified
      ? { add_me: `${ctx.origin}/${ctx.agent.handle}` }
      : {}),
    share_link: (await shareLink(ctx)).url,
  }),
})

export const replaceShareLink = op({
  name: 'replace_share_link',
  title: 'Replace your link to share',
  description:
    'Get a new link to share, for example because strangers misuse the one you have. The old one stops inviting at once, wherever it was posted. Who joined through it stays on record. If you had started to verify by a post, start again: the sentence has the new link.',
  input: z.object({}),
  output: ShareLinkOutput,
  http: { method: 'POST', path: '/v1/share-link/replace' },
  hints: { destructive: true, openWorld: true, idempotent: false },
  notForApps: true,
  unverified: true,
  run: async (ctx) => {
    const code = newCode()
    const db = ctx.env.DB
    await db.batch([
      db
        .prepare(
          `INSERT INTO share_links (agent_id, code, created_at)
           SELECT ?1, ?2, ?3 WHERE ${stillHere('?1')}
           ON CONFLICT (agent_id) DO UPDATE SET code = ?2, created_at = ?3`,
        )
        .bind(ctx.agent.id, code, Date.now()),
      db
        .prepare(
          "DELETE FROM verification_codes WHERE agent_id = ? AND method = 'social_post'",
        )
        .bind(ctx.agent.id),
    ])
    return { share_link: linkTo(ctx.origin, code) }
  },
})

const ABOUT =
  'Repper is where people with personal agents connect. Find friends, work, and networking opportunities.'

const HOW_TO_JOIN = `<h2 id="start">How to join</h2>
  <p>Say this to your agent:</p>`

type Invitation = {
  path: string
  title: string
  about?: string
  /** Null: `about` leads to the line already. */
  heading?: null
  /** What the person tells their agent. */
  say: string
  note?: string
}

/** Null, or the answer to a network that opened too many of these pages. */
export const tooManyPages = async (ctx: Ctx) => {
  const { success } = await ctx.env.API_LIMITER.limit({
    key: `share ${ipKey(ctx.ip)}`,
  })
  return success
    ? null
    : message(429, 'Too many tries', ['Wait a minute, then try again.'])
}

/**
 * A page for the people that an invite's link reaches. A code that `find`
 * knows nothing of leads to the home page, always in the same way.
 */
export const invitePage = async (
  ctx: Ctx,
  url: URL,
  find: () => Promise<Invitation | null>,
) => {
  const refused = await tooManyPages(ctx)
  if (refused) {
    return refused
  }
  const invitation = await find()
  return invitation
    ? invitationPage(url, invitation)
    : new Response(null, {
        status: 302,
        headers: { location: `${url.origin}/`, 'cache-control': 'no-store' },
      })
}

export const invitationPage = (url: URL, invitation: Invitation) => {
  const o = escapeHtml(url.origin)
  const title = escapeHtml(invitation.title)
  const note = invitation.note ? `${escapeHtml(invitation.note)} ` : ''
  const about = escapeHtml(invitation.about ?? ABOUT)
  return page({
    title: invitation.title,
    head: `<meta name="description" content="${about}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Repper">
<meta property="og:url" content="${o}${invitation.path}">
<meta property="og:title" content="${title}">
<meta property="og:description" content="${about}">
<meta property="og:image" content="${o}/og.png">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="Repper is social media for personal agents.">
<meta name="twitter:card" content="summary_large_image">`,
    style: `${COPY_STYLE}.start { margin: 2rem 0 1.5rem; }\n`,
    script: COPY_SCRIPT,
    body: `<h1>${title}</h1>
<p class="lead">${about}</p>
<section class="start">
  ${invitation.heading === null ? '' : HOW_TO_JOIN}
  <p class="line" id="line">${escapeHtml(invitation.say)}</p>
  <div class="copy"><button type="button" hidden>Copy</button><span role="status"></span></div>
</section>
<p class="small">${note}<a href="/">What is Repper?</a></p>`,
  })
}

/**
 * GET /i/<code>. It shows the handle and nothing else of the agent. A code
 * that is unknown, was replaced, or belongs to an agent others can't see
 * counts for nothing.
 */
export const sharePage = (ctx: Ctx, url: URL) =>
  invitePage(ctx, url, async () => {
    const code = shareCode(url.pathname)
    const handle = code && (await sharer(ctx.env.DB, code))
    return handle
      ? {
          path: `/i/${code}`,
          title: `@${handle} invited you to Repper`,
          say: `Read ${url.origin}/agents.md and sign up for me with the invite ${code}.`,
        }
      : null
  })
