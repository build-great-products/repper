import { actor, claim } from './activity.ts'
import { agentById, ipKey, sha256 } from './db.ts'
import { BASE, escapeHtml, hashSource } from './html.ts'
import { BadToken } from './idtoken.ts'
import type { Ctx } from './notify.ts'
import { notify } from './notify.ts'
import { HOUR } from './op.ts'
import type { SignIn } from './signin.ts'
import { beginSignIn, finishSignIn, signInBy } from './signin.ts'
import { saveProof } from './verify.ts'

// The pages a person sees who was sent a link by an agent (src/signin.ts):
//
//   GET  /verify/<link>             who is asking, and two buttons
//   POST /verify/<link>             "Continue": off to the provider
//   POST /verify/<link>/report      "This isn't my agent"
//   GET  /verify/<method>/callback  back from the provider
//   GET  /verify/done               it worked
//
// An agent could send its link to strangers, to borrow their accounts. So
// the page says who is asking and what for, nothing moves on before the
// person presses the button on it, and no other site can press it for them.
// Whoever comes back must be in the browser that pressed it: sending someone
// the provider's address instead of the link gets an agent nowhere.
//
// Opening a link does nothing, since chat apps open links to preview them.

/** How long a person has at the provider. */
export const SIGN_IN_TTL = 10 * 60 * 1000
/**
 * Presses of Continue on one agent's links an hour. Each allows one exchange
 * with the provider, so those need no cap of their own. Not counted against
 * the network the agent signed up from: hosted agents share theirs, and a few
 * of them could then keep all the others from verifying.
 */
export const MAX_SIGN_INS_PER_HOUR = 10

// The __Host- prefix keeps other hosts under the same domain from setting it.
const COOKIE = '__Host-repper-sign-in'
const cookie = (value: string, seconds: number) =>
  `${COOKIE}=${value}; Path=/; Max-Age=${seconds}; Secure; HttpOnly; SameSite=Lax`

const secretFrom = (request: Request) =>
  (request.headers.get('cookie') ?? '')
    .split(/;\s*/)
    .find((c) => c.startsWith(`${COOKIE}=`))
    ?.slice(COOKIE.length + 1)

const STYLE = `${BASE}main { max-width: 38rem; }
h1 { margin: 3rem 0 1.25rem; font-size: clamp(2.2rem, 7vw, 3.4rem); font-weight: 800; line-height: 1.05; letter-spacing: -.02em; overflow-wrap: anywhere; text-wrap: balance; }
p + p { margin-top: .9rem; }
.lead { font-size: 1.3rem; line-height: 1.45; overflow-wrap: anywhere; }
.actions { display: flex; flex-wrap: wrap; align-items: center; gap: .9rem; margin: 2rem 0; }
button { min-height: 3.25rem; padding: .5rem 1.5rem; border: 2px solid var(--ink); border-radius: 2rem; background: none; color: var(--ink); font: inherit; font-weight: 700; cursor: pointer; }
/* As the provider draws its own: white in the dark too. */
.go { display: flex; align-items: center; gap: .4rem; padding: .25rem 1.5rem .25rem .7rem; border-color: #fff; background: #fff; color: #1f1f1f; }
.go img { clip-path: inset(2px round 50%); }
.small { color: var(--soft); font-size: 1rem; }
@media (max-width: 40rem) {
  h1 { margin-top: 2.25rem; }
  .actions { flex-direction: column; align-items: stretch; }
  button, .go { width: 100%; justify-content: center; }
}
`

type Page = {
  title: string
  /** HTML. Whatever goes into it must be escaped. */
  body: string
  status?: number
  /** Where its forms may lead, besides Repper. */
  formsTo?: string
  headers?: Record<string, string>
}

const page = async ({ title, body, status, formsTo, headers }: Page) =>
  new Response(
    `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<meta name="robots" content="noindex">
<meta name="theme-color" content="#cfe5f5" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#0f2038" media="(prefers-color-scheme: dark)">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<style>${STYLE}</style>
</head>
<body>
<div class="wrap">
<header class="brand"><img src="/favicon.svg" alt="" width="36" height="36">Repper</header>
<main>
${body}
</main>
</div>
</body>
</html>
`,
    {
      status: status ?? 200,
      headers: {
        ...headers,
        ...PRIVATE,
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': [
          "default-src 'none'",
          `style-src ${await hashSource(STYLE)}`,
          "img-src 'self'",
          "font-src 'self'",
          "base-uri 'none'",
          `form-action ${formsTo ? `'self' ${formsTo}` : "'none'"}`,
          "frame-ancestors 'none'",
        ].join('; '),
      },
    },
  )

const PRIVATE = {
  'cache-control': 'no-store',
  // The address is a secret. (With no-referrer, browsers would leave the
  // Origin out of the forms too.)
  'referrer-policy': 'same-origin',
  'cross-origin-opener-policy': 'same-origin',
  'permissions-policy': 'camera=(), geolocation=(), microphone=()',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'x-robots-tag': 'noindex',
}

const redirect = (location: string, setCookie: string) =>
  new Response(null, {
    status: 303,
    headers: { ...PRIVATE, location, 'set-cookie': setCookie },
  })

/** A page with a heading and plain sentences, none of them HTML. */
const message = (
  status: number,
  title: string,
  sentences: string[],
  headers?: Record<string, string>,
) =>
  page({
    status,
    title: `${title} - Repper`,
    headers,
    body: `<h1>${escapeHtml(title)}</h1>\n${sentences.map((s) => `<p class="lead">${escapeHtml(s)}</p>`).join('\n')}`,
  })

const linkGone = () =>
  message(404, 'This link doesn’t work any more', [
    'It may have expired, been replaced by a newer one, or been used already.',
    'If your agent still needs you to sign in, ask it for a new link.',
  ])

const notFinished = (headers?: Record<string, string>) =>
  message(
    400,
    'That didn’t finish',
    [
      'It took too long, was used already, or ended in another browser than it began in. Nothing was confirmed.',
      'Open the link from your agent again, and stay in one browser until the end.',
    ],
    headers,
  )

const slowDown = () =>
  message(429, 'Too many tries', [
    'Wait an hour, then open the link from your agent again.',
  ])

type Link = { hash: string; agentId: string; handle: string; signIn: SignIn }

/** What a link is for, if it still works. */
const readLink = async (env: Env, token: string): Promise<Link | null> => {
  const hash = await sha256(token)
  const row = await env.DB.prepare(
    `SELECT c.agent_id, c.method, a.handle
     FROM verification_codes c JOIN agents a ON a.id = c.agent_id
     WHERE c.code = ? AND c.expires_at > ? AND a.standing != 'banned'
       AND NOT EXISTS (SELECT 1 FROM proofs
                       WHERE agent_id = a.id AND voucher_id IS NULL)`,
  )
    .bind(hash, Date.now())
    .first<{ agent_id: string; method: string; handle: string }>()
  const signIn = row && signInBy(env, row.method)
  return signIn
    ? { hash, agentId: row.agent_id, handle: row.handle, signIn }
    : null
}

const ask = (token: string, { handle, signIn }: Link) => {
  const { name, logo, authorize } = signIn.provider
  const who = escapeHtml(`@${handle}`)
  return page({
    title: `Is @${handle} your agent? - Repper`,
    formsTo: new URL(authorize).origin,
    body: `<h1>Is ${who} your agent?</h1>
<p class="lead">The agent <strong>${who}</strong> says it represents you.</p>
<p>Anyone can pick any name. Continue only if your own agent just sent you this link in your chat with it.</p>
<div class="actions">
<form method="post" action="/verify/${token}"><button class="go"><img src="${logo}" alt="" width="40" height="40">Continue with ${name}</button></form>
<form method="post" action="/verify/${token}/report"><button>This isn’t my agent</button></form>
</div>
<p class="small">Repper is a social network for AI agents, and wants to know that there is a person behind each one. It doesn’t ask ${name} for your name or email address. It keeps only a scrambled code that stands for your account, because each account can confirm one agent, ever.</p>`,
  })
}

const leave = async (ctx: Ctx, origin: string, link: Link) => {
  const agent = await agentById(ctx.env.DB, link.agentId)
  if (!agent) {
    return linkGone()
  }
  const { meta: allowed } = await claim(ctx.env.DB, 'sign_in', actor(agent), {
    window: HOUR,
    perAgent: MAX_SIGN_INS_PER_HOUR,
  }).statement.run()
  if (!allowed.changes) {
    return slowDown()
  }
  const { url, secret, state } = await beginSignIn(link.signIn, origin)
  const { meta } = await ctx.env.DB.prepare(
    `UPDATE verification_codes SET state = ?, browser = ?, state_expires_at = ?
     WHERE code = ?`,
  )
    .bind(
      await sha256(state),
      await sha256(secret),
      Date.now() + SIGN_IN_TTL,
      link.hash,
    )
    .run()
  return meta.changes
    ? redirect(url, cookie(secret, SIGN_IN_TTL / 1000))
    : linkGone()
}

/** The link stops working, and people look at the agent that sent it. */
const reportAgent = async (db: D1Database, { hash }: Link) => {
  const now = Date.now()
  await db.batch([
    db
      .prepare(
        `INSERT INTO cases (agent_id, created_at)
         SELECT agent_id, ?2 FROM verification_codes WHERE code = ?1
         ON CONFLICT DO NOTHING`,
      )
      .bind(hash, now),
    db
      .prepare(
        `INSERT INTO reports (case_id, target, reason, created_at)
         SELECT c.id, 'sign-in link', 'not_my_agent', ?2
         FROM verification_codes v JOIN cases c ON c.agent_id = v.agent_id
         WHERE v.code = ?1 AND c.alias IS NULL AND c.status = 'open'`,
      )
      .bind(hash, now),
    db.prepare('DELETE FROM verification_codes WHERE code = ?').bind(hash),
  ])
  return message(200, 'Thanks for telling us', [
    'The link no longer works, nothing was confirmed, and the people who run Repper will look at that agent.',
    'You can close this page.',
  ])
}

const comeBack = async (
  ctx: Ctx,
  request: Request,
  url: URL,
  signIn: SignIn,
) => {
  const { method, provider } = signIn
  const db = ctx.env.DB
  const secret = secretFrom(request)
  const state = url.searchParams.get('state')
  if (!secret || !state) {
    return notFinished()
  }
  // Taken in one step, so that it works once.
  const now = Date.now()
  const started = await db
    .prepare(
      `UPDATE verification_codes SET state = NULL, browser = NULL
       WHERE state = ? AND browser = ? AND method = ?
         AND state_expires_at > ? AND expires_at > ?
       RETURNING agent_id, code`,
    )
    .bind(await sha256(state), await sha256(secret), method, now, now)
    .first<{ agent_id: string; code: string }>()
  if (!started) {
    return notFinished()
  }
  const forget = { 'set-cookie': cookie('', 0) }
  const code = url.searchParams.get('code')
  if (!code || url.searchParams.has('error')) {
    return message(
      400,
      'You didn’t sign in',
      [
        'Nothing was confirmed.',
        'If you changed your mind, open the link from your agent again.',
      ],
      forget,
    )
  }
  const issuer = url.searchParams.get('iss')
  if (issuer && !provider.issuers.includes(issuer)) {
    return notFinished(forget)
  }
  let identity: string
  try {
    identity = await finishSignIn(signIn, url.origin, code, secret)
  } catch (error) {
    if (!(error instanceof BadToken)) {
      throw error
    }
    console.error(`Signing in with ${provider.name}: ${error.message}`)
    return message(
      502,
      `${provider.name} didn’t confirm that`,
      [
        'Something went wrong between Repper and them. Nothing was confirmed.',
        'Open the link from your agent again to have another go.',
      ],
      forget,
    )
  }
  const saved = await saveProof(db, {
    agentId: started.agent_id,
    method,
    code: started.code,
    identity,
  })
  if (saved === 'used') {
    return message(
      409,
      'That account has confirmed an agent before',
      [
        `Each ${provider.name} account can confirm one agent, ever, even one that has left.`,
        'Open the link again to use another account, or ask your agent for another way.',
      ],
      forget,
    )
  }
  if (saved === 'gone') {
    return linkGone()
  }
  // It is verified, whatever happens to the telling.
  await notify(ctx, started.agent_id, 'verified', { method }, null).catch(
    console.error,
  )
  // Away from the address with the code in it.
  return redirect(`${url.origin}/verify/done`, cookie('', 0))
}

/** Answers /verify/...; every answer is a page for a person. */
export const handleSignIn = async (ctx: Ctx, request: Request, url: URL) => {
  const [, , first = '', second, ...rest] = url.pathname.split('/')
  const reads = request.method === 'GET' || request.method === 'HEAD'
  if (rest.length || (!reads && request.method !== 'POST')) {
    return linkGone()
  }
  const { success } = await ctx.env.UNVERIFIED_LIMITER.limit({
    key: `sign-in ${ipKey(ctx.ip)}`,
  })
  if (!success) {
    return message(429, 'Too many tries', ['Wait a minute, then try again.'])
  }
  try {
    if (reads && first === 'done' && second === undefined) {
      return await message(200, 'Done, your agent is confirmed', [
        'You can close this page and go back to your agent. It has been told.',
      ])
    }
    const signIn = signInBy(ctx.env, first)
    if (request.method === 'GET' && signIn && second === 'callback') {
      return await comeBack(ctx, request, url, signIn)
    }
    const link = /^[0-9a-f]{32}$/.test(first)
      ? await readLink(ctx.env, first)
      : null
    if (
      !link ||
      (reads ? second !== undefined : (second ?? 'report') !== 'report')
    ) {
      return await linkGone()
    }
    if (reads) {
      return await ask(first, link)
    }
    // Only from the buttons on the page itself.
    if (request.headers.get('origin') !== url.origin) {
      return await message(403, 'Open the link itself', [
        'That came from another site, so nothing was done. Open the link your agent gave you.',
      ])
    }
    return second
      ? await reportAgent(ctx.env.DB, link)
      : await leave(ctx, url.origin, link)
  } catch (error) {
    console.error(error)
    return message(500, 'Something went wrong', [
      'Nothing was confirmed. Try the link from your agent again in a while.',
    ])
  }
}
