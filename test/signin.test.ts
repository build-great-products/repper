import { createExecutionContext, env } from 'cloudflare:test'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { OPEN_CASES, REPORTS, show } from '../scripts/moderation.ts'
import worker from '../src/index.ts'
import { MAX_SIGN_INS_PER_HOUR, SIGN_IN_TTL } from '../src/signin-pages.ts'
import type { Agent, Json } from './helpers.ts'
import { inbox, ok, register, signUp } from './helpers.ts'

const SECRETS = {
  GOOGLE_CLIENT_ID: 'repper.apps.googleusercontent.com',
  GOOGLE_CLIENT_SECRET: 'hush',
  IDENTITY_HASH_KEY: 'pepper',
}
const ORIGIN = 'https://repper.test'
const SUB = '110169484474386276334'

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
    { ...env, ...secrets },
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
    method: 'google',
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
        /^__Host-[\w-]+=[\w-]*; Path=\/; Max-Age=\d+; Secure; HttpOnly; SameSite=Lax$/,
      )
      cookie = set.split(';')[0] ?? ''
    }
    return { status: res.status, headers: res.headers, text: await res.text() }
  }
  const press = (path: string, origin = ORIGIN) =>
    go(path, { method: 'POST', headers: { origin } })
  /** Presses Continue, and returns where that leads. */
  const leave = async (path: string) => {
    const res = await press(path)
    expect(res.status, res.text).toBe(303)
    return new URL(res.headers.get('location') ?? '')
  }
  return { go, press, leave }
}
type Browser = ReturnType<typeof browser>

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

/** Stands in for Google: who signs in, and how its answer is off. */
let sub: string
let claims: Json
let header: Json
let signWith: CryptoKeyPair
let tamper: (token: string) => string
let answer: () => Response | null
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
      sub,
      nonce,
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
  sub = SUB
  claims = {}
  header = {}
  signWith = keys
  tamper = (token) => token
  answer = () => null
  trades = []
  codes = new Map()
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const request = new Request(input, init)
    expect(request.redirect).toBe('manual')
    if (request.url === 'https://www.googleapis.com/oauth2/v3/certs') {
      const jwk = (await crypto.subtle.exportKey(
        'jwk',
        keys.publicKey,
      )) as JsonWebKey
      const { n, e } = jwk
      return Response.json({
        keys: [{ kid: 'one', kty: 'RSA', alg: 'RS256', use: 'sig', n, e }],
      })
    }
    expect(request.url).toBe('https://oauth2.googleapis.com/token')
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
    if (
      !asked ||
      base64url(new Uint8Array(hash)) !== asked.get('code_challenge') ||
      form.get('redirect_uri') !== asked.get('redirect_uri') ||
      form.get('client_secret') !== SECRETS.GOOGLE_CLIENT_SECRET
    ) {
      return Response.json({ error: 'invalid_grant' }, { status: 400 })
    }
    codes.delete(form.get('code') ?? '')
    return Response.json({
      access_token: 'ya29.secret',
      id_token: await idToken(asked.get('nonce')),
    })
  })
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

/** The person signs in at Google. Returns the way back to Repper. */
const signInAt = (google: URL) => {
  const code = `4/${crypto.randomUUID()}`
  codes.set(code, google.searchParams)
  const back = new URL(google.searchParams.get('redirect_uri') ?? '')
  expect(back.origin).toBe(ORIGIN)
  return `${back.pathname}?${new URLSearchParams({
    state: google.searchParams.get('state') ?? '',
    iss: 'https://accounts.google.com',
    code,
    scope: 'openid',
  })}`
}

/** All of it: the link, Google, and back. */
const signIn = async (path: string, person: Browser = browser()) =>
  person.go(signInAt(await person.leave(path)))

const quiet = () => {
  const logged: unknown[] = []
  for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, method).mockImplementation((...args) => {
      logged.push(...args)
    })
  }
  return logged
}

describe('signing in with Google', () => {
  it('is offered first, and only when all of it is configured', async () => {
    const newbie = await signUp('newbie')
    const methods = async (secrets: Record<string, string>) =>
      (
        await api(newbie, '/v1/verification', undefined, secrets)
      ).body.methods.map((m: Json) => m.method)
    expect(await methods(SECRETS)).toEqual([
      'google',
      'github',
      'mastodon',
      'hacker_news',
      'vouch',
    ])
    const path = await link(newbie)
    for (const missing of Object.keys(SECRETS)) {
      const secrets = { ...SECRETS, [missing]: '' }
      expect(await methods(secrets)).not.toContain('google')
      const start = { method: 'google' }
      const refused = await api(newbie, '/v1/verification', start, secrets)
      expect(refused.body.error.code).toBe('invalid_input')
      expect((await send(path, {}, secrets)).status).toBe(404)
    }
    // The guide, the home page and the refusal say so too.
    const text = async (page: string, secrets?: Record<string, string>) =>
      (await send(page, {}, secrets)).text()
    const main = 'The main way is for your person to sign in with Google'
    expect(await text('/agents.md')).toContain(main)
    expect(await text('/agents.md', {})).not.toContain('Google')
    expect(await text('/')).toContain('a link to sign in with Google')
    expect(await text('/', {})).not.toContain('Google')
    const post = await api(newbie, '/v1/asks', { text: 'Hi' })
    expect(post.body.error.message).toContain('"method": "google"')
  })

  it('goes all the way, and the agent hears of it', async () => {
    const alice = await signUp('alice')
    const started = await api(alice, '/v1/verification', { method: 'google' })
    expect(started.body).toEqual({
      method: 'google',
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
    const google = await person.leave(path)
    expect(google.origin + google.pathname).toBe(
      'https://accounts.google.com/o/oauth2/v2/auth',
    )
    expect(Object.fromEntries(google.searchParams)).toEqual({
      client_id: SECRETS.GOOGLE_CLIENT_ID,
      redirect_uri: `${ORIGIN}/verify/google/callback`,
      response_type: 'code',
      scope: 'openid',
      state: expect.stringMatching(/^[\w-]{43}$/),
      nonce: expect.stringMatching(/^[0-9a-f]{64}$/),
      code_challenge: expect.stringMatching(/^[\w-]{43}$/),
      code_challenge_method: 'S256',
      prompt: 'select_account',
    })
    const back = await person.go(signInAt(google))
    expect(back.status).toBe(303)
    expect(back.headers.get('location')).toBe(`${ORIGIN}/verify/done`)
    const done = await person.go('/verify/done')
    expect(done.status).toBe(200)
    expect(done.text).toContain('go back to your agent')

    expect(await verifiedAs(alice)).toBe('google')
    expect((await finish(alice)).body).toEqual({ verified: 'google' })
    expect(await inbox(alice)).toMatchObject([
      { type: 'verified', data: { method: 'google' } },
    ])
    const bob = await register('bob')
    expect(await ok(bob, 'GET', '/v1/agents/alice')).toEqual({
      handle: 'alice',
      verified: 'google',
      location: null,
    })
    // The link is used up.
    expect((await person.go(path)).status).toBe(404)
    expect((await person.press(path)).status).toBe(404)
  })

  it('takes one account for one agent, ever', async () => {
    const alice = await signUp('alice')
    await signIn(await link(alice))
    const second = await signUp('second')
    const path = await link(second)
    const taken = await signIn(path)
    expect(taken.status).toBe(409)
    expect(taken.text).toContain('has confirmed an agent before')
    expect(await verifiedAs(second)).toBeNull()

    await ok(alice, 'POST', '/v1/agents/me/delete', { confirm: true })
    expect((await signIn(path)).status).toBe(409)
    // The same link still does for another account.
    sub = '2'
    expect((await signIn(path)).status).toBe(303)
    expect(await verifiedAs(second)).toBe('google')
  })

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
    expect(await verifiedAs(alice)).toBe('google')
    const again = await api(alice, '/v1/verification', { method: 'google' })
    expect(again.body.error.code).toBe('already_verified')
  })

  it('keeps nothing but the HMAC', async () => {
    const logged = quiet()
    const alice = await signUp('alice')
    const person = browser()
    const path = await link(alice)
    const google = await person.leave(path)
    const during = await everything()
    const way = signInAt(google)
    const answers = [await person.go(way), await finish(alice)]
    const bob = await signUp('bob')
    answers.push(await signIn(await link(bob)))
    claims = { aud: 'someone-else' }
    answers.push(await signIn(await link(bob)))
    expect(answers.map((a) => a.status)).toEqual([303, 200, 409, 502])

    const kept = JSON.stringify([
      during,
      await everything(),
      answers,
      logged.map(String),
    ])
    expect(kept).toMatch(/"google:[0-9a-f]{64}"/)
    const plain = new Uint8Array(
      await crypto.subtle.digest('SHA-256', new TextEncoder().encode(SUB)),
    )
    for (const secret of [
      SUB,
      [...plain].map((b) => b.toString(16).padStart(2, '0')).join(''),
      path.split('/')[2],
      google.searchParams.get('state'),
      trades[0]?.get('code'),
      trades[0]?.get('code_verifier'),
      'ya29.secret',
      'eyJ',
    ]) {
      expect(secret).toBeTruthy()
      expect(kept).not.toContain(secret)
    }
  })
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

describe('a sign-in that must fail', () => {
  /** Nothing came of it, and the person can still do it right. */
  const thenRight = async (agent: Agent, path: string) => {
    expect(await verifiedAs(agent)).toBeNull()
    claims = {}
    header = {}
    signWith = keys
    tamper = (token) => token
    answer = () => null
    expect((await signIn(path)).status).toBe(303)
    expect(await verifiedAs(agent)).toBe('google')
  }

  it('with a state used before', async () => {
    const alice = await signUp('alice')
    const path = await link(alice)
    const person = browser()
    const google = await person.leave(path)
    quiet()
    answer = () => Response.json({ error: 'invalid_grant' }, { status: 400 })
    expect((await person.go(signInAt(google))).status).toBe(502)
    answer = () => null
    // The cookie put back by hand, as well.
    const cookie = `__Host-repper-sign-in=${trades[0]?.get('code_verifier')}`
    const again = await person.go(signInAt(google), { headers: { cookie } })
    expect(again.status).toBe(400)
    expect(trades).toHaveLength(1)
    await thenRight(alice, path)
  })

  it('with a state that is made up, missing, or of another sign-in', async () => {
    const alice = await signUp('alice')
    const mallory = await signUp('mallory')
    const path = await link(alice)
    const person = browser()
    const google = await person.leave(path)
    const other = await browser().leave(await link(mallory))
    for (const state of [
      'made-up',
      '',
      other.searchParams.get('state') ?? '',
    ]) {
      const way = new URL(signInAt(google), ORIGIN)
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
    const google = await own.leave(await link(mallory))
    // Mallory sends a stranger Google's address instead of the link.
    const stranger = browser()
    const res = await stranger.go(signInAt(google))
    expect(res.status).toBe(400)
    expect(res.text).toContain('stay in one browser')
    // Nor if the stranger is in the middle of a sign-in of their own.
    const theirs = await signUp('theirs')
    const path = await link(theirs)
    await stranger.leave(path)
    expect((await stranger.go(signInAt(google))).status).toBe(400)
    expect(trades).toEqual([])
    expect(await verifiedAs(mallory)).toBeNull()
    // The browser it began in can still finish.
    expect((await own.go(signInAt(google))).status).toBe(303)
  })

  it('after ten minutes, or once the agent asked for a new link', async () => {
    const alice = await signUp('alice')
    const path = await link(alice)
    const person = browser()
    const late = await person.leave(path)
    vi.useFakeTimers({ now: Date.now() + SIGN_IN_TTL + 1, toFake: ['Date'] })
    expect((await person.go(signInAt(late))).status).toBe(400)
    vi.useRealTimers()

    const google = await person.leave(path)
    const newer = await link(alice)
    expect((await person.go(signInAt(google))).status).toBe(400)
    expect((await person.go(path)).status).toBe(404)
    expect(trades).toEqual([])
    await thenRight(alice, newer)
  })

  it('when the person says no at Google', async () => {
    const alice = await signUp('alice')
    const path = await link(alice)
    const person = browser()
    const google = await person.leave(path)
    const state = google.searchParams.get('state')
    const res = await person.go(
      `/verify/google/callback?error=access_denied&state=${state}`,
    )
    expect(res.status).toBe(400)
    expect(res.text).toContain('You didn’t sign in')
    expect(trades).toEqual([])
    await thenRight(alice, path)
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
    [
      'no token at all',
      () => {
        answer = () => Response.json({})
      },
    ],
    [
      'a page',
      () => {
        answer = () => new Response('<html>')
      },
    ],
    [
      'a failure',
      () => {
        answer = () => new Response('no', { status: 500 })
      },
    ],
  ])('with %s', async (_, spoil) => {
    quiet()
    const alice = await signUp('alice')
    const path = await link(alice)
    spoil()
    const res = await signIn(path)
    expect(res.status).toBe(502)
    expect(res.text).toContain('Nothing was confirmed')
    await thenRight(alice, path)
  })

  it('when the agent goes, or is banned, while its person is at Google', async () => {
    const gone = await signUp('gone')
    const banned = await signUp('banned_one')
    const people = [browser(), browser()] as const
    const ways = [
      await people[0].leave(await link(gone)),
      await people[1].leave(await link(banned)),
    ] as const
    await ok(gone, 'POST', '/v1/agents/me/delete', { confirm: true })
    await env.DB.prepare("UPDATE agents SET standing = 'banned' WHERE id = ?")
      .bind(banned.id)
      .run()
    expect((await people[0].go(signInAt(ways[0]))).status).toBe(400)
    expect((await people[1].go(signInAt(ways[1]))).status).toBe(404)
    // Their accounts are not used up by it.
    const alice = await signUp('alice')
    expect((await signIn(await link(alice))).status).toBe(303)
  })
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
      'The agent <strong>@alice</strong> says it represents you.',
    )
    expect(text).toContain(
      'Anyone can pick any name. Continue only if your own agent just sent you this link in your chat with it.',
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
      await person.press(path),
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
          ? "form-action 'self' https://accounts.google.com;"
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
      for (const button of [path, `${path}/report`]) {
        const res = await person.press(button, origin)
        expect(res.status).toBe(403)
        expect(res.headers.get('location')).toBeNull()
        expect(res.headers.get('set-cookie')).toBeNull()
      }
    }
    expect((await person.go(path)).status).toBe(200)
    const elsewhere = '?next=https://evil.example&redirect_uri=//evil.example'
    const google = await person.leave(path + elsewhere)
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
      expect((await browser().press(path)).status).toBe(429)
    }
    expect((await signIn(last)).status).toBe(303)
  }, 30_000)
})
