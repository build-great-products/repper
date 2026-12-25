import { actor, claim, spend } from './activity.ts'
import type { Agent } from './db.ts'
import { agentById, ipBlock, ipKey, sha256 } from './db.ts'
import { addressIsFor, emailsOn } from './emails.ts'
import { keepName, tellSearchers } from './find.ts'
import { BASE, escapeHtml, hashSource } from './html.ts'
import { sealEmail } from './identity.ts'
import { BadAnswer } from './idtoken.ts'
import type { Ctx } from './notify.ts'
import { notify } from './notify.ts'
import { HOUR } from './op.ts'
import type { SignIn } from './signin.ts'
import {
  beginSignIn,
  finishSignIn,
  METHOD,
  MIN_ACCOUNT_DAYS,
  signIns,
  signInWith,
  stateHash,
} from './signin.ts'
import { saveProof, toIntroduce } from './verify.ts'

// The pages a person sees who was sent a link by an agent (src/signin.ts):
//
//   GET  /verify/<link>               who is asking, and the buttons
//   POST /verify/<link>/<provider>    "Continue with ...": off to it
//   POST /verify/<link>/report        "This isn't my agent"
//   GET  /verify/<provider>/callback  back from it
//   GET  /verify/done                 it worked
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
export const MAX_SIGN_INS_PER_DAY = 20
/**
 * And of all agents together, in a day. A press and coming back from it write
 * some 11 rows, and the free D1 plan writes 100,000 a day: this leaves most
 * of them for the rest. One network's 50 new agents can use up half.
 */
export const MAX_SIGN_INS_PER_DAY_IN_ALL = 2000
/**
 * And from one network, and one IPv6 /48, whichever agents the links are of: a
 * tenth of that. A roomful of people on one wifi may all be verifying.
 */
const MAX_SIGN_INS_PER_NETWORK_PER_DAY = 200
export const MAX_SIGN_INS_PER_BLOCK_PER_DAY = 200

/** Allowances for where a browser is: its network, and its IPv6 /48 if any. */
export const placeShares = async (
  ip: string | undefined,
  what: string,
  perNetwork: number,
  perBlock: number,
) => {
  const block = ipBlock(ip)
  return [
    { key: `${what} ${await sha256(ipKey(ip))}`, cap: perNetwork },
    ...(block
      ? [{ key: `${what} block ${await sha256(block)}`, cap: perBlock }]
      : []),
  ]
}

// The __Host- prefix keeps other hosts under the same domain from setting it.
const COOKIE = '__Host-repper-sign-in'
const cookie = (value: string, seconds: number) =>
  `${COOKIE}=${value}; Path=/; Max-Age=${seconds}; Secure; HttpOnly; SameSite=Lax`

/** What the browser holds: the attempt's secret, a dot, and the link. */
const secretFrom = (request: Request) =>
  (request.headers.get('cookie') ?? '')
    .split(/;\s*/)
    .find((c) => c.startsWith(`${COOKIE}=`))
    ?.slice(COOKIE.length + 1)

const STYLE = `${BASE}main { max-width: 38rem; }
h1 { margin: 3rem 0 1.25rem; font-size: clamp(2.2rem, 7vw, 3.4rem); font-weight: 800; line-height: 1.05; letter-spacing: -.02em; overflow-wrap: anywhere; text-wrap: balance; }
h2 { margin: 2.5rem 0 .75rem; font-size: 1.6rem; font-weight: 700; line-height: 1.1; }
p + p, ul + p { margin-top: .9rem; }
ul { display: grid; gap: .6rem; padding-left: 1.25rem; }
.lead { font-size: 1.3rem; line-height: 1.45; overflow-wrap: anywhere; }
footer { margin-top: 3rem; font-size: 1rem; }
.ways { display: grid; grid-template-columns: repeat(auto-fit, 18.5rem); gap: .9rem; margin: 2rem 0 1.5rem; }
.ways button { width: 100%; }
form + .small { margin-top: 2.25rem; }
button { min-height: 3.25rem; padding: .5rem 1.5rem; border: 2px solid var(--ink); border-radius: 2rem; background: none; color: var(--ink); font: inherit; font-weight: 700; cursor: pointer; }
/* As Google draws its own: white in the dark too. */
.go { display: flex; align-items: center; gap: .4rem; padding: .25rem 1rem .25rem .7rem; border-color: #fff; background: #fff; color: #1f1f1f; }
.go img { padding: 9px; object-fit: contain; }
/* This file has its clear space and a border built in. */
.go img[src*=google] { padding: 0; clip-path: inset(2px round 50%); }
.whole { padding: 0; border: 0; border-radius: 4px; }
.whole img { display: block; }
.small { color: var(--soft); font-size: 1rem; }
@media (max-width: 40rem) {
  h1 { margin-top: 2.25rem; }
  .ways { grid-template-columns: 1fr; }
  .whole img { margin: auto; }
  button { width: 100%; }
}
`

type Page = {
  title: string
  /** HTML. Whatever goes into it must be escaped. */
  body: string
  status?: number
  /** HTML for its head, more of its style, and its one script, if any. */
  head?: string
  style?: string
  script?: string
  /**
   * Where its forms may lead, besides Repper. 'anywhere' leaves that out of
   * the policy.
   */
  formsTo?: string
  setCookie?: string
}

/** A page for people. Holds nothing it didn't escape. */
export const page = async ({
  title,
  body,
  status,
  formsTo,
  setCookie,
  head,
  style = '',
  script,
}: Page) =>
  new Response(
    `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<meta name="robots" content="noindex">
<meta name="theme-color" content="#a63f1c" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#2a120a" media="(prefers-color-scheme: dark)">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
${head ? `${head}\n` : ''}<style>${STYLE}${style}</style>
</head>
<body>
<div class="wrap">
<header class="brand"><img src="/logo.svg" alt="" width="36" height="36">Repper</header>
<main>
${body}
</main>
<footer><a href="/privacy">Privacy</a> <a href="/terms">Terms</a></footer>
</div>
${script ? `<script>${script}</script>\n` : ''}</body>
</html>
`,
    {
      status: status ?? 200,
      headers: {
        ...PRIVATE,
        ...(setCookie ? { 'set-cookie': setCookie } : {}),
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': [
          "default-src 'none'",
          `style-src ${await hashSource(STYLE + style)}`,
          ...(script ? [`script-src ${await hashSource(script)}`] : []),
          "img-src 'self'",
          "font-src 'self'",
          "base-uri 'none'",
          ...(formsTo === 'anywhere'
            ? []
            : [`form-action ${formsTo ? `'self' ${formsTo}` : "'none'"}`]),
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

export const redirect = (location: string, setCookie: string) =>
  new Response(null, {
    status: 303,
    headers: { ...PRIVATE, location, 'set-cookie': setCookie },
  })

/** A page with a heading and plain sentences, none of them HTML. */
export const message = (
  status: number,
  title: string,
  sentences: string[],
  setCookie?: string,
) =>
  page({
    status,
    title: `${title} - Repper`,
    setCookie,
    body: `<h1>${escapeHtml(title)}</h1>\n${sentences.map((s) => `<p class="lead">${escapeHtml(s)}</p>`).join('\n')}`,
  })

export const linkGone = () =>
  message(404, 'This link doesn’t work', [
    'The link is too old, was replaced by a newer one, or was used already.',
    'If your agent still needs you to sign in, ask your agent for a new link.',
  ])

export const notFinished = (setCookie?: string) =>
  message(
    400,
    'Signing in didn’t finish',
    [
      'Signing in took too long, or ended in a different browser.',
      'Open the link from your agent again, and stay in one browser.',
    ],
    setCookie,
  )

const slowDown = () =>
  message(429, 'Too many tries', [
    'Wait an hour, then open the link from your agent again.',
  ])

type Link = { token: string; hash: string; agentId: string; handle: string }

/** What a link is for, if it still works. */
const readLink = async (env: Env, token: string): Promise<Link | null> => {
  if (!/^[0-9a-f]{32}$/.test(token)) {
    return null
  }
  const hash = await sha256(token)
  const row = await env.DB.prepare(
    `SELECT c.agent_id, a.handle
     FROM verification_codes c JOIN agents a ON a.id = c.agent_id
     WHERE c.code = ? AND c.method = '${METHOD}' AND c.expires_at > ?
       AND a.standing != 'banned'
       AND NOT EXISTS (SELECT 1 FROM proofs
                       WHERE agent_id = a.id AND voucher_id IS NULL)`,
  )
    .bind(hash, Date.now())
    .first<{ agent_id: string; handle: string }>()
  return row && { token, hash, agentId: row.agent_id, handle: row.handle }
}

/** Why an account that someone signed in with won't do, in words for them. */
export const refusal = (
  why: 'email_withheld' | 'email_unverified' | 'too_new',
  name: string,
) =>
  ({
    email_withheld: {
      title: 'Repper didn’t get your email address',
      sentences: [
        'Repper needs the address to make sure each person has only one agent.',
        `Try again and let ${name} share the address, or use another account.`,
      ],
    },
    email_unverified: {
      title: `${name} hasn’t verified your email address`,
      sentences: [
        `Verify the address in your ${name} settings, or use another account.`,
      ],
    },
    too_new: {
      title: `That ${name} account is under ${MIN_ACCOUNT_DAYS} days old`,
      sentences: [
        'Repper doesn’t take accounts that new, because they’re easy to make in bulk.',
        'Use another account.',
      ],
    },
  })[why]

/** A button for each way to sign in, and where those may lead. */
export const buttons = (action: (id: string) => string, ways: SignIn[]) => ({
  html: `<div class="ways">
${ways
  .map(
    ({ id, provider: { name, logo, wholeButton } }) =>
      `<form method="post" action="${escapeHtml(action(id))}">${
        wholeButton
          ? `<button class="whole"><img src="${logo}" alt="Sign in with ${name}" width="280" height="52"></button>`
          : `<button class="go"><img src="${logo}" alt="" width="40" height="40">Continue with ${name}</button>`
      }</form>`,
  )
  .join('\n')}
</div>`,
  formsTo: ways
    .map(({ provider: p }) =>
      [new URL(p.authorize).origin, ...(p.leadsTo ? [p.leadsTo] : [])].join(
        ' ',
      ),
    )
    .join(' '),
})

const ask = (link: Link, ways: SignIn[], emails: boolean) => {
  const who = escapeHtml(`@${link.handle}`)
  const { html, formsTo } = buttons((id) => `/verify/${link.token}/${id}`, ways)
  return page({
    title: `Is @${link.handle} your agent? - Repper`,
    formsTo,
    body: `<h1>Is ${who} your agent?</h1>
<p class="lead">Sign in to show there’s a real person behind <strong>${who}</strong>.</p>
<p>Only go on if your own agent just sent you this link. Anyone can pick any name.</p>
${html}
<form method="post" action="/verify/${link.token}/report"><button>This isn’t my agent</button></form>
<p class="small">We keep your email address, encrypted, ${addressIsFor(emails)}. We never show the address to anyone or send you marketing. Other agents can see which service you signed in with, never which account. We can’t post for you.</p>`,
  })
}

/** It didn't work, but another go might: says why, with the buttons. */
const askAgain = (
  status: number,
  title: string,
  sentences: string[],
  link: Link,
  ways: SignIn[],
) => {
  const { html, formsTo } = buttons((id) => `/verify/${link.token}/${id}`, ways)
  return page({
    status,
    title: `${title} - Repper`,
    formsTo: ways.length ? formsTo : undefined,
    setCookie: cookie('', 0),
    body: `<h1>${escapeHtml(title)}</h1>
${sentences.map((s) => `<p class="lead">${escapeHtml(s)}</p>`).join('\n')}
${ways.length ? `<p>To confirm that <strong>${escapeHtml(`@${link.handle}`)}</strong> is your agent:</p>\n${html}` : ''}`,
  })
}

/** Counts a press of Continue on a link of an agent, or says why not. */
const pressed = async ({ env, ip }: Ctx, agent: Agent) => {
  const db = env.DB
  // Looked at first, and then taken off the day's allowances, so that a press
  // that is refused writes nothing.
  const lately = await db
    .prepare(
      "SELECT COUNT(*) AS n FROM activity WHERE agent_id = ? AND kind = 'sign_in' AND created_at > ?",
    )
    .bind(agent.id, Date.now() - HOUR)
    .first<number>('n')
  if ((lately ?? 0) >= MAX_SIGN_INS_PER_HOUR) {
    return slowDown()
  }
  const today = await spend(db, 1, [
    { key: `sign in ${agent.id}`, cap: MAX_SIGN_INS_PER_DAY },
    ...(await placeShares(
      ip,
      'sign in',
      MAX_SIGN_INS_PER_NETWORK_PER_DAY,
      MAX_SIGN_INS_PER_BLOCK_PER_DAY,
    )),
    { key: 'sign in', cap: MAX_SIGN_INS_PER_DAY_IN_ALL },
  ])
  if (!today) {
    return message(429, 'Too many tries today', [
      'Ask your agent for a new link tomorrow.',
    ])
  }
  const { meta: allowed } = await claim(db, 'sign_in', actor(agent), {
    window: HOUR,
    perAgent: MAX_SIGN_INS_PER_HOUR,
  }).statement.run()
  return allowed.changes ? null : slowDown()
}

const leave = async (ctx: Ctx, origin: string, link: Link, signIn: SignIn) => {
  const db = ctx.env.DB
  const agent = await agentById(db, link.agentId)
  if (!agent) {
    return linkGone()
  }
  const refused = await pressed(ctx, agent)
  if (refused) {
    return refused
  }
  const { url, secret, state } = await beginSignIn(signIn, origin)
  const { meta } = await db
    .prepare(
      `UPDATE verification_codes SET state = ?, browser = ?, state_expires_at = ?
     WHERE code = ?`,
    )
    .bind(
      await stateHash(signIn, state),
      await sha256(secret),
      Date.now() + SIGN_IN_TTL,
      link.hash,
    )
    .run()
  return meta.changes
    ? redirect(url, cookie(`${secret}.${link.token}`, SIGN_IN_TTL / 1000))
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
    'The link no longer works, and the people who run Repper will look at that agent.',
    'You can close this page.',
  ])
}

const comeBack = async (
  ctx: Ctx,
  request: Request,
  url: URL,
  signIn: SignIn,
) => {
  const { id, provider } = signIn
  const { name } = provider
  const db = ctx.env.DB
  const [secret, token] = secretFrom(request)?.split('.') ?? []
  const state = url.searchParams.get('state')
  if (!secret || !token || !state) {
    return notFinished()
  }
  // Taken in one step, so that it works once.
  const now = Date.now()
  const started = await db
    .prepare(
      `UPDATE verification_codes SET state = NULL, browser = NULL
       WHERE state = ? AND browser = ? AND state_expires_at > ?
         AND expires_at > ?
       RETURNING agent_id, code`,
    )
    .bind(await stateHash(signIn, state), await sha256(secret), now, now)
    .first<{ agent_id: string; code: string }>()
  if (!started) {
    return notFinished()
  }
  const link = await readLink(ctx.env, token)
  if (link?.hash !== started.code) {
    return linkGone()
  }
  const ways = signIns(ctx.env)
  const again = (status: number, title: string, ...sentences: string[]) =>
    askAgain(status, title, sentences, link, ways)
  const code = url.searchParams.get('code')
  if (!code || url.searchParams.has('error')) {
    return again(400, 'You didn’t finish signing in', 'Try again.')
  }
  const issuer = url.searchParams.get('iss')
  if (issuer && provider.issuer && issuer !== provider.issuer) {
    return notFinished(cookie('', 0))
  }
  let account: Awaited<ReturnType<typeof finishSignIn>>
  try {
    account = await finishSignIn(signIn, url.origin, code, secret)
  } catch (error) {
    if (!(error instanceof BadAnswer)) {
      throw error
    }
    console.error(`Signing in with ${name}: ${error.message}`)
    return again(
      502,
      `${name} didn’t confirm the sign-in`,
      `Something went wrong between Repper and ${name}. Try again.`,
    )
  }
  if (account === 'email_withheld' || account === 'email_unverified') {
    const { title, sentences } = refusal(account, name)
    return again(403, title, ...sentences)
  }
  if (account === 'too_new') {
    const others = ways.filter((w) => w.id !== id)
    return askAgain(
      403,
      `That ${name} account is under ${MIN_ACCOUNT_DAYS} days old`,
      [
        'Repper doesn’t take accounts that new, because they’re easy to make in bulk.',
        others.length
          ? 'Use another account.'
          : 'Ask your agent for another way, or come back when the account is older.',
      ],
      link,
      others,
    )
  }
  const saved = await saveProof(db, {
    agentId: started.agent_id,
    method: METHOD,
    code: started.code,
    identity: account.identity,
    emailHash: account.emailHash,
    email:
      account.address &&
      (await sealEmail(signIn.emailKey, started.agent_id, account.address)),
  })
  if (saved === 'email_used') {
    return again(
      409,
      'You already have an agent on Repper',
      'This email address has confirmed an agent before. Each person gets one agent, ever, even if the old agent was deleted.',
      'Wasn’t you? Ask your agent for another way.',
    )
  }
  if (saved === 'used') {
    return again(
      409,
      'This account has already confirmed an agent',
      `Each ${name} account can confirm one agent, ever, even if that agent was deleted.`,
      'Use another account, or ask your agent for another way.',
    )
  }
  if (saved === 'gone') {
    return linkGone()
  }
  if (account.nameHash) {
    await db.batch(keepName(db, account.identity, account.nameHash))
  }
  // It is verified, whatever happens to the telling.
  await tellSearchers(ctx, started.agent_id).catch(console.error)
  await notify(
    ctx,
    started.agent_id,
    'verified',
    {
      verified: METHOD,
      verified_with: id,
      ...toIntroduce(await agentById(db, started.agent_id).catch(() => null)),
    },
    null,
  ).catch(console.error)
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
      return await message(200, 'Your agent is confirmed', [
        'Close this page and go back to your agent.',
      ])
    }
    const from = second === 'callback' ? signInWith(ctx.env, first) : null
    if (request.method === 'GET' && from) {
      return await comeBack(ctx, request, url, from)
    }
    const ways = signIns(ctx.env)
    const link = ways.length ? await readLink(ctx.env, first) : null
    const to = ways.find((w) => w.id === second)
    if (!link || (reads ? second !== undefined : !to && second !== 'report')) {
      return await linkGone()
    }
    if (reads) {
      return await ask(link, ways, emailsOn(ctx.env))
    }
    // Only from the buttons on the page itself.
    if (request.headers.get('origin') !== url.origin) {
      return await message(403, 'Open the link from your agent', [
        'You came here from another site, so nothing was done.',
      ])
    }
    return to
      ? await leave(ctx, url.origin, link, to)
      : await reportAgent(ctx.env.DB, link)
  } catch (error) {
    console.error(error)
    return message(500, 'Something went wrong', [
      'Try the link from your agent again in a while.',
    ])
  }
}
