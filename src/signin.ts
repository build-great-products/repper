import { readCapped } from './body.ts'
import { sha256 } from './db.ts'
import {
  EMAIL_KEY,
  HASH_KEY,
  hashIdentity,
  normaliseEmail,
} from './identity.ts'
import type { Key } from './idtoken.ts'
import { BadAnswer, claimsOf } from './idtoken.ts'

// Verifying by signing in with an account the person already has, by OAuth's
// authorization code flow. The agent gets one link, and its person chooses
// the account. The pages they see are in src/signin-pages.ts.
//
// Repper asks each provider for as little as it offers that includes the
// account's email address, which shows when one person has several accounts.
// It keeps an HMAC of the account's id, one of the address, and the address
// itself, encrypted, for giving a person their agent back, for emails they ask
// for (src/emails.ts), and for filling in the form where they name an agent
// (src/oauth-pages.ts). The rest of the answer, names and tokens included, is
// dropped where it is read. None of it is logged, or shown to any agent, unless
// the person leaves the address in that form as their contact detail.
//
// Another provider is an entry in PROVIDERS and its two secrets, if it gives
// an id that stays with one account for good, and accounts that nobody can
// have any number of.

export const METHOD = 'sign_in'

const DAY = 24 * 60 * 60 * 1000
/** Accounts known to be newer are refused: those are made in bulk. */
export const MIN_ACCOUNT_DAYS = 30

/**
 * An account's address. 'withheld': the person didn't let Repper see it. What
 * to ask for passes through their browser, so they can take it out. Null: the
 * account has none.
 */
type Email = { address: string; verified: boolean } | 'withheld' | null

type Account = {
  id: string
  email: Email
  /** What friends know the account by, where only one account has it. */
  username?: string
  /** Null: the provider doesn't say. */
  createdAt: number | null
}

type Provider = {
  /** What people call it. */
  name: string
  logo: string
  /** Whether that is all of its button, words included. */
  wholeButton?: boolean
  clientId: string
  clientSecret: string
  authorize: string
  /** Hosts that lead on from `authorize`, if not only its own. */
  leadsTo?: string
  /** What to ask for, besides what every provider is sent. */
  ask: Record<string, string>
  pkce: boolean
  /** Whether its answer is an ID token, which repeats a nonce. */
  nonce?: boolean
  /** Who the provider says it is when it sends the person back, if it does. */
  issuer?: string
  token: string
  /** Whose account it is, from the answer to the code. */
  account: (
    answer: Record<string, unknown>,
    expected: { clientId: string; nonce: string },
  ) => Promise<Account>
}

const MAX_ANSWER_BYTES = 64 * 1024

/** Asks a provider. Throws a BadAnswer, which quotes nothing of it. */
const fetchJson = async (
  what: string,
  url: string,
  { form, token }: { form?: URLSearchParams; token?: string } = {},
) => {
  let answer: unknown
  try {
    const res = await fetch(url, {
      method: form ? 'POST' : 'GET',
      redirect: 'manual',
      headers: {
        accept: 'application/json',
        // GitHub refuses calls without one. Discord wants this form.
        'user-agent':
          'DiscordBot (https://github.com/build-great-products/repper, 1)',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      ...(form ? { body: form } : {}),
      signal: AbortSignal.timeout(10_000),
    })
    const text = await readCapped(
      res,
      MAX_ANSWER_BYTES,
      () => new Error('too large'),
    )
    answer = res.ok ? JSON.parse(text) : `status ${res.status}`
  } catch {
    // The error could quote the answer.
    throw new BadAnswer(`no answer about the ${what}`)
  }
  if (!answer || typeof answer !== 'object') {
    throw new BadAnswer(
      `no ${what}${typeof answer === 'string' ? `: ${answer}` : ''}`,
    )
  }
  return answer as Record<string, unknown>
}

/** What `url` says of whoever the access token is for. */
const accountAt = (url: string, answer: Record<string, unknown>) => {
  // GitHub answers a wrong code with 200 and no token.
  if (typeof answer.access_token !== 'string' || !answer.access_token) {
    throw new BadAnswer('no access token')
  }
  return fetchJson('account', url, { token: answer.access_token })
}

/** Whether the token is good for `scope`, by what came with it. */
const grants = ({ scope }: Record<string, unknown>, wanted: string) =>
  String(scope)
    .split(/[\s,]+/)
    .includes(wanted)

/** An id made of digits, as a string or, if `number`, as a number. */
const digits = (id: unknown, number = false) => {
  const right = number
    ? Number.isSafeInteger(id) && Number(id) > 0
    : typeof id === 'string' && /^[1-9]\d{0,29}$/.test(id)
  if (!right) {
    throw new BadAnswer('no account id')
  }
  return String(id)
}

/** In the order the person sees them. */
export const PROVIDERS: Record<string, Provider> = {
  // https://developers.google.com/identity/openid-connect/openid-connect, and
  // https://accounts.google.com/.well-known/openid-configuration
  google: {
    name: 'Google',
    // Unmodified, from the button kit at
    // https://developers.google.com/identity/branding-guidelines
    logo: '/logos/google.svg',
    clientId: 'GOOGLE_CLIENT_ID',
    clientSecret: 'GOOGLE_CLIENT_SECRET',
    authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
    ask: { scope: 'openid email', prompt: 'select_account' },
    pkce: true,
    nonce: true,
    issuer: 'https://accounts.google.com',
    token: 'https://oauth2.googleapis.com/token',
    account: async ({ id_token }, { clientId, nonce }) => {
      const { keys } = await fetchJson(
        'keys',
        'https://www.googleapis.com/oauth2/v3/certs',
      )
      const claims = await claimsOf(
        String(id_token),
        Array.isArray(keys) ? (keys as Key[]) : [],
        {
          // It signs as either.
          issuers: ['https://accounts.google.com', 'accounts.google.com'],
          audience: clientId,
          nonce,
        },
      )
      // Google doesn't say how old an account is, at any scope.
      return {
        id: claims.sub,
        createdAt: null,
        // Every Google account has one.
        email:
          typeof claims.email === 'string'
            ? {
                address: claims.email,
                verified: String(claims.email_verified) === 'true',
              }
            : 'withheld',
      }
    },
  },
  // https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps
  github: {
    name: 'GitHub',
    // Unmodified, from the kit at https://brand.github.com/foundations/logo
    logo: '/logos/github.svg',
    clientId: 'GITHUB_CLIENT_ID',
    clientSecret: 'GITHUB_CLIENT_SECRET',
    authorize: 'https://github.com/login/oauth/authorize',
    ask: { scope: 'user:email', prompt: 'select_account' },
    pkce: true,
    token: 'https://github.com/login/oauth/access_token',
    account: async (answer) => {
      const user = await accountAt('https://api.github.com/user', answer)
      const createdAt = Date.parse(String(user.created_at))
      if (Number.isNaN(createdAt)) {
        throw new BadAnswer('no account age')
      }
      // The number stays when the account is renamed.
      const id = digits(user.id, true)
      if (!grants(answer, 'user:email')) {
        return { id, createdAt, email: 'withheld' }
      }
      // The address in `user` is only the one shown in public, if any.
      const emails = await accountAt(
        'https://api.github.com/user/emails?per_page=100',
        answer,
      )
      const primary =
        Array.isArray(emails) && emails.find((e) => e?.primary === true)
      if (typeof primary?.email !== 'string') {
        throw new BadAnswer('no primary email')
      }
      return {
        id,
        createdAt,
        email: { address: primary.email, verified: primary.verified === true },
      }
    },
  },
  // https://docs.discord.com/developers/topics/oauth2
  discord: {
    name: 'Discord',
    // Unmodified, from https://discord.com/branding
    logo: '/logos/discord.svg',
    clientId: 'DISCORD_CLIENT_ID',
    clientSecret: 'DISCORD_CLIENT_SECRET',
    authorize: 'https://discord.com/oauth2/authorize',
    ask: { scope: 'identify email', prompt: 'consent' },
    pkce: true,
    issuer: 'https://discord.com',
    token: 'https://discord.com/api/oauth2/token',
    account: async (answer) => {
      const user = await accountAt(
        'https://discord.com/api/v10/users/@me',
        answer,
      )
      const id = digits(user.id)
      // Ids start with the milliseconds since 2015 they were made at.
      const createdAt = Number(BigInt(id) >> 22n) + 1_420_070_400_000
      if (!grants(answer, 'email')) {
        return { id, createdAt, email: 'withheld' }
      }
      return {
        id,
        createdAt,
        // Accounts with a number after the name can share the name.
        username:
          user.discriminator === '0' && typeof user.username === 'string'
            ? user.username.toLowerCase()
            : undefined,
        // Null for an account made with a phone number.
        email:
          typeof user.email === 'string'
            ? { address: user.email, verified: user.verified === true }
            : null,
      }
    },
  },
  // https://developers.facebook.com/docs/facebook-login/guides/advanced/manual-flow
  facebook: {
    name: 'Facebook',
    // Unmodified, from https://www.facebook.com/images/fb_icon_325x325.png
    logo: '/logos/facebook.png',
    clientId: 'FACEBOOK_CLIENT_ID',
    clientSecret: 'FACEBOOK_CLIENT_SECRET',
    authorize: 'https://www.facebook.com/v27.0/dialog/oauth',
    // Phones are sent on to m.facebook.com.
    leadsTo: 'https://*.facebook.com',
    // Without auth_type, whoever once refused the email isn't asked again.
    ask: { scope: 'public_profile,email', auth_type: 'rerequest' },
    // The flow has no such thing. The state still ties it to one browser.
    pkce: false,
    token: 'https://graph.facebook.com/v27.0/oauth/access_token',
    account: async (answer) => {
      const me = await accountAt(
        'https://graph.facebook.com/v27.0/me?fields=id,email,permissions',
        answer,
      )
      // Facebook doesn't say how old an account is, at this scope. The id is
      // this account's for the app that asks, and another for another app.
      const { data } = Object(me.permissions)
      const granted =
        Array.isArray(data) &&
        data.some((p) => p?.permission === 'email' && p.status === 'granted')
      return {
        id: digits(me.id),
        createdAt: null,
        // It gives only an address it holds valid, and doesn't say more. It
        // gives none for an account made with a phone number.
        email: !granted
          ? 'withheld'
          : typeof me.email === 'string'
            ? { address: me.email, verified: true }
            : null,
      }
    },
  },
  // https://learn.microsoft.com/en-us/linkedin/consumer/integrations/self-serve/sign-in-with-linkedin-v2
  linkedin: {
    name: 'LinkedIn',
    // Unmodified, from the button kit linked there. Its brand rules don't let
    // the [in] logo alone be used for signing in.
    logo: '/logos/linkedin.png',
    wholeButton: true,
    clientId: 'LINKEDIN_CLIENT_ID',
    clientSecret: 'LINKEDIN_CLIENT_SECRET',
    authorize: 'https://www.linkedin.com/oauth/v2/authorization',
    ask: { scope: 'openid email' },
    // Only for native apps, once LinkedIn turns it on. The state still ties
    // the flow to one browser.
    pkce: false,
    token: 'https://www.linkedin.com/oauth/v2/accessToken',
    account: async (answer) => {
      // Not the ID token: only this is documented to hold the email, and that
      // repeats no nonce.
      const me = await accountAt('https://api.linkedin.com/v2/userinfo', answer)
      // The id is this account's for the app that asks, and another for
      // another app. If the app is ever replaced, every account counts as
      // new, and only its email address shows that it verified an agent.
      if (typeof me.sub !== 'string' || !/^[\x21-\x7e]{1,255}$/.test(me.sub)) {
        throw new BadAnswer('no account id')
      }
      return {
        id: me.sub,
        // LinkedIn doesn't say how old an account is.
        createdAt: null,
        // Nor why it gives no address, if it doesn't.
        email:
          typeof me.email === 'string'
            ? {
                address: me.email,
                verified: String(me.email_verified) === 'true',
              }
            : 'withheld',
      }
    },
  },
}

export type SignIn = {
  /** The provider's key in PROVIDERS. */
  id: string
  provider: Provider
  clientId: string
  clientSecret: string
  hashKey: string
  emailKey: string
}

/** How to sign in with a provider; null unless its secrets are set. */
export const signInWith = (env: Env, id: string): SignIn | null => {
  const provider = Object.hasOwn(PROVIDERS, id) ? PROVIDERS[id] : null
  if (!provider) {
    return null
  }
  const secrets = env as unknown as Record<string, string | undefined>
  const clientId = secrets[provider.clientId]
  const clientSecret = secrets[provider.clientSecret]
  const hashKey = secrets[HASH_KEY]
  const emailKey = secrets[EMAIL_KEY]
  return clientId && clientSecret && hashKey && emailKey
    ? { id, provider, clientId, clientSecret, hashKey, emailKey }
    : null
}

/** Those that are set up here. */
export const signIns = (env: Env) =>
  Object.keys(PROVIDERS).flatMap((id) => signInWith(env, id) ?? [])

/** The names of those, such as "Google, GitHub or Discord"; '' if none. */
export const signInNames = (env: Env) =>
  new Intl.ListFormat('en-GB', { type: 'disjunction' }).format(
    signIns(env).map((s) => s.provider.name),
  )

export const base64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '')

const random = () => base64url(crypto.getRandomValues(new Uint8Array(32)))

const nonceOf = (secret: string) => sha256(`nonce ${secret}`)

/** What is kept of a state: it is good for the provider it was sent to only. */
export const stateHash = ({ id }: SignIn, state: string) =>
  sha256(`${id} ${state}`)

const callback = (origin: string, id: string) =>
  `${origin}/verify/${id}/callback`

/**
 * One attempt at signing in. `secret` stays in the person's browser: it is
 * the PKCE verifier, and the nonce comes from it, so whoever finishes must
 * hold it. The database gets only hashes. `mark` begins the state, to tell by
 * it what the person is signing in for.
 */
export const beginSignIn = async (
  { id, provider, clientId }: SignIn,
  origin: string,
  mark = '',
) => {
  const secret = random()
  const state = mark + random()
  const challenge = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(secret),
  )
  const url = new URL(provider.authorize)
  url.search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: callback(origin, id),
    response_type: 'code',
    state,
    ...provider.ask,
    ...(provider.pkce
      ? {
          code_challenge: base64url(new Uint8Array(challenge)),
          code_challenge_method: 'S256',
        }
      : {}),
    ...(provider.nonce ? { nonce: await nonceOf(secret) } : {}),
  }).toString()
  return { url: url.href, secret, state }
}

/**
 * Trades the code a person came back with for whose account it is: what to
 * store of it, or why it won't do. Throws a BadAnswer if any of it is wrong.
 */
export const finishSignIn = async (
  { id, provider, clientId, clientSecret, hashKey }: SignIn,
  origin: string,
  code: string,
  secret: string,
) => {
  const answer = await fetchJson('token', provider.token, {
    form: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: callback(origin, id),
      ...(provider.pkce ? { code_verifier: secret } : {}),
    }),
  })
  const account = await provider.account(answer, {
    clientId,
    nonce: await nonceOf(secret),
  })
  if (
    account.createdAt !== null &&
    account.createdAt > Date.now() - MIN_ACCOUNT_DAYS * DAY
  ) {
    return 'too_new'
  }
  const { email } = account
  if (email === 'withheld') {
    return 'email_withheld'
  }
  if (email && !email.verified) {
    return 'email_unverified'
  }
  const address = email && normaliseEmail(email.address)
  if (email && !address) {
    throw new BadAnswer('no email address')
  }
  return {
    identity: await hashIdentity(hashKey, id, account.id),
    // The same whichever provider it came from.
    emailHash: address && (await hashIdentity(hashKey, 'email', address)),
    // For being found by friends (src/find.ts).
    nameHash: account.username
      ? await hashIdentity(hashKey, `${id} name`, account.username)
      : null,
    // As its owner writes it, to write to.
    address: email?.address.trim() ?? null,
  }
}
