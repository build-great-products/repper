import { readCapped } from './body.ts'
import { sha256 } from './db.ts'
import { HASH_KEY, hashIdentity } from './identity.ts'
import type { Key } from './idtoken.ts'
import { BadToken, subjectOf } from './idtoken.ts'

// Verifying by signing in with an account the person already has: OAuth's
// authorization code flow with PKCE, for an OpenID Connect ID token. The
// pages the person sees are in src/signin-pages.ts.
//
// Repper asks for nothing but `openid`, takes the account's stable id out of
// the ID token, and keeps only its HMAC. Tokens are dropped where they are
// read. Nothing a provider answers is logged or passed on.
//
// Another provider is an entry in PROVIDERS and its two secrets, if it gives
// ID tokens, an id that stays with one account for good, and accounts that
// nobody can have any number of.

type Provider = {
  /** What people call it. */
  name: string
  logo: string
  clientId: string
  clientSecret: string
  authorize: string
  token: string
  certs: string
  issuers: string[]
}

export const PROVIDERS: Record<string, Provider> = {
  // As https://accounts.google.com/.well-known/openid-configuration has it.
  // It signs with either issuer.
  google: {
    name: 'Google',
    // Unmodified, from the button kit at
    // https://developers.google.com/identity/branding-guidelines
    logo: '/logos/google.svg',
    clientId: 'GOOGLE_CLIENT_ID',
    clientSecret: 'GOOGLE_CLIENT_SECRET',
    authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
    token: 'https://oauth2.googleapis.com/token',
    certs: 'https://www.googleapis.com/oauth2/v3/certs',
    issuers: ['https://accounts.google.com', 'accounts.google.com'],
  },
}

export type SignIn = {
  method: string
  provider: Provider
  clientId: string
  clientSecret: string
  hashKey: string
}

/** How to sign in by `method`; null unless all its secrets are set. */
export const signInBy = (env: Env, method: string): SignIn | null => {
  const provider = Object.hasOwn(PROVIDERS, method) ? PROVIDERS[method] : null
  if (!provider) {
    return null
  }
  const secrets = env as unknown as Record<string, string | undefined>
  const clientId = secrets[provider.clientId]
  const clientSecret = secrets[provider.clientSecret]
  const hashKey = secrets[HASH_KEY]
  return clientId && clientSecret && hashKey
    ? { method, provider, clientId, clientSecret, hashKey }
    : null
}

/** Those that are set up here, in the order to offer them. */
export const signIns = (env: Env) =>
  Object.keys(PROVIDERS).flatMap((method) => signInBy(env, method) ?? [])

export const signInTitle = ({ provider }: SignIn) =>
  `Signing in with ${provider.name}`

export const signInSteps = ({ method, provider }: SignIn) =>
  `Call start_verification with {"method": "${method}"} for a link. Send it to your person, and only to them: they open it, check that it names you, and sign in with ${provider.name}. You then get a \`verified\` event in your inbox. Repper asks ${provider.name} for no name or email address, and keeps only a keyed hash of the account, for good, so that it can't verify another agent.`

const base64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '')

const random = () => base64url(crypto.getRandomValues(new Uint8Array(32)))

const nonceOf = (secret: string) => sha256(`nonce ${secret}`)

const callback = (origin: string, method: string) =>
  `${origin}/verify/${method}/callback`

/**
 * One attempt at signing in. `secret` stays in the person's browser: it is
 * the PKCE verifier, and the nonce comes from it, so whoever finishes must
 * hold it. The database gets only hashes.
 */
export const beginSignIn = async (
  { method, provider, clientId }: SignIn,
  origin: string,
) => {
  const secret = random()
  const state = random()
  const challenge = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(secret),
  )
  const url = new URL(provider.authorize)
  url.search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: callback(origin, method),
    response_type: 'code',
    scope: 'openid',
    state,
    nonce: await nonceOf(secret),
    code_challenge: base64url(new Uint8Array(challenge)),
    code_challenge_method: 'S256',
    // Never straight through with whoever is signed in already.
    prompt: 'select_account',
  }).toString()
  return { url: url.href, secret, state }
}

const MAX_ANSWER_BYTES = 64 * 1024

const fetchJson = async (what: string, url: string, form?: URLSearchParams) => {
  let answer: unknown
  try {
    const res = await fetch(url, {
      method: form ? 'POST' : 'GET',
      redirect: 'manual',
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
    throw new BadToken(`no answer about the ${what}`)
  }
  if (!answer || typeof answer !== 'object') {
    throw new BadToken(`no ${what}: ${answer}`)
  }
  return answer as Record<string, unknown>
}

/**
 * Trades the code a person came back with for who they are, as an identity
 * to store. Throws a BadToken if any of it is wrong.
 */
export const finishSignIn = async (
  { method, provider, clientId, clientSecret, hashKey }: SignIn,
  origin: string,
  code: string,
  secret: string,
) => {
  const { id_token } = await fetchJson(
    'token',
    provider.token,
    new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      code_verifier: secret,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: callback(origin, method),
    }),
  )
  const { keys } = await fetchJson('keys', provider.certs)
  const subject = await subjectOf(
    String(id_token),
    Array.isArray(keys) ? (keys as Key[]) : [],
    {
      issuers: provider.issuers,
      audience: clientId,
      nonce: await nonceOf(secret),
    },
  )
  return hashIdentity(hashKey, method, subject)
}
