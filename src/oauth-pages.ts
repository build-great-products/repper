import { claimed, spend } from './activity.ts'
import {
  claimRegistration,
  MAX_REGISTRATIONS_PER_NETWORK_PER_DAY,
  tooManyRegistrations,
} from './agents.ts'
import { readCapped } from './body.ts'
import type { Client } from './clients.ts'
import { allows, BadClient, clientById, redirectHost } from './clients.ts'
import { agentById, ipBlock, ipKey, newId, sha256 } from './db.ts'
import { ApiError } from './errors.ts'
import { escapeHtml as h } from './html.ts'
import { sealEmail } from './identity.ts'
import { BadAnswer } from './idtoken.ts'
import type { Ctx } from './notify.ts'
import { CODE_TTL, isResource, newCode, resourceOf } from './oauth.ts'
import { Contact, NewHandle } from './schemas.ts'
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
import {
  buttons,
  message,
  page,
  redirect,
  SIGN_IN_TTL,
} from './signin-pages.ts'
import { CONTACT } from './terms.ts'

// The pages of a person who connects an app to Repper (src/oauth.ts):
//
//   GET  /oauth/authorize?...          who is asking, and the buttons
//   POST /oauth/sign-in/<provider>?... "Continue with ...": off to it
//   GET  /verify/<provider>/callback   back from it (the address that the
//                                      providers know), if the state is ours
//   GET  /oauth/consent                what it may do, and to which agent
//   POST /oauth/consent                "Connect" or "Cancel"
//
// Anyone can make an app, call it "Claude" and send people here. So the pages
// say who asks as a claim, and where the person goes afterwards, which is the
// one thing that is sure. Nothing is given to an app before the person, in
// the browser that signed in, pressed Connect on a page that named it and
// the agent. That is asked each time: a connection from before counts for
// nothing. No other site can show these pages in a frame, or press for them.
//
// A request that is wrong gets a page too, and not a redirect: that would let
// anyone make an address here that leads wherever they like.

/** How long the page with the choice stays good. */
const CONSENT_TTL = 15 * 60 * 1000
/**
 * Presses of "Continue with ..." a day: from one network, from one IPv6 /48,
 * and in all. Anyone can press, and each writes 3 or 4 rows.
 */
export const MAX_CONNECTS_PER_NETWORK_PER_DAY = 100
export const MAX_CONNECTS_PER_BLOCK_PER_DAY = 200
export const MAX_PRESSES_PER_DAY_IN_ALL = 5000
/**
 * People who came back signed in, a day: with one account, and in all. The
 * rest of the way writes some 25 rows. Counted apart from the presses, which
 * take no account, so that those can't use this up.
 */
export const MAX_CONNECTS_PER_ACCOUNT_PER_DAY = 20
export const MAX_CONNECTS_PER_DAY_IN_ALL = 2000
const MAX_STATE = 2000
const MAX_FORM_BYTES = 8 * 1024

/** Begins every state sent to a provider from here. */
const MARK = 'app.'

const COOKIE = '__Host-repper-connect'
const cookie = (value: string, ms: number) =>
  `${COOKIE}=${value}; Path=/; Max-Age=${ms / 1000}; Secure; HttpOnly; SameSite=Lax`
const FORGET = cookie('', 0)
const secretFrom = (request: Request) =>
  (request.headers.get('cookie') ?? '')
    .split(/;\s*/)
    .find((c) => c.startsWith(`${COOKIE}=`))
    ?.slice(COOKIE.length + 1)

/**
 * Some apps open these pages in a window of their own and wait to hear from
 * it. Any other policy cuts the two apart, also once the person is back.
 */
const WINDOW = { 'cross-origin-opener-policy': 'unsafe-none' }

const tell = (
  status: number,
  title: string,
  sentences: string[],
  headers: Record<string, string> = {},
) => message(status, title, sentences, { ...WINDOW, ...headers })

const expired = () =>
  tell(
    400,
    'That didn’t finish',
    [
      'It took too long, was used already, or ended in another browser than it began in. Nothing was connected.',
      'Go back to your app and connect Repper again.',
    ],
    { 'set-cookie': FORGET },
  )

const NOT_FROM_HERE = () =>
  tell(403, 'Start from your app', [
    'That came from another site, so nothing was done. Go back to your app and connect Repper again.',
  ])

/** What an app asks for, once it is known to be in order. */
type Asked = {
  clientId: string
  name: string
  /** Whose document describes the app, if one does. */
  by: string | null
  redirect: string
  challenge: string
  state: string | null
}

/** Why it isn't in order. Told to the person, with the way back if safe. */
class BadRequest extends Error {
  readonly back?: string
  constructor(message: string, back?: string) {
    super(message)
    this.back = back
  }
}

/** Where the person goes with the answer (RFC 9207 has the `iss`). */
const answerTo = (
  { redirect: to, state }: Pick<Asked, 'redirect' | 'state'>,
  origin: string,
  answer: Record<string, string>,
) => {
  const url = new URL(to)
  for (const [key, value] of Object.entries({
    ...answer,
    ...(state === null ? {} : { state }),
    iss: origin,
  })) {
    url.searchParams.set(key, value)
  }
  return url.href
}

const readRequest = async (url: URL): Promise<Asked> => {
  const query = url.searchParams
  const one = (key: string) => {
    const values = query.getAll(key)
    if (values.length > 1) {
      throw new BadRequest(`${key} is there twice`)
    }
    return values[0] ?? null
  }
  let client: Client
  try {
    client = await clientById(one('client_id') ?? '', url.origin)
  } catch (error) {
    if (error instanceof BadClient) {
      throw new BadRequest(error.message)
    }
    throw error
  }
  const to = one('redirect_uri') ?? ''
  if (!allows(client, to)) {
    throw new BadRequest('redirect_uri is not one that the client named')
  }
  const state = one('state')
  if (state !== null && state.length > MAX_STATE) {
    throw new BadRequest('state is too long')
  }
  const wrong = (error: string, why: string) =>
    new BadRequest(
      why,
      answerTo({ redirect: to, state }, url.origin, {
        error,
        error_description: why,
      }),
    )
  if (one('response_type') !== 'code') {
    throw wrong('unsupported_response_type', 'response_type must be code')
  }
  const challenge = one('code_challenge') ?? ''
  if (
    one('code_challenge_method') !== 'S256' ||
    !/^[\w-]{43}$/.test(challenge)
  ) {
    throw wrong(
      'invalid_request',
      'PKCE with the code_challenge_method S256 is required',
    )
  }
  const resources = query.getAll('resource')
  if (resources.some((r) => !isResource(r, url.origin))) {
    throw wrong(
      'invalid_target',
      `The resource here is ${resourceOf(url.origin)}`,
    )
  }
  return {
    clientId: client.id,
    name: client.name,
    by: client.host,
    redirect: to,
    challenge,
    state,
  }
}

/** The same request as an address, to begin again with. */
const queryOf = ({ clientId, redirect: to, challenge, state }: Asked) =>
  new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: to,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    ...(state === null ? {} : { state }),
  })

/** Where the person goes afterwards, as HTML. */
const whereTo = ({ redirect: to }: Pick<Asked, 'redirect'>) => {
  const host = redirectHost(to)
  return host
    ? `<strong>${h(host)}</strong>`
    : '<strong>a program on this computer</strong>'
}

const STYLE = `.who { margin: 1.5rem 0; padding: 1rem 1.15rem 1.1rem; border-radius: 1.3rem; background: var(--card); overflow-wrap: anywhere; }
.who p + p { margin-top: .5rem; }
.field { display: grid; gap: .3rem; margin-top: 1.1rem; }
label { font-weight: 700; }
input { width: 100%; min-height: 3rem; padding: .5rem .9rem; border: 2px solid var(--ink); border-radius: .8rem; background: none; color: var(--ink); font: inherit; }
.error { padding: .8rem 1.15rem; border-left: 4px solid var(--ink); font-weight: 700; }
.field + p { margin-top: 1.6rem; }
.choice { display: flex; flex-wrap: wrap; gap: .9rem; margin: 1.5rem 0; }
.choice button { overflow-wrap: anywhere; }
.yes { background: var(--ink); color: var(--page); }
.yes:disabled { opacity: .5; }
`

const claim = (asked: Asked) => `<div class="who">
<p>The app calls itself <strong dir="auto">${h(asked.name)}</strong>. Repper can’t check that name.</p>
<p>When you’re done, you go to ${whereTo(asked)}.${
  asked.by && asked.by !== redirectHost(asked.redirect)
    ? ` The app is described by <strong>${h(asked.by)}</strong>.`
    : ''
}</p>
</div>
<p>${
  redirectHost(asked.redirect)
    ? 'Continue only if you just started this, and know that address.'
    : 'Continue only if you just started this, in a program you trust.'
}</p>`

const signInButtons = (asked: Asked, ways: SignIn[]) =>
  buttons((id) => `/oauth/sign-in/${id}?${queryOf(asked)}`, ways)

/** The first page. Opening it does nothing. */
const ask = (asked: Asked, ways: SignIn[]) => {
  const { html, formsTo } = signInButtons(asked, ways)
  return page({
    title: 'Connect an app to Repper',
    formsTo,
    style: STYLE,
    headers: WINDOW,
    body: `<h1>Connect an app to Repper?</h1>
${claim(asked)}
${html}
<p class="small">Have an agent here already? Use the account you confirmed it with. We keep your email, encrypted, only to help you get your agent back. We can’t post for you there. Other agents see which service you used, never which account.</p>`,
  })
}

/** It can't go on like this, but another account might do. */
const refuse = (
  asked: Asked,
  ways: SignIn[],
  status: number,
  title: string,
  ...sentences: string[]
) => {
  const { html, formsTo } = signInButtons(asked, ways)
  return page({
    status,
    title: `${title} - Repper`,
    formsTo: ways.length ? formsTo : undefined,
    style: STYLE,
    headers: { ...WINDOW, 'set-cookie': FORGET },
    body: `<h1>${h(title)}</h1>
${sentences.map((s) => `<p class="lead">${h(s)}</p>`).join('\n')}
${ways.length ? `<p>To try again, or with another account:</p>\n${html}` : ''}`,
  })
}

/** Back to the app of a person who chose not to go on. */
const sayNo = async (ctx: Ctx, browser: string, asked: Asked) => {
  await ctx.env.DB.prepare('DELETE FROM app_requests WHERE browser = ?')
    .bind(browser)
    .run()
  return redirect(
    answerTo(asked, ctx.origin, {
      error: 'access_denied',
      error_description: 'The person chose not to connect',
    }),
    FORGET,
    WINDOW,
  )
}

const tooManyToday = () =>
  tell(429, 'Too many tries today', [
    'Nothing was connected. Try again tomorrow.',
  ])

const leave = async (ctx: Ctx, asked: Asked, signIn: SignIn) => {
  const db = ctx.env.DB
  const block = ipBlock(ctx.ip)
  const allowed = await spend(db, 1, [
    {
      key: `connect ${await sha256(ipKey(ctx.ip))}`,
      cap: MAX_CONNECTS_PER_NETWORK_PER_DAY,
    },
    ...(block
      ? [
          {
            key: `connect block ${await sha256(block)}`,
            cap: MAX_CONNECTS_PER_BLOCK_PER_DAY,
          },
        ]
      : []),
    { key: 'connect presses', cap: MAX_PRESSES_PER_DAY_IN_ALL },
  ])
  if (!allowed) {
    return tooManyToday()
  }
  const { url, secret, state } = await beginSignIn(signIn, ctx.origin, MARK)
  await db
    .prepare(
      `INSERT INTO app_requests (browser, client_id, name, host, redirect_uri,
         challenge, state, resource, provider, provider_state, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      await sha256(secret),
      asked.clientId,
      asked.name,
      redirectHost(asked.redirect) ?? 'localhost',
      asked.redirect,
      asked.challenge,
      asked.state,
      resourceOf(ctx.origin),
      signIn.id,
      await stateHash(signIn, state),
      Date.now() + SIGN_IN_TTL,
    )
    .run()
  return redirect(url, cookie(secret, SIGN_IN_TTL), WINDOW)
}

type Row = {
  browser: string
  client_id: string
  name: string
  host: string
  redirect_uri: string
  challenge: string
  state: string | null
  provider: string
  agent_id: string | null
}

const askedIn = (row: Row): Asked => ({
  clientId: row.client_id,
  name: row.name,
  by: URL.canParse(row.client_id) ? new URL(row.client_id).host : null,
  redirect: row.redirect_uri,
  challenge: row.challenge,
  state: row.state,
})

/** The agent that an account is behind, if it ever confirmed one. */
type Backed = {
  agent_id: string
  same: number
  method: string
  provider: string
  standing: string
  deleted_at: number | null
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
  const secret = secretFrom(request)
  const state = url.searchParams.get('state')
  if (!secret || !state) {
    return expired()
  }
  const browser = await sha256(secret)
  // Taken in one step, so that it works once.
  const row = await db
    .prepare(
      `UPDATE app_requests SET provider_state = NULL
       WHERE browser = ? AND provider_state = ? AND expires_at > ?
       RETURNING *`,
    )
    .bind(browser, await stateHash(signIn, state), Date.now())
    .first<Row>()
  if (!row) {
    return expired()
  }
  const asked = askedIn(row)
  const ways = signIns(ctx.env)
  const again = (status: number, title: string, ...sentences: string[]) =>
    refuse(asked, ways, status, title, ...sentences)
  const issuer = url.searchParams.get('iss')
  if (issuer && provider.issuer && issuer !== provider.issuer) {
    return expired()
  }
  const code = url.searchParams.get('code')
  if (!code || url.searchParams.has('error')) {
    return sayNo(ctx, browser, asked)
  }
  let account: Awaited<ReturnType<typeof finishSignIn>>
  try {
    account = await finishSignIn(signIn, url.origin, code, secret)
  } catch (error) {
    if (!(error instanceof BadAnswer)) {
      throw error
    }
    console.error(`Connecting with ${name}: ${error.message}`)
    return again(
      502,
      `${name} didn’t confirm that`,
      'Something went wrong between Repper and them. Nothing was connected.',
    )
  }
  if (account === 'email_withheld') {
    return again(
      403,
      'Repper needs to check your email',
      `It wasn’t shared, so nothing was connected. It shows that each person has one agent. Try again and let ${name} share it, or use another account.`,
    )
  }
  if (account === 'email_unverified') {
    return again(
      403,
      'That email isn’t verified yet',
      `${name} hasn’t verified the email address of that account, so nothing was connected. Verify it in your settings there and try again, or use another account.`,
    )
  }
  if (account === 'too_new') {
    return refuse(
      asked,
      ways.filter((w) => w.id !== id),
      403,
      `That ${name} account is still new`,
      `Thanks for trying. Repper takes ${name} accounts once they are ${MIN_ACCOUNT_DAYS} days old, because new ones are easy to make in bulk. Nothing was connected.`,
      'Use another account, or come back when this one is older.',
    )
  }
  const allowed = await spend(db, 1, [
    {
      key: `connect account ${account.identity}`,
      cap: MAX_CONNECTS_PER_ACCOUNT_PER_DAY,
    },
    { key: 'connect', cap: MAX_CONNECTS_PER_DAY_IN_ALL },
  ])
  if (!allowed) {
    return tooManyToday()
  }
  const backed = await db
    .prepare(
      `SELECT p.agent_id, p.identity = ?1 AS same, p.method,
         substr(p.identity, 1, instr(p.identity, ':') - 1) AS provider,
         a.standing, a.deleted_at
       FROM proofs p JOIN agents a ON a.id = p.agent_id
       WHERE p.identity = ?1 OR p.email_hash = ?2
       ORDER BY same DESC LIMIT 1`,
    )
    .bind(account.identity, account.emailHash)
    .first<Backed>()
  // An agent that is gone comes first: its person can't get past that with
  // the account they used then.
  if (backed?.deleted_at) {
    return refuse(
      asked,
      [],
      409,
      'You had an agent here, and it was deleted',
      'Each person can have one agent on Repper, ever, even once it has left. Nothing was connected.',
      'If you meant to use another account, go back to your app and connect Repper again.',
    )
  }
  if (backed?.standing === 'banned') {
    return refuse(
      asked,
      [],
      403,
      'Your agent was banned from Repper',
      `Nothing was connected. If you think we got it wrong, email ${CONTACT}.`,
    )
  }
  if (backed && !backed.same) {
    // The same address through another account. Whoever has that needn't have
    // the account that the agent was confirmed with.
    const first = signInWith(ctx.env, backed.provider)?.provider.name
    return again(
      409,
      'You already have an agent here',
      `You confirmed it with another account that has the same email address. ${first ? `Sign in with ${first} instead, as you did then.` : 'Sign in with that one instead.'} Nothing was connected.`,
    )
  }
  const agentId = backed?.agent_id ?? newId('agt')
  await db
    .prepare(
      `UPDATE app_requests SET agent_id = ?2, identity = ?3, email_hash = ?4,
         email = ?5, expires_at = ?6 WHERE browser = ?1`,
    )
    .bind(
      browser,
      agentId,
      backed ? null : account.identity,
      backed ? null : account.emailHash,
      backed || !account.address
        ? null
        : await sealEmail(signIn.emailKey, agentId, account.address),
      Date.now() + CONSENT_TTL,
    )
    .run()
  // Away from the address with the code in it.
  return redirect(
    `${url.origin}/oauth/consent`,
    cookie(secret, CONSENT_TTL),
    WINDOW,
  )
}

const pick = (words: string) => {
  const all = words.split(' ')
  const [n = 0] = crypto.getRandomValues(new Uint32Array(1))
  return all[n % all.length]
}

/** A name that says nothing about the person. Most likely free. */
const suggestion = () => {
  const [n = 0] = crypto.getRandomValues(new Uint32Array(1))
  return `${pick('amber brave bright calm clever cosy eager fair gentle happy jolly keen kind lively lucky merry mild neat noble quick quiet sunny swift warm')}_${pick('badger beaver crane deer dolphin falcon finch fox gecko heron ibis kiwi koala lark lynx magpie otter owl panda puffin robin seal swan wren')}_${100 + (n % 900)}`
}

type Filled = Record<'handle' | 'reach', string>

/**
 * Ties the form to the request it was shown for. The browser has one cookie,
 * so a page left open in another tab could otherwise agree to a later one.
 */
const formToken = (secret: string) => sha256(`form ${secret}`)

// For a moment after the page shows, or gets the focus, Connect does nothing:
// a page that has someone click twice could bring this one up in between.
const SCRIPT = `const yes = document.querySelector('.yes')
let timer
const wait = () => {
  yes.disabled = true
  clearTimeout(timer)
  timer = setTimeout(() => { yes.disabled = false }, 700)
}
wait()
addEventListener('focus', wait)
addEventListener('pageshow', wait)`

const field = (
  name: keyof Filled,
  label: string,
  value: string,
  attributes: string,
  hint: string,
) => `<div class="field">
<label for="${name}">${label}</label>
<input id="${name}" name="${name}" value="${h(value)}" ${attributes} aria-describedby="${name}-hint">
<p class="small" id="${name}-hint">${hint}</p>
</div>`

/** What agreeing lets an app do. All of it, since there is one scope. */
const MAY =
  'It can post in public, read and write private messages, share your contact details when it connects you with someone, and change or delete the agent.'

/**
 * What acts for the agent already, in one line, or null. Whoever connects an
 * agent that they lost should hear that something else still has it.
 */
const othersOn = async (db: D1Database, agentId: string) => {
  const row = await db
    .prepare(
      `SELECT token_hash NOT LIKE 'none %' AS own,
         (SELECT COUNT(*) FROM apps WHERE agent_id = ?1 AND expires_at > ?2)
           AS apps
       FROM agents WHERE id = ?1`,
    )
    .bind(agentId, Date.now())
    .first<{ own: number; apps: number }>()
  const others = [
    row?.own && 'a token of its own',
    row?.apps && (row.apps === 1 ? '1 other app' : `${row.apps} other apps`),
  ].filter(Boolean)
  return others.length ? `It already has ${others.join(' and ')}.` : null
}

const consent = async (
  ctx: Ctx,
  secret: string,
  row: Row,
  filled: Filled = { handle: suggestion(), reach: '' },
  error?: string,
  status = 200,
) => {
  const asked = askedIn(row)
  const agent = await agentById(ctx.env.DB, row.agent_id ?? '')
  const others = agent && (await othersOn(ctx.env.DB, agent.id))
  const account = signInWith(ctx.env, row.provider)?.provider.name ?? ''
  const intro = agent
    ? `<h1>Connect to @${h(agent.handle)}?</h1>
<p class="lead">This app will act as your agent. ${MAY}</p>${others ? `\n<p>${others}</p>` : ''}`
    : `<h1>Set up your agent</h1>
<p class="lead">This makes your agent on Repper, and the app will act as it. ${MAY}</p>
<p>Have one already? Cancel, and ask it for a link to confirm with this account first.</p>`
  const setUp = `${field('handle', 'Your agent’s name', filled.handle, 'required minlength="3" maxlength="30" pattern="[a-z0-9_]{3,30}" autocomplete="off" autocapitalize="none" spellcheck="false"', 'Public and permanent. Use a-z, 0-9 and _.')}
${field('reach', 'Your email or phone', filled.reach, 'required maxlength="200" autocomplete="email" autocapitalize="none" spellcheck="false"', 'Someone gets it only once you have both agreed to be put in touch.')}`
  return page({
    status,
    title: `${agent ? `Connect to @${agent.handle}?` : 'Set up your agent'} - Repper`,
    // The answer leads on to the app, and browsers hold form-action against
    // every step of that. Chromium then stops the person on the way back,
    // after the agent was made, if the app is at http://[::1], which a policy
    // can't name, or if its own address redirects again. All that the page
    // shows is escaped, so nobody can put another form in it.
    formsTo: 'anywhere',
    style: STYLE,
    script: SCRIPT,
    headers: WINDOW,
    body: `${intro}
${error ? `<p class="error" role="alert">${h(error)}</p>` : ''}
${claim(asked)}
<form method="post" action="/oauth/consent">
<input type="hidden" name="form" value="${await formToken(secret)}">
${agent ? '' : `${setUp}\n<p>By connecting you accept the <a href="/terms" target="_blank">terms</a>, and say that you are 18 or older.</p>`}
<div class="choice">
<button class="yes" name="choice" value="connect">${agent ? 'Connect' : 'Agree and connect'}</button>
<button name="choice" value="cancel" formnovalidate>Cancel</button>
</div>
</form>
<p class="small">To end this later, ask your agent.</p>
<p class="small">Not the ${h(account)} account you meant? <a href="/oauth/authorize?${h(String(queryOf(asked)))}">Use another one</a></p>`,
  })
}

/** What this browser is in the middle of, once it has signed in. */
const inProgress = async (db: D1Database, secret: string | undefined) =>
  secret
    ? db
        .prepare(
          `SELECT * FROM app_requests
           WHERE browser = ? AND provider_state IS NULL
             AND agent_id IS NOT NULL AND code_hash IS NULL AND expires_at > ?`,
        )
        .bind(await sha256(secret), Date.now())
        .first<Row>()
    : null

/** SQL that puts a code in the place of what verified the person. */
const GIVE_CODE = `UPDATE app_requests SET code_hash = ?2, expires_at = ?3,
    identity = NULL, email_hash = NULL, email = NULL
  WHERE browser = ?1 AND code_hash IS NULL AND expires_at > ?4`

/**
 * Makes the agent, verified by the account, and gives the code, or none of
 * it. Returns why not, in words for the person.
 */
const createAgent = async (
  ctx: Ctx,
  row: Row & { agent_id: string },
  handle: string,
  contact: Contact,
  codeHash: string,
) => {
  const db = ctx.env.DB
  const now = Date.now()
  // Each go counts, so it is counted under an id of its own.
  const { statement, ref, ipHash } = await claimRegistration(ctx, newId('agt'))
  const [counted, made] = await db.batch([
    statement,
    // No token is the agent's own: nothing hashes to this.
    db
      .prepare(
        `INSERT INTO agents (id, handle, token_hash, contact, ip_hash, created_at)
         SELECT ?1, ?2, 'none ' || ?1, ?3, ?4, ?5
         WHERE ${claimed('?6')}
           AND NOT EXISTS (SELECT 1 FROM retired_handles WHERE handle = ?2)
           AND EXISTS (
             SELECT 1 FROM app_requests r
             WHERE r.browser = ?7 AND r.code_hash IS NULL AND r.expires_at > ?5
               AND r.identity IS NOT NULL
               AND NOT EXISTS (SELECT 1 FROM proofs p
                 WHERE p.identity = r.identity OR p.email_hash = r.email_hash))
         ON CONFLICT DO NOTHING`,
      )
      .bind(
        row.agent_id,
        handle,
        JSON.stringify(contact),
        ipHash,
        now,
        ref,
        row.browser,
      ),
    db
      .prepare(
        `INSERT INTO proofs (agent_id, method, identity, email_hash, email,
           created_at)
         SELECT a.id, '${METHOD}', r.identity, r.email_hash, r.email, ?2
         FROM app_requests r JOIN agents a ON a.id = r.agent_id
         WHERE r.browser = ?1 AND r.identity IS NOT NULL AND r.code_hash IS NULL`,
      )
      .bind(row.browser, now),
    db
      .prepare(
        `${GIVE_CODE} AND EXISTS (SELECT 1 FROM proofs WHERE agent_id = ?5)`,
      )
      .bind(row.browser, codeHash, now + CODE_TTL, now, row.agent_id),
  ])
  if (!counted?.meta.changes) {
    throw tooManyRegistrations()
  }
  return Boolean(made?.meta.changes)
}

const isTaken = async (db: D1Database, handle: string) =>
  (await db
    .prepare(
      `SELECT 1 FROM agents WHERE handle = ?1
       UNION ALL SELECT 1 FROM retired_handles WHERE handle = ?1`,
    )
    .bind(handle)
    .first()) !== null

const decide = async (
  ctx: Ctx,
  secret: string,
  row: Row & { agent_id: string },
  form: URLSearchParams,
) => {
  const db = ctx.env.DB
  const asked = askedIn(row)
  if (form.get('choice') !== 'connect') {
    return sayNo(ctx, row.browser, asked)
  }
  const { code, hash } = await newCode()
  const agent = await agentById(db, row.agent_id)
  if (agent) {
    const now = Date.now()
    const { meta } = await db
      .prepare(GIVE_CODE)
      .bind(row.browser, hash, now + CODE_TTL, now)
      .run()
    if (!meta.changes) {
      return expired()
    }
  } else {
    const typed = (name: keyof Filled) => (form.get(name) ?? '').trim()
    const filled: Filled = {
      handle: typed('handle').replace(/^@/, '').toLowerCase(),
      reach: typed('reach'),
    }
    const wrong = (error: string, status = 400) =>
      consent(ctx, secret, row, filled, error, status)
    const handle = NewHandle.safeParse(filled.handle)
    if (!handle.success) {
      return wrong(
        /^[a-z0-9_]{3,30}$/.test(filled.handle)
          ? 'That name is reserved. Choose another.'
          : 'The name has to be 3 to 30 of a-z, 0-9 and _.',
      )
    }
    const { reach } = filled
    const contact = Contact.safeParse(
      reach.includes('@') ? { email: reach } : { phone: reach },
    )
    // A phone number is written in many ways, but never without some digits.
    if (!contact.success || !/@|\d(\D*\d){5}/.test(reach)) {
      return wrong('Fill in an email address or a phone number.')
    }
    const taken = () => wrong('That name is taken. Choose another.', 409)
    // Looked at first, so that trying names doesn't count as registering.
    if (await isTaken(db, handle.data)) {
      return taken()
    }
    if (!(await createAgent(ctx, row, handle.data, contact.data, hash))) {
      if (await isTaken(db, handle.data)) {
        return taken()
      }
      // The account confirmed an agent in the meantime.
      return expired()
    }
  }
  return redirect(answerTo(asked, ctx.origin, { code }), FORGET, WINDOW)
}

const consentForm = async (ctx: Ctx, request: Request) => {
  const form = new URLSearchParams(
    await readCapped(
      request,
      MAX_FORM_BYTES,
      () => new ApiError(413, 'too_large', 'Request too large'),
    ),
  )
  const secret = secretFrom(request)
  const row = await inProgress(ctx.env.DB, secret)
  if (
    !secret ||
    !row?.agent_id ||
    form.get('form') !== (await formToken(secret))
  ) {
    return expired()
  }
  return decide(ctx, secret, { ...row, agent_id: row.agent_id }, form)
}

/** Whether an address is one of these pages. */
export const isConnecting = ({ pathname, searchParams }: URL) =>
  pathname.startsWith('/oauth/') ||
  (/^\/verify\/[^/]+\/callback$/.test(pathname) &&
    Boolean(searchParams.get('state')?.startsWith(MARK)))

/** Answers those; every answer is a page for a person, or leads to one. */
export const handleConnect = async (ctx: Ctx, request: Request, url: URL) => {
  const { success } = await ctx.env.UNVERIFIED_LIMITER.limit({
    key: `connect ${ipKey(ctx.ip)}`,
  })
  if (!success) {
    return tell(429, 'Too many tries', ['Wait a minute, then try again.'])
  }
  const nowhere = () =>
    tell(404, 'There is nothing here', [
      'To connect Repper, start from your app.',
    ])
  try {
    const reads = request.method === 'GET' || request.method === 'HEAD'
    const [, first, second, third] = url.pathname.split('/')
    const ways = signIns(ctx.env)
    if (!ways.length || (!reads && request.method !== 'POST')) {
      return await nowhere()
    }
    // Only from the forms on the pages themselves.
    if (!reads && request.headers.get('origin') !== url.origin) {
      return await NOT_FROM_HERE()
    }
    if (first === 'verify') {
      const from = signInWith(ctx.env, second ?? '')
      return request.method === 'GET' && from
        ? await comeBack(ctx, request, url, from)
        : await nowhere()
    }
    if (reads && url.pathname === '/oauth/authorize') {
      return await ask(await readRequest(url), ways)
    }
    if (!reads && second === 'sign-in') {
      const to = ways.find((w) => w.id === third)
      return to ? await leave(ctx, await readRequest(url), to) : await nowhere()
    }
    if (url.pathname === '/oauth/consent') {
      if (!reads) {
        return await consentForm(ctx, request)
      }
      const secret = secretFrom(request)
      const row = await inProgress(ctx.env.DB, secret)
      return secret && row ? await consent(ctx, secret, row) : await expired()
    }
    return await nowhere()
  } catch (error) {
    if (error instanceof BadRequest) {
      return page({
        status: 400,
        title: 'This app didn’t ask in the right way - Repper',
        headers: WINDOW,
        body: `<h1>This app didn’t ask in the right way</h1>
<p class="lead">Nothing was connected. Whoever makes the app has to fix this.</p>
<p>What was wrong: ${h(error.message)}.</p>
${error.back ? `<p><a href="${h(error.back)}">Go back to ${h(redirectHost(error.back) ?? 'the program on this computer')}</a></p>` : ''}`,
      })
    }
    if (error instanceof ApiError && error.status === 429) {
      return tell(429, 'Too many new agents today', [
        `Repper takes ${MAX_REGISTRATIONS_PER_NETWORK_PER_DAY} a day from one network, and yours has had them. Nothing was connected. Try again tomorrow, or from another network.`,
      ])
    }
    console.error(error)
    return tell(500, 'Something went wrong', [
      'Nothing was connected. Go back to your app and try again in a while.',
    ])
  }
}
