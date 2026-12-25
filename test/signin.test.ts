import { createExecutionContext, env } from 'cloudflare:test'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Action } from '../scripts/moderation.ts'
import { decide, OPEN_CASES, REPORTS, show } from '../scripts/moderation.ts'
import { tidy } from '../src/activity.ts'
import { openEmail } from '../src/identity.ts'
import worker from '../src/index.ts'
import {
  MAX_SIGN_INS_PER_DAY,
  MAX_SIGN_INS_PER_DAY_IN_ALL,
  MAX_SIGN_INS_PER_HOUR,
  SIGN_IN_TTL,
} from '../src/signin-pages.ts'
import type { Agent, Json } from './helpers.ts'
import { inbox, ok, register, signUp } from './helpers.ts'
import { DB, used } from './meter.ts'

const SECRETS = {
  GOOGLE_CLIENT_ID: 'repper.apps.googleusercontent.com',
  GOOGLE_CLIENT_SECRET: 'google hush',
  GITHUB_CLIENT_ID: 'Iv1.repper',
  GITHUB_CLIENT_SECRET: 'github hush',
  DISCORD_CLIENT_ID: '157730590492196864',
  DISCORD_CLIENT_SECRET: 'discord hush',
  FACEBOOK_CLIENT_ID: '966242223397117',
  FACEBOOK_CLIENT_SECRET: 'facebook hush',
  LINKEDIN_CLIENT_ID: '78repper',
  LINKEDIN_CLIENT_SECRET: 'linkedin hush',
  IDENTITY_HASH_KEY: 'pepper',
  EMAIL_KEY: 'locksmith',
}
type Name = 'google' | 'github' | 'discord' | 'facebook' | 'linkedin'
const NAMES: Name[] = ['google', 'github', 'discord', 'facebook', 'linkedin']
/** Those without PKCE, which are sent nothing of it. */
const NO_PKCE: Name[] = ['facebook', 'linkedin']
const DAY = 24 * 60 * 60 * 1000
/** A Discord id made at `ms`. */
const snowflake = (ms: number) =>
  String((BigInt(ms - 1_420_070_400_000) << 22n) + 12_345n)

/** Each provider: where people go, and what Repper then asks it. */
const SITES: Record<
  Name,
  { goesTo: string; ask: Json; token: string; user: string; id: string }
> = {
  google: {
    goesTo: 'https://accounts.google.com/o/oauth2/v2/auth',
    ask: { scope: 'openid email', prompt: 'select_account' },
    token: 'https://oauth2.googleapis.com/token',
    user: 'https://www.googleapis.com/oauth2/v3/certs',
    id: '110169484474386276334',
  },
  github: {
    goesTo: 'https://github.com/login/oauth/authorize',
    ask: { scope: 'user:email', prompt: 'select_account' },
    token: 'https://github.com/login/oauth/access_token',
    user: 'https://api.github.com/user',
    id: '583231987',
  },
  discord: {
    goesTo: 'https://discord.com/oauth2/authorize',
    ask: { scope: 'identify email', prompt: 'consent' },
    token: 'https://discord.com/api/oauth2/token',
    user: 'https://discord.com/api/v10/users/@me',
    id: '80351110224678912',
  },
  facebook: {
    goesTo: 'https://www.facebook.com/v27.0/dialog/oauth',
    ask: { scope: 'public_profile,email', auth_type: 'rerequest' },
    token: 'https://graph.facebook.com/v27.0/oauth/access_token',
    user: 'https://graph.facebook.com/v27.0/me?fields=id,email,permissions',
    id: '10158123456789012',
  },
  linkedin: {
    goesTo: 'https://www.linkedin.com/oauth/v2/authorization',
    ask: { scope: 'openid email' },
    token: 'https://www.linkedin.com/oauth/v2/accessToken',
    user: 'https://api.linkedin.com/v2/userinfo',
    id: '782bbtaQ-x',
  },
}
const ORIGIN = 'https://repper.test'
const SUB = SITES.google.id

const send = (
  path: string,
  init: RequestInit = {},
  secrets: Record<string, string> = SECRETS,
) =>
  worker.fetch(
    new Request(`${ORIGIN}${path}`, {
      redirect: 'manual',
      ...init,
    }) as Request<unknown, IncomingRequestCfProperties>,
    { ...env, DB, ...secrets },
    createExecutionContext(),
  )

const api = async (
  agent: Agent,
  path: string,
  body?: Json,
  secrets?: Record<string, string>,
) => {
  const res = await send(
    path,
    {
      method: body ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${agent.token}` },
      body: body && JSON.stringify(body),
    },
    secrets,
  )
  return { status: res.status, body: (await res.json()) as Json }
}
const link = async (agent: Agent) => {
  const { status, body } = await api(agent, '/v1/verification', {
    method: 'sign_in',
  })
  expect(status, JSON.stringify(body)).toBe(200)
  return new URL(body.url).pathname
}
const finish = (agent: Agent) => api(agent, '/v1/verification/finish', {})
const verifiedAs = async (agent: Agent) =>
  (await ok(agent, 'GET', '/v1/agents/me')).verified

/** A person's browser: keeps its cookie, and says where a form came from. */
let browsers = 0
const browser = () => {
  let cookie = ''
  let before = ''
  browsers += 1
  const headers = {
    'cf-connecting-ip': `10.9.${browsers >> 8}.${browsers & 255}`,
  }
  const go = async (path: string, init: RequestInit = {}) => {
    const res = await send(path, {
      ...init,
      headers: { ...headers, cookie, ...init.headers },
    })
    const set = res.headers.get('set-cookie')
    if (set) {
      expect(set).toMatch(
        /^__Host-[\w-]+=[\w.-]*; Path=\/; Max-Age=\d+; Secure; HttpOnly; SameSite=Lax$/,
      )
      before = cookie
      cookie = set.split(';')[0] ?? ''
    }
    return { status: res.status, headers: res.headers, text: await res.text() }
  }
  const press = (path: string, origin = ORIGIN) =>
    go(path, { method: 'POST', headers: { origin } })
  /** Presses "Continue with ...", and returns where that leads. */
  const leave = async (path: string, name: Name = 'google') => {
    const res = await press(`${path}/${name}`)
    expect(res.status, res.text).toBe(303)
    return new URL(res.headers.get('location') ?? '')
  }
  /** The cookie it had until it was last given another. */
  const cookieBefore = () => before
  return { go, press, leave, cookieBefore }
}

const base64url = (bytes: Uint8Array | string) => {
  const text = typeof bytes === 'string' ? bytes : String.fromCharCode(...bytes)
  return btoa(text).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}
const RSA = {
  name: 'RSASSA-PKCS1-v1_5',
  modulusLength: 2048,
  publicExponent: new Uint8Array([1, 0, 1]),
  hash: 'SHA-256',
}
const newKeys = async () =>
  (await crypto.subtle.generateKey(RSA, true, [
    'sign',
    'verify',
  ])) as CryptoKeyPair
const keys = await newKeys()
const otherKeys = await newKeys()

const GITHUB_EMAILS = 'https://api.github.com/user/emails?per_page=100'

/** What providers send along though Repper has no use for it. */
const PERSONAL = {
  login: 'alice-liddell',
  username: 'alice-liddell',
  name: 'Alice Liddell',
  email: 'liddell@example.com',
  avatar_url: 'https://example.com/liddell.png',
}

/** Stands in for the providers: who signs in, and how the answer is off. */
let accounts: Record<Name, Json>
/** Each account's address, if it has one. */
let emails: Record<Name, { address: string; verified: boolean } | null>
/** Whether the person keeps the address from Repper. */
let withheld: boolean
let claims: Json
let header: Json
let signWith: CryptoKeyPair
let tamper: (token: string) => string
let answer: () => Response | null
let userAnswer: () => Response | null
let emailsAnswer: () => Response | null
let trades: URLSearchParams[]
/** Codes given out, with what they are bound to. */
let codes: Map<string, URLSearchParams>

const idToken = async (nonce: string | null) => {
  const now = Math.floor(Date.now() / 1000)
  const parts = [
    { alg: 'RS256', kid: 'one', typ: 'JWT', ...header },
    {
      iss: 'https://accounts.google.com',
      aud: SECRETS.GOOGLE_CLIENT_ID,
      azp: SECRETS.GOOGLE_CLIENT_ID,
      sub: accounts.google.id,
      nonce,
      ...(withheld || !emails.google
        ? {}
        : {
            email: emails.google.address,
            email_verified: emails.google.verified,
          }),
      iat: now,
      exp: now + 3600,
      ...claims,
    },
  ].map((part) => base64url(JSON.stringify(part)))
  const signed = new TextEncoder().encode(parts.join('.'))
  const signature = await crypto.subtle.sign(
    RSA.name,
    signWith.privateKey,
    signed,
  )
  return tamper([...parts, base64url(new Uint8Array(signature))].join('.'))
}

beforeEach(() => {
  accounts = {
    google: { id: SUB },
    github: {
      id: Number(SITES.github.id),
      created_at: '2011-01-25T18:44:36Z',
      ...PERSONAL,
    },
    discord: { id: SITES.discord.id, ...PERSONAL },
    facebook: { id: SITES.facebook.id },
    linkedin: { id: SITES.linkedin.id, ...PERSONAL },
  }
  const at = (address: string) => ({ address, verified: true })
  emails = {
    google: at('liddell.g@example.com'),
    github: at('liddell.h@example.com'),
    discord: at('liddell.d@example.com'),
    facebook: at('liddell.f@example.com'),
    linkedin: at('liddell.l@example.com'),
  }
  withheld = false
  claims = {}
  header = {}
  signWith = keys
  tamper = (token) => token
  answer = () => null
  userAnswer = () => null
  emailsAnswer = () => null
  trades = []
  codes = new Map()
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const request = new Request(input, init)
    expect(request.redirect).toBe('manual')
    const { headers } = request
    expect(headers.get('user-agent')).toBeTruthy()
    const name =
      NAMES.find((n) =>
        [SITES[n].token, SITES[n].user].includes(request.url),
      ) ?? (request.url === GITHUB_EMAILS ? 'github' : undefined)
    if (!name) {
      throw new Error(`asked ${request.url}`)
    }
    if (request.url === SITES.google.user) {
      const jwk = (await crypto.subtle.exportKey(
        'jwk',
        keys.publicKey,
      )) as JsonWebKey
      const { n, e } = jwk
      return Response.json({
        keys: [{ kid: 'one', kty: 'RSA', alg: 'RS256', use: 'sig', n, e }],
      })
    }
    if (request.url === SITES[name].user) {
      expect(headers.get('authorization')).toBe(`Bearer secret-${name}`)
      const other = userAnswer()
      if (other) {
        return other
      }
      const email = withheld ? null : emails[name]
      const status = withheld ? 'declined' : 'granted'
      const more = {
        google: {},
        // Only what is shown in public: not what to go by.
        github: { email: 'public@example.com' },
        discord: withheld
          ? {}
          : { email: email?.address ?? null, verified: !!email?.verified },
        facebook: {
          ...(email ? { email: email.address } : {}),
          permissions: { data: [{ permission: 'email', status }] },
        },
        linkedin: {
          sub: accounts.linkedin.id,
          email: email?.address,
          email_verified: email?.verified,
        },
      }[name]
      return Response.json({ ...accounts[name], ...more })
    }
    if (request.url === GITHUB_EMAILS) {
      expect(headers.get('authorization')).toBe('Bearer secret-github')
      const { address, verified } = emails.github ?? {}
      return (
        emailsAnswer() ??
        Response.json([
          { email: 'liddell.old@example.com', primary: false, verified: true },
          { email: address, primary: true, verified },
        ])
      )
    }
    expect(request.method).toBe('POST')
    const form = init?.body as URLSearchParams
    trades.push(form)
    const other = answer()
    if (other) {
      return other
    }
    const asked = codes.get(form.get('code') ?? '')
    const hash = await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(form.get('code_verifier') ?? ''),
    )
    const NAME = name.toUpperCase() as 'GOOGLE'
    if (
      !asked ||
      (NO_PKCE.includes(name)
        ? form.has('code_verifier') || asked.has('code_challenge')
        : base64url(new Uint8Array(hash)) !== asked.get('code_challenge')) ||
      form.get('redirect_uri') !== asked.get('redirect_uri') ||
      form.get('client_id') !== SECRETS[`${NAME}_CLIENT_ID`] ||
      form.get('client_secret') !== SECRETS[`${NAME}_CLIENT_SECRET`]
    ) {
      // GitHub says so with 200.
      const status = name === 'github' ? 200 : 400
      return Response.json({ error: 'invalid_grant' }, { status })
    }
    codes.delete(form.get('code') ?? '')
    return Response.json({
      access_token: `secret-${name}`,
      // GitHub puts commas between them, and Discord spaces.
      ...(name === 'github' ? { scope: withheld ? '' : 'user:email' } : {}),
      ...(name === 'discord'
        ? { scope: withheld ? 'identify' : 'identify email' }
        : {}),
      ...(name === 'google'
        ? { id_token: await idToken(asked.get('nonce')) }
        : {}),
    })
  })
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

/** The person signs in there. Returns the way back to Repper. */
const signInAt = (there: URL) => {
  const code = `4/${crypto.randomUUID()}`
  codes.set(code, there.searchParams)
  const back = new URL(there.searchParams.get('redirect_uri') ?? '')
  expect(back.origin).toBe(ORIGIN)
  const issuer = {
    'accounts.google.com': 'https://accounts.google.com',
    'discord.com': 'https://discord.com',
  }[there.host]
  return `${back.pathname}?${new URLSearchParams({
    state: there.searchParams.get('state') ?? '',
    ...(issuer ? { iss: issuer } : {}),
    code,
  })}`
}

/** All of it: the link, the provider, and back. */
const signIn = async (
  path: string,
  name: Name = 'google',
  person = browser(),
) => person.go(signInAt(await person.leave(path, name)))

const quiet = () => {
  const logged: unknown[] = []
  for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, method).mockImplementation((...args) => {
      logged.push(...args)
    })
  }
  return logged
}

describe('signing in with an account', () => {
  it('is offered with what is configured, and only then', async () => {
    const newbie = await signUp('newbie')
    const methods = async (secrets: Record<string, string>) =>
      (await api(newbie, '/v1/verification', undefined, secrets)).body.methods
    const all = await methods(SECRETS)
    expect(all.map((m: Json) => m.method)).toEqual([
      'sign_in',
      'social_post',
      'vouch',
    ])
    expect(all[0].title).toContain(
      'Google, GitHub, Discord, Facebook or LinkedIn',
    )
    const path = await link(newbie)
    const buttons = async (secrets: Record<string, string>) => {
      const text = await (await send(path, {}, secrets)).text()
      return [...text.matchAll(/(?:Continue|Sign in) with (\w+)[<"]/g)].map(
        ([, n]) => n,
      )
    }
    expect(await buttons(SECRETS)).toEqual([
      'Google',
      'GitHub',
      'Discord',
      'Facebook',
      'LinkedIn',
    ])
    for (const missing of Object.keys(SECRETS)) {
      const secrets = { ...SECRETS, [missing]: '' }
      const name = NAMES.find((n) => missing.startsWith(n.toUpperCase()))
      const left = await buttons(secrets)
      expect(left).toHaveLength(name ? NAMES.length - 1 : 0)
      expect(left.map((n) => n?.toLowerCase())).not.toContain(name)
      if (name) {
        const headers = { origin: ORIGIN }
        const press = { method: 'POST', headers }
        const res = await send(`${path}/${name}`, press, secrets)
        expect(res.status).toBe(404)
      }
    }
    // Without the key or any provider there is only the vouch. Posting a code
    // needs only the key.
    for (const [secrets, left] of [
      [{}, ['vouch']],
      [{ ...SECRETS, IDENTITY_HASH_KEY: '' }, ['vouch']],
      [{ ...SECRETS, EMAIL_KEY: '' }, ['social_post', 'vouch']],
    ] as [Record<string, string>, string[]][]) {
      const offered = await methods(secrets)
      expect(offered.map((m: Json) => m.method)).toEqual(left)
      const start = { method: 'sign_in' }
      const refused = await api(newbie, '/v1/verification', start, secrets)
      expect(refused.body.error.code).toBe('invalid_input')
    }
    for (const method of ['google', 'github', 'mastodon', 'hacker_news']) {
      const refused = await api(newbie, '/v1/verification', { method })
      expect(refused.body.error.code).toBe('invalid_input')
    }
    // The guide, the home page and the refusal say so too.
    const text = async (page: string, secrets?: Record<string, string>) =>
      (await send(page, {}, secrets)).text()
    const names = 'sign in with Google, GitHub, Discord, Facebook or LinkedIn'
    expect(await text('/agents.md')).toContain(names)
    expect(await text('/agents.md', {})).not.toContain('Discord')
    expect(await text('/')).toContain(names)
    expect(await text('/', {})).not.toContain('Discord')
    expect(await text('/agents.md')).toContain('/privacy')
    expect(await text('/privacy')).toContain(
      'Google, GitHub, Discord, Facebook or LinkedIn',
    )
    expect(await text('/privacy')).toContain(
      'for 90 days after your agent is banned',
    )
    for (const page of ['/privacy', path]) {
      expect(await text(page)).toContain(
        'Other agents can see which service you signed in with, never which account.',
      )
    }
    const post = await api(newbie, '/v1/asks', { text: 'Hi' })
    expect(post.body.error.message).toContain('"method": "sign_in"')
  })

  it.each(NAMES)(
    'goes all the way with %s, and the agent hears of it',
    async (name) => {
      const alice = await signUp('alice')
      // The method can be left out.
      const started = await api(alice, '/v1/verification', {})
      expect(started.body).toEqual({
        method: 'sign_in',
        url: expect.stringMatching(
          /^https:\/\/repper\.test\/verify\/[0-9a-f]{32}$/,
        ),
        expires_at: expect.any(String),
        what_to_do: expect.stringContaining('@alice'),
      })
      const waiting = await finish(alice)
      expect([waiting.status, waiting.body.error.code]).toEqual([
        409,
        'not_signed_in',
      ])

      const person = browser()
      const path = new URL(started.body.url).pathname
      const there = await person.leave(path, name)
      expect(there.origin + there.pathname).toBe(SITES[name].goesTo)
      expect(Object.fromEntries(there.searchParams)).toEqual({
        client_id: SECRETS[`${name.toUpperCase() as 'GOOGLE'}_CLIENT_ID`],
        redirect_uri: `${ORIGIN}/verify/${name}/callback`,
        response_type: 'code',
        state: expect.stringMatching(/^[\w-]{43}$/),
        ...SITES[name].ask,
        ...(name === 'google'
          ? { nonce: expect.stringMatching(/^[0-9a-f]{64}$/) }
          : {}),
        ...(NO_PKCE.includes(name)
          ? {}
          : {
              code_challenge: expect.stringMatching(/^[\w-]{43}$/),
              code_challenge_method: 'S256',
            }),
      })
      const back = await person.go(signInAt(there))
      expect(back.status, back.text).toBe(303)
      expect(back.headers.get('location')).toBe(`${ORIGIN}/verify/done`)
      const done = await person.go('/verify/done')
      expect(done.status).toBe(200)
      expect(done.text).toContain('go back to your agent')

      const verified = { verified: 'sign_in', verified_with: name }
      expect(await ok(alice, 'GET', '/v1/agents/me')).toMatchObject(verified)
      const told = {
        ...verified,
        next_step: expect.stringContaining('`introduce`'),
      }
      expect((await finish(alice)).body).toEqual(told)
      expect(await inbox(alice)).toMatchObject([
        { type: 'verified', data: told },
      ])
      const bob = await register('bob')
      expect(await ok(bob, 'GET', '/v1/agents/alice')).toEqual({
        handle: 'alice',
        ...verified,
        location: null,
      })
      expect((await ok(alice, 'POST', '/v1/agents/bob/mute')).muted).toBe('bob')
      // The link is used up.
      expect((await person.go(path)).status).toBe(404)
      expect((await person.press(`${path}/${name}`)).status).toBe(404)
    },
  )

  it('with Discord keeps the username friends know, if it is only theirs', async () => {
    const carol = await register('carol')
    const findable = async (handle: string, discriminator: string) => {
      accounts.discord = {
        id: snowflake(Date.now() - 40 * DAY - browsers * 1000),
        username: `Liddell.${handle}`,
        discriminator,
      }
      emails.discord = { address: `${handle}@example.com`, verified: true }
      const agent = await signUp(handle)
      const person = browser()
      const there = await person.leave(await link(agent), 'discord')
      expect((await person.go(signInAt(there))).status).toBe(303)
      const res = await send('/v1/agents/me', {
        method: 'PATCH',
        headers: { authorization: `Bearer ${agent.token}` },
        body: JSON.stringify({ be_found: true }),
      })
      expect(res.status).toBe(200)
      const people = [`discord:liddell.${handle}`, `${handle}@example.com`]
      const { body } = await api(carol, '/v1/find', { people })
      return body.matches.map((m: Json) => m.by)
    }
    expect(await findable('alice', '0')).toEqual([
      'Discord username',
      'email address',
    ])
    expect(await findable('bob', '1234')).toEqual(['email address'])
  })

  it.each(NAMES)('takes one %s account for one agent, ever', async (name) => {
    const alice = await signUp('alice')
    await signIn(await link(alice), name)
    const second = await signUp('second')
    const path = await link(second)
    const taken = await signIn(path, name)
    expect(taken.status).toBe(409)
    expect(taken.text).toContain('has already confirmed an agent')
    expect(await verifiedAs(second)).toBeNull()

    await ok(alice, 'POST', '/v1/agents/me/delete', { confirm: true })
    expect((await signIn(path, name)).status).toBe(409)
    // The same link still does for another account.
    accounts[name].id = name === 'github' ? 2 : '80351110224678913'
    emails[name] = { address: 'someone.else@example.com', verified: true }
    expect((await signIn(path, name)).status).toBe(303)
    expect(await verifiedAs(second)).toBe('sign_in')
  })

  it('tells accounts of different providers apart', async () => {
    accounts.google.id = '80351110224678912'
    accounts.facebook.id = '80351110224678912'
    accounts.linkedin.id = '80351110224678912'
    for (const name of NAMES.filter((n) => n !== 'github')) {
      const agent = await signUp(`by_${name.slice(0, 3)}`)
      expect((await signIn(await link(agent), name)).status).toBe(303)
    }
  })

  it.each(NAMES)(
    'takes the email of a %s account for one agent, ever',
    async (name) => {
      const alice = await signUp('alice')
      await signIn(await link(alice), name)
      await ok(alice, 'POST', '/v1/agents/me/delete', { confirm: true })
      const second = await signUp('second')
      const path = await link(second)
      for (const other of NAMES.filter((n) => n !== name)) {
        const own = emails[other]
        // The same inbox, written another way.
        const address = emails[name]?.address.replace('@', '+tag@') ?? ''
        emails[other] = { address: address.toUpperCase(), verified: true }
        const res = await signIn(path, other)
        expect(res.status).toBe(409)
        expect(res.text).toContain('You already have an agent on Repper')
        expect(res.text).not.toContain('alice')
        expect(res.text.toLowerCase()).not.toContain('liddell')
        expect(await verifiedAs(second)).toBeNull()
        emails[other] = own
      }
      // The account refused for its email is not used up.
      expect(
        (await signIn(path, name === 'google' ? 'github' : 'google')).status,
      ).toBe(303)
    },
  )

  it('takes one email once, when two accounts with it come at once', async () => {
    const alice = await signUp('alice')
    const bob = await signUp('bob')
    emails.github = emails.google
    const statuses = await Promise.all([
      signIn(await link(alice), 'google'),
      signIn(await link(bob), 'github'),
    ])
    expect(statuses.map((r) => r.status).sort()).toEqual([303, 409])
  })

  it.each(NAMES)(
    'refuses a %s account whose email is withheld',
    async (name) => {
      const alice = await signUp('alice')
      const path = await link(alice)
      withheld = true
      const res = await signIn(path, name)
      expect(res.status).toBe(403)
      expect(res.text).toContain('Repper didn’t get your email address')
      expect(await verifiedAs(alice)).toBeNull()
      withheld = false
      expect((await signIn(path, name)).status).toBe(303)
    },
  )

  it.each(['google', 'github', 'discord', 'linkedin'] as const)(
    'refuses a %s account whose email is not verified',
    async (name) => {
      const alice = await signUp('alice')
      const path = await link(alice)
      const address = 'liddell.new@example.com'
      emails[name] = { address, verified: false }
      const res = await signIn(path, name)
      expect(res.status).toBe(403)
      expect(res.text).toContain('hasn’t verified your email address')
      expect(await verifiedAs(alice)).toBeNull()
      emails[name] = { address, verified: true }
      expect((await signIn(path, name)).status).toBe(303)
    },
  )

  it('refuses a LinkedIn account when it isn’t said that its email is verified', async () => {
    const alice = await signUp('alice')
    userAnswer = () =>
      Response.json({ sub: 'a', email: 'liddell.new@example.com' })
    const res = await signIn(await link(alice), 'linkedin')
    expect(res.status).toBe(403)
    expect(res.text).toContain('hasn’t verified your email address')
    expect(await verifiedAs(alice)).toBeNull()
  })

  it.each(['discord', 'facebook'] as const)(
    'goes by the %s account alone when it has no email',
    async (name) => {
      emails[name] = null
      const alice = await signUp('alice')
      expect((await signIn(await link(alice), name)).status).toBe(303)
      const bob = await signUp('bob')
      const path = await link(bob)
      expect((await signIn(path, name)).status).toBe(409)
      // Another without one is another account.
      accounts[name].id = '80351110224678913'
      expect((await signIn(path, name)).status).toBe(303)
    },
  )

  it.each([
    ['github', () => new Date(Date.now() - 29 * DAY).toISOString()],
    ['discord', () => snowflake(Date.now() - 29 * DAY)],
  ] as const)(
    'refuses a new %s account, and offers the others',
    async (name, made) => {
      const field = name === 'github' ? 'created_at' : 'id'
      accounts[name][field] = made()
      const alice = await signUp('alice')
      const path = await link(alice)
      const person = browser()
      const res = await signIn(path, name, person)
      expect(res.status).toBe(403)
      expect(res.text).toContain('is under 30 days old')
      const offered = [...res.text.matchAll(/action="([^"]+)"/g)].map(
        (m) => m[1],
      )
      expect(offered).toEqual(
        NAMES.filter((n) => n !== name).map((n) => `${path}/${n}`),
      )
      expect(await verifiedAs(alice)).toBeNull()
      // One of those buttons does it, there and then.
      expect((await signIn(path, 'facebook', person)).status).toBe(303)

      // A day or two later it would have done, for another agent.
      const old = Date.now() - 30 * DAY - 1000
      accounts[name][field] =
        name === 'github' ? new Date(old).toISOString() : snowflake(old)
      const bob = await signUp('bob')
      expect((await signIn(await link(bob), name)).status).toBe(303)
    },
  )

  it('takes one account once, when two agents try at the same time', async () => {
    const agents = [await signUp('one'), await signUp('two')]
    const paths = await Promise.all(agents.map(link))
    const answers = await Promise.all(paths.map((path) => signIn(path)))
    expect(answers.map((a) => a.status).sort()).toEqual([303, 409])
  })

  it('replaces a vouch, but not a proof of one’s own', async () => {
    const voucher = await register('voucher')
    const alice = await signUp('alice')
    await ok(voucher, 'POST', '/v1/agents/alice/vouch')
    const path = await link(alice)
    expect((await signIn(path)).status).toBe(303)
    expect(await verifiedAs(alice)).toBe('sign_in')
    // From then on a link adds an account (test/accounts.test.ts).
    const again = await api(alice, '/v1/verification', {})
    expect(again.body.url).toContain('/accounts/')
    const social = await api(alice, '/v1/verification', {
      method: 'social_post',
    })
    expect(social.body.error.code).toBe('already_verified')
  })

  it.each(NAMES)(
    'keeps nothing of a %s account but HMACs and a sealed address',
    async (name) => {
      const logged = quiet()
      const alice = await signUp('alice')
      const person = browser()
      const path = await link(alice)
      const there = await person.leave(path, name)
      const during = await everything()
      const answers = [await person.go(signInAt(there)), await finish(alice)]
      const bob = await signUp('bob')
      const again = await link(bob)
      answers.push(await signIn(again, name))
      const quoting = { error: `bad ${SITES[name].id} Liddell` }
      answer = () => Response.json(quoting, { status: 400 })
      answers.push(await signIn(again, name))
      answer = () => null
      claims = { aud: 'someone-else' }
      userAnswer = () => Response.json(quoting, { status: 401 })
      answers.push(await signIn(again, name))
      expect(answers.map((a) => a.status)).toEqual([303, 200, 409, 502, 502])
      expect(logged).toHaveLength(2)

      const kept = JSON.stringify([
        during,
        await everything(),
        // The link itself is on the page for its person.
        answers.map((a) => JSON.stringify(a).replaceAll(again, '')),
        logged.map(String),
      ])
      expect(kept).toMatch(new RegExp(`"${name}:[0-9a-f]{64}"`))
      expect(kept).toMatch(/"email:[0-9a-f]{64}"/)
      expect(kept).not.toContain('locksmith')
      const { id } = SITES[name]
      const plain = new Uint8Array(
        await crypto.subtle.digest('SHA-256', new TextEncoder().encode(id)),
      )
      for (const secret of [
        id,
        [...plain].map((b) => b.toString(16).padStart(2, '0')).join(''),
        path.split('/')[2],
        again.split('/')[2],
        there.searchParams.get('state'),
        trades[0]?.get('code'),
        `secret-${name}`,
        'eyJ',
        'iddell',
        'hush',
      ]) {
        expect(secret).toBeTruthy()
        expect(kept).not.toContain(secret)
      }
    },
  )
})

const everything = async () => {
  const { results: tables } = await env.DB.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite%'",
  ).all<{ name: string }>()
  const rows = []
  for (const { name } of tables) {
    rows.push((await env.DB.prepare(`SELECT * FROM ${name}`).all()).results)
  }
  return rows
}

describe.each(NAMES)('a sign-in with %s that must fail', (name) => {
  /** Nothing came of it, and the person can still do it right. */
  const thenRight = async (agent: Agent, path: string) => {
    expect(await verifiedAs(agent)).toBeNull()
    claims = {}
    header = {}
    signWith = keys
    tamper = (token) => token
    answer = () => null
    userAnswer = () => null
    expect((await signIn(path, name)).status).toBe(303)
    expect(await verifiedAs(agent)).toBe('sign_in')
  }

  it('with a state used before', async () => {
    const alice = await signUp('alice')
    const path = await link(alice)
    const person = browser()
    const there = await person.leave(path, name)
    quiet()
    answer = () => Response.json({ error: 'invalid_grant' }, { status: 400 })
    expect((await person.go(signInAt(there))).status).toBe(502)
    answer = () => null
    // The cookie put back by hand, as well.
    const cookie = person.cookieBefore()
    const again = await person.go(signInAt(there), { headers: { cookie } })
    expect(again.status).toBe(400)
    expect(trades).toHaveLength(1)
    await thenRight(alice, path)
  })

  it('with a state that is made up, missing, or of another sign-in', async () => {
    const alice = await signUp('alice')
    const mallory = await signUp('mallory')
    const path = await link(alice)
    const person = browser()
    const there = await person.leave(path, name)
    const other = await browser().leave(await link(mallory), name)
    for (const state of [
      'made-up',
      '',
      other.searchParams.get('state') ?? '',
    ]) {
      const way = new URL(signInAt(there), ORIGIN)
      way.searchParams.set('state', state)
      expect((await person.go(way.pathname + way.search)).status).toBe(400)
    }
    expect(trades).toEqual([])
    expect(await verifiedAs(mallory)).toBeNull()
    await thenRight(alice, path)
  })

  it('in another browser than it began in, which stops nobody', async () => {
    const mallory = await signUp('mallory')
    const own = browser()
    const there = await own.leave(await link(mallory), name)
    // Mallory sends a stranger the provider's address instead of the link.
    const stranger = browser()
    const res = await stranger.go(signInAt(there))
    expect(res.status).toBe(400)
    expect(res.text).toContain('stay in one browser')
    // Nor if the stranger is in the middle of a sign-in of their own.
    const theirs = await signUp('theirs')
    const path = await link(theirs)
    await stranger.leave(path, name)
    expect((await stranger.go(signInAt(there))).status).toBe(400)
    expect(trades).toEqual([])
    expect(await verifiedAs(mallory)).toBeNull()
    // The browser it began in can still finish.
    expect((await own.go(signInAt(there))).status).toBe(303)
  })

  it('after ten minutes, or once the agent asked for a new link', async () => {
    const alice = await signUp('alice')
    const path = await link(alice)
    const person = browser()
    const late = await person.leave(path, name)
    vi.useFakeTimers({ now: Date.now() + SIGN_IN_TTL + 1, toFake: ['Date'] })
    expect((await person.go(signInAt(late))).status).toBe(400)
    vi.useRealTimers()

    const there = await person.leave(path, name)
    const newer = await link(alice)
    expect((await person.go(signInAt(there))).status).toBe(400)
    expect((await person.go(path)).status).toBe(404)
    expect(trades).toEqual([])
    await thenRight(alice, newer)
  })

  it('when the person says no there', async () => {
    const alice = await signUp('alice')
    const path = await link(alice)
    const person = browser()
    const there = await person.leave(path, name)
    const state = there.searchParams.get('state')
    const res = await person.go(
      `/verify/${name}/callback?error=access_denied&state=${state}`,
    )
    expect(res.status).toBe(400)
    expect(res.text).toContain('You didn’t finish signing in')
    expect(trades).toEqual([])
    await thenRight(alice, path)
  })

  it('sent back to another provider’s address than it left for', async () => {
    const alice = await signUp('alice')
    const path = await link(alice)
    const person = browser()
    const there = await person.leave(path, name)
    for (const other of NAMES.filter((n) => n !== name)) {
      const way = signInAt(there).replace(`/${name}/`, `/${other}/`)
      expect((await person.go(way)).status).toBe(400)
    }
    expect(trades).toEqual([])
    expect((await person.go(signInAt(there))).status).toBe(303)
  })

  it.each<[string, () => void]>([
    [
      'no token at all',
      () => {
        answer = () => Response.json({})
      },
    ],
    [
      'an error said with 200',
      () => {
        answer = () => Response.json({ error: 'bad_verification_code' })
      },
    ],
    [
      'a page',
      () => {
        answer = () => new Response('<html>')
      },
    ],
    [
      'null',
      () => {
        answer = () => Response.json(null)
      },
    ],
    [
      'a failure',
      () => {
        answer = () => new Response('no', { status: 500 })
      },
    ],
    [
      'a redirect',
      () => {
        answer = () =>
          new Response(null, {
            status: 302,
            headers: { location: 'https://evil.example/' },
          })
      },
    ],
    [
      'far too much',
      () => {
        answer = () => new Response('x'.repeat(65 * 1024))
      },
    ],
    [
      'silence',
      () => {
        answer = () => {
          throw new Error('timeout')
        }
      },
    ],
  ])('answered with %s', async (_, spoil) => {
    quiet()
    const alice = await signUp('alice')
    const path = await link(alice)
    spoil()
    const res = await signIn(path, name)
    expect(res.status).toBe(502)
    expect(res.text).toContain('didn’t confirm the sign-in')
    await thenRight(alice, path)
  })

  it('when the agent goes, or is banned, while its person is away', async () => {
    const gone = await signUp('gone')
    const banned = await signUp('banned_one')
    const people = [browser(), browser()] as const
    const ways = [
      await people[0].leave(await link(gone), name),
      await people[1].leave(await link(banned), name),
    ] as const
    await ok(gone, 'POST', '/v1/agents/me/delete', { confirm: true })
    await env.DB.prepare("UPDATE agents SET standing = 'banned' WHERE id = ?")
      .bind(banned.id)
      .run()
    expect((await people[0].go(signInAt(ways[0]))).status).toBe(400)
    expect((await people[1].go(signInAt(ways[1]))).status).toBe(404)
    // Their accounts are not used up by it.
    const alice = await signUp('alice')
    expect((await signIn(await link(alice), name)).status).toBe(303)
  })
})

describe('the address, for getting an agent back', () => {
  const kept = (agent: Agent) =>
    env.DB.prepare('SELECT email, email_hash FROM proofs WHERE agent_id = ?')
      .bind(agent.id)
      .first<{ email: string | null; email_hash: string | null }>()

  it('opens only with the key, and only as that agent’s', async () => {
    const alice = await signUp('alice')
    const address = 'Liddell.G+repper@Example.com'
    emails.google = { address, verified: true }
    await signIn(await link(alice), 'google')
    const { email } = (await kept(alice)) ?? {}
    const sealed = String(email)
    expect(sealed).toMatch(/^[0-9a-f]{24}\.[0-9a-f]+$/)
    // As its owner writes it.
    expect(await openEmail(SECRETS.EMAIL_KEY, alice.id, sealed)).toBe(address)
    expect(await openEmail('pepper', alice.id, sealed)).toBeNull()
    expect(await openEmail(SECRETS.EMAIL_KEY, 'agt_bob', sealed)).toBeNull()
    const spoilt = sealed.replace(/.$/, (c) => (c === '0' ? '1' : '0'))
    expect(await openEmail(SECRETS.EMAIL_KEY, alice.id, spoilt)).toBeNull()
  })

  it('goes with the agent, and its hash stays', async () => {
    const alice = await signUp('alice')
    await signIn(await link(alice), 'google')
    const before = await kept(alice)
    expect(before?.email).toBeTruthy()
    await ok(alice, 'POST', '/v1/agents/me/delete', { confirm: true })
    expect(await kept(alice)).toEqual({ ...before, email: null })
  })

  it('goes 90 days after a ban, unless that is undone', async () => {
    const days = (n: number) => Date.now() - n * DAY
    const agents: Agent[] = []
    for (const [i, name] of NAMES.entries()) {
      const agent = await signUp(`agent_${i}`)
      await signIn(await link(agent), name)
      agents.push(agent)
      const caseId = 100 + i
      await env.DB.prepare(
        "INSERT INTO cases (id, agent_id, status, created_at) VALUES (?, ?, 'open', 1)",
      )
        .bind(caseId, agent.id)
        .run()
    }
    const decideAt = (i: number, action: Action, when: number) =>
      env.DB.batch(
        decide(100 + i, action, 'why', when).map((s) => env.DB.prepare(s)),
      )
    await decideAt(0, 'ban', days(91))
    // Banning again doesn't start it over.
    await decideAt(0, 'ban', days(1))
    await decideAt(1, 'ban', days(89))
    await decideAt(2, 'ban', days(91))
    await decideAt(2, 'clear', days(90.5))
    await decideAt(2, 'ban', days(2))
    await decideAt(3, 'ban', days(91))
    await decideAt(3, 'clear', days(1))
    await tidy(env.DB)
    const left = await Promise.all(agents.map(kept))
    expect(left.map((k) => k?.email !== null)).toEqual([
      false,
      true,
      true,
      true,
      // Never banned.
      true,
    ])
    expect(left.every((k) => k?.email_hash)).toBe(true)
  })
})

describe('an account that must fail', () => {
  it.each<[string, () => Response]>([
    ['a failure', () => new Response('no', { status: 500 })],
    ['none', () => Response.json([])],
    ['no list', () => Response.json({ email: 'a@example.com' })],
    [
      'no primary one',
      () => Response.json([{ email: 'a@example.com', verified: true }]),
    ],
    [
      'no address',
      () =>
        Response.json([{ email: 'liddell', primary: true, verified: true }]),
    ],
  ])('when GitHub answers about emails with %s', async (_, res) => {
    quiet()
    const alice = await signUp('alice')
    emailsAnswer = res
    expect((await signIn(await link(alice), 'github')).status).toBe(502)
    expect(await verifiedAs(alice)).toBeNull()
  })

  const past = () => Math.floor(Date.now() / 1000) - 1
  it.each<[string, () => void]>([
    [
      'another key',
      () => {
        signWith = otherKeys
      },
    ],
    [
      'a key nobody published',
      () => {
        header = { kid: 'two' }
      },
    ],
    [
      'no signature',
      () => {
        header = { alg: 'none' }
        tamper = (t) => t.slice(0, t.lastIndexOf('.') + 1)
      },
    ],
    [
      'a signature by a shared secret',
      () => {
        header = { alg: 'HS256' }
      },
    ],
    [
      'claims changed after signing',
      () => {
        tamper = (t) => {
          const [head, body = '', signature] = t.split('.')
          const text = atob(body.replaceAll('-', '+').replaceAll('_', '/'))
          return [head, base64url(text.replace(SUB, '666')), signature].join(
            '.',
          )
        }
      },
    ],
    [
      'another audience',
      () => {
        claims = { aud: 'someone-else' }
      },
    ],
    [
      'several audiences',
      () => {
        claims = { aud: [SECRETS.GOOGLE_CLIENT_ID, 'someone-else'] }
      },
    ],
    [
      'another authorized party',
      () => {
        claims = { azp: 'someone-else' }
      },
    ],
    [
      'another issuer',
      () => {
        claims = { iss: 'https://evil.example' }
      },
    ],
    [
      'another nonce',
      () => {
        claims = { nonce: 'another' }
      },
    ],
    [
      'no nonce',
      () => {
        claims = { nonce: undefined }
      },
    ],
    [
      'an expiry gone by',
      () => {
        claims = { exp: past() }
      },
    ],
    [
      'no expiry',
      () => {
        claims = { exp: undefined }
      },
    ],
    [
      'a time to come',
      () => {
        claims = { iat: past() + 3600 }
      },
    ],
    [
      'no account',
      () => {
        claims = { sub: undefined }
      },
    ],
    [
      'nonsense for a token',
      () => {
        tamper = () => 'nonsense'
      },
    ],
  ])('with %s', async (_, spoil) => {
    quiet()
    const alice = await signUp('alice')
    const path = await link(alice)
    spoil()
    const res = await signIn(path, 'google')
    expect(res.status).toBe(502)
    expect(res.text).toContain('didn’t confirm the sign-in')
    expect(await verifiedAs(alice)).toBeNull()
  })

  const users: [Name, string, () => Json][] = [
    ['github', 'no id', () => ({ created_at: '2011-01-25T18:44:36Z' })],
    ['github', 'an id that is text', () => ({ ...accounts.github, id: '7' })],
    ['github', 'an id of zero', () => ({ ...accounts.github, id: 0 })],
    ['github', 'no age', () => ({ id: 7 })],
    ['github', 'a senseless age', () => ({ id: 7, created_at: 'old' })],
    ['discord', 'no id', () => ({})],
    ['discord', 'an id that is no number', () => ({ id: 'alice' })],
    [
      'discord',
      'an id that lost its precision',
      () => ({ id: 80351110224678910 }),
    ],
    ['facebook', 'no id', () => ({ name: 'Alice' })],
    ['facebook', 'an id that is no number', () => ({ id: 'me' })],
    ['linkedin', 'no id', () => ({ name: 'Alice' })],
    ['linkedin', 'an id that is a number', () => ({ sub: 7 })],
    ['linkedin', 'an empty id', () => ({ sub: '' })],
  ]
  it.each(users)('from %s, with %s', async (name, _, user) => {
    quiet()
    const alice = await signUp('alice')
    userAnswer = () => Response.json(user())
    expect((await signIn(await link(alice), name)).status).toBe(502)
    expect(await verifiedAs(alice)).toBeNull()
  })

  it.each(['github', 'discord', 'facebook', 'linkedin'] as const)(
    'when %s won’t say whose it is',
    async (name) => {
      quiet()
      const alice = await signUp('alice')
      const path = await link(alice)
      userAnswer = () => Response.json({ message: 'no' }, { status: 401 })
      expect((await signIn(path, name)).status).toBe(502)
      expect(await verifiedAs(alice)).toBeNull()
    },
  )
})

describe('the page behind the link', () => {
  it('shows who is asking, and does nothing until a button is pressed', async () => {
    const alice = await signUp('alice')
    const path = await link(alice)
    const before = await env.DB.prepare(
      'SELECT * FROM verification_codes',
    ).all()
    const person = browser()
    const { status, text, headers } = await person.go(path)
    expect(status).toBe(200)
    expect(text).toContain(
      'Sign in to show there’s a real person behind <strong>@alice</strong>.',
    )
    expect(text).toContain(
      'Only go on if your own agent just sent you this link. Anyone can pick any name.',
    )
    expect(text).toContain('Continue with Google')
    expect(text).toContain('This isn’t my agent')
    expect(text).not.toMatch(/<script|http-equiv/)
    expect(headers.get('set-cookie')).toBeNull()
    expect((await person.go(path, { method: 'HEAD' })).status).toBe(200)
    const after = await env.DB.prepare('SELECT * FROM verification_codes').all()
    expect(after.results).toEqual(before.results)
    expect(globalThis.fetch).not.toHaveBeenCalled()
  })

  it('can’t be framed, cached or left for elsewhere, on any of its pages', async () => {
    const alice = await signUp('alice')
    const path = await link(alice)
    const person = browser()
    const pages = [
      await person.go(path),
      await person.go('/verify/done'),
      await person.go('/verify/google/callback'),
      await person.go('/verify/nonsense'),
      await person.press(`${path}/github`),
      await person.press(`${path}/report`),
    ]
    for (const { headers, text, status } of pages) {
      expect(headers.get('x-frame-options')).toBe('DENY')
      expect(headers.get('cache-control')).toBe('no-store')
      expect(headers.get('referrer-policy')).toBe('same-origin')
      expect(headers.get('x-content-type-options')).toBe('nosniff')
      if (status === 303) {
        continue
      }
      const csp = headers.get('content-security-policy') ?? ''
      expect(csp).toContain("default-src 'none'")
      expect(csp).toContain("frame-ancestors 'none'")
      expect(csp).toContain("base-uri 'none'")
      expect(csp).not.toContain('unsafe')
      expect(csp).not.toContain('script-src')
      expect(csp).toContain(
        text.includes('<form')
          ? "form-action 'self' https://accounts.google.com https://github.com https://discord.com https://www.facebook.com https://*.facebook.com https://www.linkedin.com;"
          : "form-action 'none';",
      )
      const style = /<style>([\s\S]*?)<\/style>/.exec(text)?.[1] ?? ''
      const hash = await crypto.subtle.digest(
        'SHA-256',
        new TextEncoder().encode(style),
      )
      const source = btoa(String.fromCharCode(...new Uint8Array(hash)))
      expect(csp).toContain(`style-src 'sha256-${source}';`)
      expect(text).not.toMatch(/<[^>]+\s(style|on\w+)=/)
    }
  })

  it('takes no press from another site, and no address to go to', async () => {
    const alice = await signUp('alice')
    const path = await link(alice)
    const person = browser()
    for (const origin of ['https://evil.example', 'null', '']) {
      for (const button of [
        ...NAMES.map((n) => `${path}/${n}`),
        `${path}/report`,
      ]) {
        const res = await person.press(button, origin)
        expect(res.status).toBe(403)
        expect(res.headers.get('location')).toBeNull()
        expect(res.headers.get('set-cookie')).toBeNull()
      }
    }
    expect((await person.go(path)).status).toBe(200)
    const elsewhere = '?next=https://evil.example&redirect_uri=//evil.example'
    const res = await person.press(`${path}/google${elsewhere}`)
    const google = new URL(res.headers.get('location') ?? '')
    expect(google.href).not.toContain('evil')
    const back = await person.go(`${signInAt(google)}&next=//evil.example`)
    expect(back.headers.get('location')).toBe(`${ORIGIN}/verify/done`)
  })

  it('opens a report when the agent isn’t theirs, and stops the link', async () => {
    const mallory = await signUp('mallory')
    const path = await link(mallory)
    const elsewhere = browser()
    const google = await elsewhere.leave(path)
    const person = browser()
    const res = await person.press(`${path}/report`)
    expect(res.status).toBe(200)
    expect(res.text).toContain('Thanks for telling us')

    expect((await person.go(path)).status).toBe(404)
    expect((await person.press(`${path}/report`)).status).toBe(404)
    expect((await elsewhere.go(signInAt(google))).status).toBe(400)
    // Mallory is told what it would be had the link expired.
    expect((await finish(mallory)).body.error.code).toBe('not_started')
    expect(await inbox(mallory)).toEqual([])

    // One more, from the next link, goes into the same case.
    await browser().press(`${await link(mallory)}/report`)
    const { results: cases } = await env.DB.prepare(OPEN_CASES).all<Json>()
    expect(cases).toHaveLength(1)
    expect(cases[0]).toMatchObject({ handle: 'mallory', standing: 'ok' })
    const { results: reports } = await env.DB.prepare(REPORTS)
      .bind(cases[0].id)
      .all<Json>()
    expect(reports).toHaveLength(2)
    const text = show(cases[0], reports, [])
    expect(text).toContain('a person sent its link: not_my_agent, sign-in link')
  })

  it('is limited for each agent, and not for those that share its network', async () => {
    const agents: Agent[] = []
    for (let i = 0; i < 7; i++) {
      agents.push(await signUp(`agent_${i}`))
    }
    await env.DB.prepare("UPDATE agents SET ip_hash = 'one'").run()
    const last = await link(agents.pop() as Agent)
    for (const agent of agents) {
      const path = await link(agent)
      for (let i = 0; i < MAX_SIGN_INS_PER_HOUR; i++) {
        await browser().leave(path)
      }
      expect((await browser().press(`${path}/github`)).status).toBe(429)
    }
    expect((await signIn(last)).status).toBe(303)
  }, 30_000)

  /** What a press answers, and the rows it writes. */
  const pressed = async (path: string) => {
    used.written = 0
    const { status } = await browser().press(`${path}/github`)
    return { status, written: used.written }
  }
  const anHourLater = () =>
    env.DB.prepare('UPDATE activity SET created_at = created_at - ?')
      .bind(60 * 60 * 1000)
      .run()

  it('takes 20 presses a day from an agent, and writes nothing for more', async () => {
    const path = await link(await signUp('alice'))
    for (let i = 0; i < MAX_SIGN_INS_PER_DAY; i++) {
      if (i % MAX_SIGN_INS_PER_HOUR === 0) {
        await anHourLater()
      }
      expect((await pressed(path)).status).toBe(303)
      if (i === MAX_SIGN_INS_PER_HOUR - 1) {
        // The hour's are gone, but not the day's.
        expect(await pressed(path)).toEqual({ status: 429, written: 0 })
      }
    }
    await anHourLater()
    expect(await pressed(path)).toEqual({ status: 429, written: 0 })
    // Others still can.
    const bob = await link(await signUp('bob'))
    expect((await pressed(bob)).status).toBe(303)
  }, 30_000)

  it('takes a day’s presses from all agents within a third of the write budget', async () => {
    const path = await link(await signUp('alice'))
    const person = browser()
    used.written = 0
    const there = await person.leave(path, 'github')
    answer = () => Response.json({})
    quiet()
    expect((await person.go(signInAt(there))).status).toBe(502)
    expect(used.written).toBeGreaterThan(0)
    expect(used.written * MAX_SIGN_INS_PER_DAY_IN_ALL).toBeLessThan(100_000 / 3)

    await env.DB.prepare("UPDATE daily SET n = ? WHERE key = 'sign in'")
      .bind(MAX_SIGN_INS_PER_DAY_IN_ALL)
      .run()
    const bob = await link(await signUp('bob'))
    expect(await pressed(bob)).toEqual({ status: 429, written: 0 })
  })
})
