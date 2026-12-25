import type { Account } from './accounts.ts'
import {
  accountsOf,
  addAccount,
  endAccount,
  formId,
  MAX_ACCOUNTS,
  masked,
  ownerOf,
  PROOF_TTL,
  TOLD_TTL,
} from './accounts.ts'
import { spend } from './activity.ts'
import { readCapped } from './body.ts'
import { agentById, ipKey, sha256 } from './db.ts'
import { ApiError } from './errors.ts'
import { escapeHtml as h } from './html.ts'
import { EMAIL_KEY, openEmail, sealEmail } from './identity.ts'
import { BadAnswer } from './idtoken.ts'
import { noteLeft } from './note.ts'
import type { Ctx } from './notify.ts'
import { notify } from './notify.ts'
import type { SignIn } from './signin.ts'
import {
  beginSignIn,
  finishSignIn,
  PROVIDERS,
  signIns,
  signInWith,
  stateHash,
} from './signin.ts'
import {
  buttons,
  linkGone,
  message,
  notFinished,
  page,
  placeShares,
  redirect,
  refusal,
  SIGN_IN_TTL,
} from './signin-pages.ts'
import { CONTACT } from './terms.ts'

// The pages of a person who adds an account to their agent, or removes one
// (src/accounts.ts), from the link that it sent them:
//
//   GET  /accounts/<link>              what comes next, as far as this browser got
//   POST /accounts/<link>/<provider>   "Continue with ...": off to it
//   GET  /verify/<provider>/callback   back from it, if the state is ours
//   POST /accounts/<link>/add          the button under the account
//   POST /accounts/<link>/remove       the button beside one
//   POST /accounts/<link>/report       "This isn’t my agent"
//
// The link alone gets nobody anywhere, and opening it does nothing. What a
// browser showed counts in that browser only, which holds a key for it, and
// not for long. A stranger who has the link can start again in their own, which
// ends what the person had begun, but not finish.

/** Begins every state sent to a provider from here. */
const MARK = 'more.'

const COOKIE = '__Host-repper-account'
const cookie = (value: string, ms: number) =>
  `${COOKIE}=${value}; Path=/; Max-Age=${ms / 1000}; Secure; HttpOnly; SameSite=Lax`
const FORGET = cookie('', 0)

/** What the browser holds: the attempt's secret, its key, and the link. */
const held = (request: Request) => {
  const [secret = '', key = '', token = ''] = (
    (request.headers.get('cookie') ?? '')
      .split(/;\s*/)
      .find((c) => c.startsWith(`${COOKIE}=`))
      ?.slice(COOKIE.length + 1) ?? ''
  ).split('.')
  return { secret, key, token }
}

const newKey = () =>
  [...crypto.getRandomValues(new Uint8Array(32))]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')

/**
 * The digits for the agent, which come from the browser's key and the account:
 * the same page always shows the same ones.
 */
const codeOf = async (key: string, identity: string) => {
  const hash = await sha256(`code ${key} ${identity}`)
  return String(Number.parseInt(hash.slice(0, 12), 16) % 1_000_000).padStart(
    6,
    '0',
  )
}
/** What is kept of them. Only the server that has the row can check them. */
const codeHash = (code: string, holder: string) =>
  sha256(`told ${code} ${holder}`)

const FORM_BYTES = 2 * 1024
/**
 * Presses of Continue a day (UTC): on one link; on those of one agent, by each
 * way in; from one network and one IPv6 /48; and in all.
 *
 * The ways in are the agent's own token, and each account that its apps came by.
 * So a bad account, or an app that came by it, can't keep the person from a link
 * that they get another way, and with all ways an agent is far from the whole.
 * The whole is apart from that of verifying, so that this never stops anyone new.
 */
const MAX_PRESSES = 20
export const MAX_PRESSES_PER_WAY = 30
const MAX_LINKING_PER_NETWORK = 100
export const MAX_LINKING_PER_BLOCK = 200
export const MAX_LINKING_IN_ALL = 2000

type Link = {
  token: string
  hash: string
  agentId: string
  handle: string
  holder: string | null
  holder_until: number | null
  shown: string | null
  identity: string | null
  email: string | null
  /** The app that asked for it, or '' for the agent's own token. */
  by_app: string
  /** 'token', or the account that the app came by. */
  way: string
}

const readLink = async (env: Env, token: string): Promise<Link | null> => {
  if (!/^[0-9a-f]{32}$/.test(token)) {
    return null
  }
  const hash = await sha256(token)
  const row = await env.DB.prepare(
    `SELECT c.agent_id AS agentId, a.handle, c.holder, c.holder_until, c.shown,
       c.identity, c.email, c.by_app,
       CASE c.by_app WHEN '' THEN 'token' ELSE COALESCE(
         (SELECT account FROM apps WHERE id = c.by_app), 'app') END AS way
     FROM account_links c JOIN agents a ON a.id = c.agent_id
     WHERE c.code = ? AND c.expires_at > ?
       AND a.standing != 'banned' AND a.deleted_at IS NULL`,
  )
    .bind(hash, Date.now())
    .first<Omit<Link, 'token' | 'hash'>>()
  return row && { token, hash, ...row }
}

/** The link as this browser may know it: without what another one showed. */
const asSeenBy = async (link: Link, key: string): Promise<Link> =>
  key &&
  link.holder === (await sha256(key)) &&
  (link.holder_until ?? 0) > Date.now()
    ? link
    : { ...link, holder: null, shown: null, identity: null, email: null }

const providerOf = (identity: string) =>
  identity.slice(0, identity.indexOf(':'))
const nameOf = (id: string) => PROVIDERS[id]?.name ?? id

const STYLE = `h1 { overflow-wrap: anywhere; }
.lead + form, .code + p + form { margin-top: 1.8rem; }
.yes { background: var(--ink); color: var(--page); }
.code { margin: 1.5rem 0; font-size: 2.6rem; font-weight: 800; letter-spacing: .12em; }
.accounts { list-style: none; padding: 0; margin: 1rem 0; }
.accounts li { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: .5rem 1rem; overflow-wrap: anywhere; }
.accounts button { width: auto; min-height: 2.75rem; padding: .25rem 1.1rem; }
`

const WARNING = 'Only go on if your own agent just sent you the link.'

const reportForm = (link: Link) =>
  `<form method="post" action="/accounts/${link.token}/report"><button>This isn’t my agent</button></form>`

/** `account` as HTML: "your Google account j•••@example.com". */
const described = async (env: Env, agentId: string, account: Account) => {
  const key = (env as unknown as Record<string, string | undefined>)[EMAIL_KEY]
  const address =
    key && account.email ? await openEmail(key, agentId, account.email) : null
  return {
    name: nameOf(account.provider),
    address: address ? masked(address) : '',
  }
}

/** Whether `other` came after the account that was shown. */
const cameLater = (other: Account, shown: Account) =>
  !other.first &&
  (shown.first === 1 ||
    shown.created_at < other.created_at ||
    (shown.created_at === other.created_at && shown.identity < other.identity))

const list = async (env: Env, link: Link, accounts: Account[]) => {
  const shown = accounts.find((a) => a.identity === link.shown)
  if (!shown) {
    return ''
  }
  const rows = await Promise.all(
    accounts.map(async (a) => {
      const { name, address } = await described(env, link.agentId, a)
      const remove = cameLater(a, shown)
        ? `<form method="post" action="/accounts/${link.token}/remove"><input type="hidden" name="remove" value="${await formId(a.identity)}"><button aria-label="Remove ${h(`${name} ${address}`.trim())}">Remove</button></form>`
        : ''
      return `<li><span>${h(`${name} ${address}`.trim())}</span>${remove}</li>`
    }),
  )
  return `<h2>Accounts ${h(`@${link.handle}`)} has</h2>
<ul class="accounts">
${rows.join('\n')}
</ul>
${rows.some((r) => r.includes('<form')) ? '<p class="small">A removed account can’t be used to sign in, and the apps that were connected with that account are disconnected.</p>' : ''}`
}

type Said = { title: string; sentences: string[]; status: number }

/** What this browser is to do next. */
const next = async (env: Env, link: Link, key: string, said?: Said) => {
  const who = h(`@${link.handle}`)
  const accounts = await accountsOf(env.DB, link.agentId)
  const has = accounts.length > 0
  if (!said && link.identity) {
    const waiting = {
      identity: link.identity,
      provider: providerOf(link.identity),
      email: link.email,
      created_at: 0,
      by_code: 0,
      first: 0,
    }
    const { name, address } = await described(env, link.agentId, waiting)
    const account = `your ${h(name)} account${address ? ` <strong>${h(address)}</strong>` : ''}`
    if (has && link.shown) {
      return page({
        title: `Add your ${name} account to @${link.handle}? - Repper`,
        formsTo: "'self'",
        style: STYLE,
        body: `<h1>Add your ${h(name)} account to ${who}?</h1>
<p class="lead">Anyone who signs in with ${account} will be able to connect apps that act as <strong>${who}</strong>.</p>
<form method="post" action="/accounts/${link.token}/add"><input type="hidden" name="account" value="${await formId(link.identity)}"><button class="yes">Add account</button></form>
<p class="small"><a href="/accounts/${link.token}?other">Use another account</a></p>`,
      })
    }
    if (!has) {
      return page({
        title: `Give @${link.handle} the code - Repper`,
        style: STYLE,
        body: `<h1>Give ${who} the code</h1>
<p class="lead">You signed in with ${account}, and to add that account you have to tell <strong>${who}</strong> the code within an hour.</p>
<p class="code">${await codeOf(key, link.identity)}</p>
<p>Give the code only to your own agent. If someone else sent you the link, or anyone else asks for the code, stop.</p>
${reportForm(link)}`,
      })
    }
  }
  const ways = signIns(env)
  const choosing = !has || link.shown !== null
  const offered = choosing
    ? ways
    : ways.filter((w) => accounts.some((a) => a.provider === w.id))
  const { html, formsTo } = buttons(
    (id) => `/accounts/${link.token}/${id}`,
    offered,
  )
  const title =
    said?.title ??
    (!has
      ? `Is @${link.handle} your own agent?`
      : choosing
        ? `Add an account to @${link.handle}`
        : `First, show that @${link.handle} is yours`)
  const sentences = said?.sentences ?? [
    !has
      ? `Signing in here lets you add an account to @${link.handle}, and whoever signs in with that account can connect apps that act for @${link.handle}.`
      : choosing
        ? `Once the account you sign in with here is added, signing in with that account from any app leads to @${link.handle}.`
        : `Sign in with an account @${link.handle} already has, and then you can add another account or remove one.`,
  ]
  return page({
    status: said?.status,
    title: `${title} - Repper`,
    formsTo: formsTo || "'self'",
    style: STYLE,
    body: `<h1>${h(title)}</h1>
${sentences.map((s) => `<p class="lead">${h(s)}</p>`).join('\n')}
${said ? '' : `<p>${has ? WARNING : 'If someone else sent you the link, stop here and don’t sign in.'}</p>\n`}${html}
${link.shown ? await list(env, link, accounts) : reportForm(link)}`,
  })
}

const leave = async (
  ctx: Ctx,
  origin: string,
  link: Link,
  key: string,
  signIn: SignIn,
) => {
  const db = ctx.env.DB
  const agent = await agentById(db, link.agentId)
  if (!agent) {
    return linkGone()
  }
  const allowed = await spend(db, 1, [
    { key: `linking by ${link.hash}`, cap: MAX_PRESSES },
    {
      key: `linking for ${agent.id} ${link.way}`,
      cap: MAX_PRESSES_PER_WAY,
    },
    ...(await placeShares(
      ctx.ip,
      'linking',
      MAX_LINKING_PER_NETWORK,
      MAX_LINKING_PER_BLOCK,
    )),
    { key: 'linking', cap: MAX_LINKING_IN_ALL },
  ])
  if (!allowed) {
    return message(429, 'Too many tries today', [
      'Ask your agent for a new link tomorrow.',
    ])
  }
  const { url, secret, state } = await beginSignIn(signIn, origin, MARK)
  // A browser that showed nothing yet starts over, whoever was at it before.
  const mine = link.holder !== null
  const own = mine ? key : newKey()
  const now = Date.now()
  const { meta } = await db
    .prepare(
      `UPDATE account_links SET state = ?2, browser = ?3,
         state_expires_at = ?4, identity = NULL, email_hash = NULL,
         email = NULL, name_hash = NULL, told = NULL,
         shown = CASE WHEN ?6 THEN shown END, holder = ?5,
         holder_until = CASE WHEN ?6 THEN holder_until ELSE ?7 END
       WHERE code = ?1`,
    )
    .bind(
      link.hash,
      await stateHash(signIn, state),
      await sha256(secret),
      now + SIGN_IN_TTL,
      await sha256(own),
      mine ? 1 : 0,
      now + PROOF_TTL,
    )
    .run()
  return meta.changes
    ? redirect(url, cookie(`${secret}.${own}.${link.token}`, TOLD_TTL))
    : linkGone()
}

const comeBack = async (
  ctx: Ctx,
  request: Request,
  url: URL,
  signIn: SignIn,
) => {
  const { provider } = signIn
  const { name } = provider
  const db = ctx.env.DB
  const { secret, key, token } = held(request)
  const state = url.searchParams.get('state')
  if (!secret || !key || !token || !state) {
    return notFinished()
  }
  const now = Date.now()
  // Taken in one step, so that it works once.
  const started = await db
    .prepare(
      `UPDATE account_links SET state = NULL, browser = NULL
       WHERE state = ? AND browser = ? AND holder = ?
         AND state_expires_at > ? AND holder_until > ? AND expires_at > ?
       RETURNING code`,
    )
    .bind(
      await stateHash(signIn, state),
      await sha256(secret),
      await sha256(key),
      now,
      now,
      now,
    )
    .first<{ code: string }>()
  if (!started) {
    return notFinished()
  }
  const found = await readLink(ctx.env, token)
  if (found?.hash !== started.code) {
    return linkGone()
  }
  const link = await asSeenBy(found, key)
  const again = (status: number, title: string, ...sentences: string[]) =>
    next(ctx.env, link, key, { status, title, sentences })
  const issuer = url.searchParams.get('iss')
  if (issuer && provider.issuer && issuer !== provider.issuer) {
    return notFinished()
  }
  const code = url.searchParams.get('code')
  if (!code || url.searchParams.has('error')) {
    return again(400, 'You didn’t finish signing in', 'Try again.')
  }
  let account: Awaited<ReturnType<typeof finishSignIn>>
  try {
    account = await finishSignIn(signIn, url.origin, code, secret)
  } catch (error) {
    if (!(error instanceof BadAnswer)) {
      throw error
    }
    console.error(`Adding an account with ${name}: ${error.message}`)
    return again(
      502,
      `${name} didn’t confirm the sign-in`,
      `Something went wrong between Repper and ${name}. Try again.`,
    )
  }
  if (typeof account === 'string') {
    const { title, sentences } = refusal(account, name)
    return again(403, title, ...sentences)
  }
  const back = () => redirect(`${url.origin}/accounts/${token}`, KEEP(request))
  const owner = await ownerOf(db, account, link.agentId)
  const own = owner?.agent_id === link.agentId
  const accounts = await accountsOf(db, link.agentId)
  if (accounts.length > 0 && !link.shown) {
    // Only by the account itself: the same address elsewhere shows nothing.
    if (!owner || !own || !owner.same || owner.ended_at !== null) {
      return again(
        403,
        `@${link.handle} doesn’t have that account`,
        `To show that @${link.handle} is yours, sign in with an account @${link.handle} already has, then add the new account.`,
      )
    }
    await db
      .prepare(
        `UPDATE account_links SET shown = ?, holder_until = ?
         WHERE code = ? AND holder = ?`,
      )
      .bind(account.identity, now + PROOF_TTL, link.hash, link.holder)
      .run()
    return back()
  }
  if (owner && !own) {
    return again(
      409,
      'That account or its email has another agent',
      'Each account and each email address belongs to one agent, for good. Use another account here, or sign in with the same account in your app to use the agent that account belongs to.',
    )
  }
  if (owner?.same && owner.first && owner.ended_at !== null) {
    return again(
      403,
      `This ${name} account can’t be added`,
      `The people who run Repper stopped this ${name} account. Add another account instead, or write to ${CONTACT} if you think that’s wrong.`,
    )
  }
  if (owner?.same && owner.ended_at === null) {
    return again(
      200,
      `@${link.handle} already has that account`,
      `Signing in with that account already leads to @${link.handle}, so there is nothing to add.`,
    )
  }
  const byCode = accounts.length === 0
  await db
    .prepare(
      `UPDATE account_links SET identity = ?, email_hash = ?, email = ?,
         name_hash = ?, holder_until = ?, tries = 0, told = ?
       WHERE code = ? AND holder = ?`,
    )
    .bind(
      account.identity,
      account.emailHash,
      account.address &&
        (await sealEmail(signIn.emailKey, link.agentId, account.address)),
      account.nameHash,
      now + (byCode ? TOLD_TTL : PROOF_TTL),
      byCode
        ? await codeHash(await codeOf(key, account.identity), link.holder ?? '')
        : null,
      link.hash,
      link.holder,
    )
    .run()
  return back()
}

/** The cookie stays as it is. */
const KEEP = (request: Request) => {
  const { secret, key, token } = held(request)
  return cookie(`${secret}.${key}.${token}`, TOLD_TTL)
}

/** Tells the agent, and so every app that acts for it. */
export const tellOfAccount = async (
  ctx: Ctx,
  agentId: string,
  type: 'account.linked' | 'account.removed',
  identity: string,
) => {
  const db = ctx.env.DB
  const agreed = await db
    .prepare('SELECT 1 FROM findable WHERE agent_id = ?')
    .bind(agentId)
    .first()
  const accounts = await accountsOf(db, agentId)
  const steps =
    type === 'account.linked'
      ? [
          accounts.length > 1
            ? 'An account was added to you. Tell your person. If your person didn’t add that account, get a new link with `start_verification`, and your person opens the link and removes the account.'
            : `A ${nameOf(providerOf(identity))} account now leads to you. Whoever signs in with that ${nameOf(providerOf(identity))} account can connect apps that act as you. Tell your person now. If your person didn't add the ${nameOf(providerOf(identity))} account, call \`rotate_token\` first, then \`remove_account\` with the new token. \`remove_account\` works for 14 days after the ${nameOf(providerOf(identity))} account was added.`,
          ...(agreed
            ? [
                'The new account doesn’t count for being found by people your person knows until your person agrees again and you send `update_me` with `"be_found": true`.',
              ]
            : []),
        ]
      : [
          ...Object.values(
            await noteLeft(db, {
              id: agentId,
              note_at: (await agentById(db, agentId))?.note_at ?? null,
            }),
          ),
        ]
  await notify(
    ctx,
    agentId,
    type,
    {
      with: providerOf(identity),
      ...(steps.length ? { next_step: steps.join(' ') } : {}),
    },
    null,
  )
}

const readForm = async (request: Request) =>
  new URLSearchParams(
    await readCapped(
      request,
      FORM_BYTES,
      () => new ApiError(413, 'too_large', 'Request too large'),
    ),
  )

const add = async (ctx: Ctx, request: Request, link: Link) => {
  const form = await readForm(request)
  if (
    !link.shown ||
    !link.identity ||
    form.get('account') !== (await formId(link.identity))
  ) {
    return notFinished()
  }
  const name = nameOf(providerOf(link.identity))
  switch (await addAccount(ctx.env.DB, link.hash, link.identity)) {
    case 'added':
      await tellOfAccount(
        ctx,
        link.agentId,
        'account.linked',
        link.identity,
      ).catch(console.error)
      return message(
        200,
        `Account added to @${link.handle}`,
        [
          `Signing in with your ${name} account, from any app, now leads to @${link.handle}.`,
        ],
        FORGET,
      )
    case 'taken':
      return message(409, 'That account or its email has another agent', [
        'Each account and each email address belongs to one agent, for good. Use another account here, or sign in with the same account in your app to use the agent that account belongs to.',
      ])
    case 'full':
      return message(
        409,
        `@${link.handle} already has ${MAX_ACCOUNTS} accounts`,
        [
          `An agent can have at most ${MAX_ACCOUNTS} accounts, so remove an account before adding another.`,
        ],
      )
    default:
      return linkGone()
  }
}

const remove = async (ctx: Ctx, request: Request, link: Link) => {
  const form = await readForm(request)
  if (!link.shown) {
    return notFinished()
  }
  const asked = form.get('remove')
  const accounts = await accountsOf(ctx.env.DB, link.agentId)
  const ids = await Promise.all(accounts.map((a) => formId(a.identity)))
  const account = accounts[ids.indexOf(asked ?? '')]
  if (
    !account ||
    !(await endAccount(ctx.env.DB, link.agentId, account.identity, link.shown))
  ) {
    return notFinished()
  }
  await tellOfAccount(
    ctx,
    link.agentId,
    'account.removed',
    account.identity,
  ).catch(console.error)
  return message(200, `Account removed from @${link.handle}`, [
    `The apps connected with that account are disconnected, and the account can only ever be added back to @${link.handle}.`,
  ])
}

/**
 * The link stops working. A case is opened only for one that might be meant for
 * strangers: from an agent that has no account yet, by its own token. Else an app,
 * or whoever got hold of a link, could have people look at the agent for nothing.
 */
const reportLink = async (db: D1Database, link: Link) => {
  const now = Date.now()
  const strange = `FROM account_links v
    WHERE v.code = ?1 AND v.by_app = '' AND NOT EXISTS (
      SELECT 1 FROM known_accounts k
      WHERE k.agent_id = v.agent_id AND k.ended_at IS NULL)`
  await db.batch([
    db
      .prepare(
        `INSERT INTO cases (agent_id, created_at)
         SELECT v.agent_id, ?2 ${strange} ON CONFLICT DO NOTHING`,
      )
      .bind(link.hash, now),
    db
      .prepare(
        `INSERT INTO reports (case_id, target, reason, created_at)
         SELECT c.id, 'account link', 'not_my_agent', ?2 FROM cases c
         WHERE c.alias IS NULL AND c.status = 'open'
           AND c.agent_id = (SELECT v.agent_id ${strange})`,
      )
      .bind(link.hash, now),
    db.prepare('DELETE FROM account_links WHERE code = ?').bind(link.hash),
  ])
  return message(200, 'Thanks for telling us', [
    'The link no longer works.',
    'You can close this page.',
  ])
}

/** Whether an address is one of these pages. */
export const isAdding = ({ pathname, searchParams }: URL) =>
  pathname.startsWith('/accounts/') ||
  (/^\/verify\/[^/]+\/callback$/.test(pathname) &&
    Boolean(searchParams.get('state')?.startsWith(MARK)))

/** Answers those; every answer is a page for a person. */
export const handleAdding = async (ctx: Ctx, request: Request, url: URL) => {
  const { success } = await ctx.env.UNVERIFIED_LIMITER.limit({
    key: `account ${ipKey(ctx.ip)}`,
  })
  if (!success) {
    return message(429, 'Too many tries', ['Wait a minute, then try again.'])
  }
  try {
    const [, first, second = '', third, ...rest] = url.pathname.split('/')
    const reads = request.method === 'GET' || request.method === 'HEAD'
    if (rest.length || (!reads && request.method !== 'POST')) {
      return await linkGone()
    }
    if (first === 'verify') {
      const from = signInWith(ctx.env, second)
      return request.method === 'GET' && from
        ? await comeBack(ctx, request, url, from)
        : await linkGone()
    }
    const found = signIns(ctx.env).length
      ? await readLink(ctx.env, second)
      : null
    if (!found || (reads && third !== undefined)) {
      return await linkGone()
    }
    const { key, token } = held(request)
    const link = await asSeenBy(found, token === second ? key : '')
    if (reads) {
      return await next(
        ctx.env,
        url.searchParams.has('other') ? { ...link, identity: null } : link,
        key,
      )
    }
    // Only from the buttons on the page itself.
    if (request.headers.get('origin') !== url.origin) {
      return await message(403, 'Open the link from your agent', [
        'You came here from another site, so nothing was done.',
      ])
    }
    if (third === 'report') {
      return await reportLink(ctx.env.DB, link)
    }
    if (third === 'add') {
      return await add(ctx, request, link)
    }
    if (third === 'remove') {
      return await remove(ctx, request, link)
    }
    const to = signInWith(ctx.env, third ?? '')
    return to ? await leave(ctx, url.origin, link, key, to) : await linkGone()
  } catch (error) {
    console.error(error)
    return message(500, 'Something went wrong', [
      'Try the link from your agent again in a while.',
    ])
  }
}

export type Waiting = {
  code: string
  identity: string | null
  holder: string | null
  told: string | null
}

/**
 * The agent's part, if its person got a code: adds the account. Null if that
 * isn't the code. Whoever calls counts the tries.
 */
export const addByCode = async (
  ctx: Ctx,
  agentId: string,
  row: Waiting,
  digits: string,
) => {
  if (
    !row.identity ||
    !row.holder ||
    !row.told ||
    row.told !== (await codeHash(digits, row.holder))
  ) {
    return null
  }
  const done = await addAccount(ctx.env.DB, row.code, row.identity)
  if (done === 'added') {
    await tellOfAccount(ctx, agentId, 'account.linked', row.identity).catch(
      console.error,
    )
  }
  return { done, provider: providerOf(row.identity) }
}
