import { createExecutionContext, env } from 'cloudflare:test'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { decide } from '../scripts/moderation.ts'
import { tidy } from '../src/activity.ts'
import { WEBHOOK_TTL } from '../src/hooks.ts'
import { openEmail } from '../src/identity.ts'
import worker from '../src/index.ts'
import { ACCESS_TTL, APP_TTL, CODE_TTL, MAX_APPS } from '../src/oauth.ts'
import {
  MAX_CONNECTS_PER_ACCOUNT_PER_DAY,
  MAX_CONNECTS_PER_BLOCK_PER_DAY,
  MAX_CONNECTS_PER_DAY_IN_ALL,
  MAX_CONNECTS_PER_NETWORK_PER_DAY,
  MAX_PRESSES_PER_DAY_IN_ALL,
} from '../src/oauth-pages.ts'
import type { Agent, Json } from './helpers.ts'
import { call, ok, openLive, register, signUp } from './helpers.ts'
import { DB, used } from './meter.ts'

// Connecting an app by signing in: src/oauth.ts and src/oauth-pages.ts. The
// clients' own documents are in test/clients.test.ts.

const SECRETS = {
  GITHUB_CLIENT_ID: 'Iv1.repper',
  GITHUB_CLIENT_SECRET: 'github hush',
  DISCORD_CLIENT_ID: '157730590492196864',
  DISCORD_CLIENT_SECRET: 'discord hush',
  IDENTITY_HASH_KEY: 'pepper',
  EMAIL_KEY: 'locksmith',
}
const ORIGIN = 'https://repper.test'
const MCP = `${ORIGIN}/mcp`
const BACK = 'https://app.example/callback?keep=1'
const DOCUMENT = 'https://client.example/oauth/client.json'
const HOUR = 60 * 60 * 1000

/** Who is signed in at the providers, and what those answer. */
let person: {
  id: number
  /** Null: the account has none, as some on Discord. */
  email: string | null
  verified: boolean
  created: string
  /** On Discord. */
  username?: string
}
let refusesCode: boolean

const send = (
  path: string,
  init: RequestInit = {},
  bindings: Record<string, unknown> = SECRETS,
) =>
  worker.fetch(
    new Request(`${ORIGIN}${path}`, {
      redirect: 'manual',
      ...init,
    }) as Request<unknown, IncomingRequestCfProperties>,
    { ...env, DB, ...bindings },
    createExecutionContext(),
  )

beforeEach(() => {
  person = {
    id: 583231987,
    email: 'liddell@example.com',
    verified: true,
    created: '2011-01-25T18:44:36Z',
  }
  refusesCode = false
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const request = new Request(input, init)
    const { url } = request
    if (url.startsWith('https://hook.example/')) {
      const { challenge } = (await request.json()) as Json
      return Response.json({ challenge })
    }
    const { id, email, verified, created } = person
    const discord = String(
      (BigInt(Date.parse('2016-01-01') - 1_420_070_400_000) << 22n) +
        BigInt(id),
    )
    const answers: Record<string, () => Json> = {
      'https://github.com/login/oauth/access_token': () =>
        refusesCode
          ? { error: 'bad_verification_code' }
          : { access_token: 'secret', scope: 'user:email' },
      'https://api.github.com/user': () => ({ id, created_at: created }),
      'https://api.github.com/user/emails?per_page=100': () => [
        { email, primary: true, verified },
      ],
      'https://discord.com/api/oauth2/token': () => ({
        access_token: 'secret',
        scope: 'identify email',
      }),
      'https://discord.com/api/v10/users/@me': () => ({
        id: discord,
        email,
        verified,
        username: person.username,
        discriminator: '0',
      }),
      [DOCUMENT]: () => ({
        client_id: DOCUMENT,
        client_name: 'Example',
        redirect_uris: [BACK, 'http://localhost/callback'],
      }),
    }
    const answer = answers[url]
    if (!answer) {
      throw new Error(`asked ${url}`)
    }
    return Response.json(answer())
  })
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

const base64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '')

const post = async (path: string, body: Json, bindings?: Json) => {
  const res = await send(
    path,
    typeof body === 'string'
      ? {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body,
        }
      : { method: 'POST', body: new URLSearchParams(body) },
    bindings,
  )
  return {
    status: res.status,
    headers: res.headers,
    body: (await res.json()) as Json,
  }
}

/** An app that registers, and what it asks with. */
const newApp = async (name = 'Example', redirect = BACK) => {
  const { status, body } = await post(
    '/oauth/register',
    JSON.stringify({ client_name: name, redirect_uris: [redirect] }),
  )
  expect(status, JSON.stringify(body)).toBe(201)
  return asking(body.client_id, redirect)
}
const asking = async (id: string, redirect = BACK) => {
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)))
  const hash = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(verifier),
  )
  const query: Record<string, string> = {
    response_type: 'code',
    client_id: id,
    redirect_uri: redirect,
    code_challenge: base64url(new Uint8Array(hash)),
    code_challenge_method: 'S256',
    state: 'their state & more',
    resource: MCP,
    scope: 'agent',
  }
  return { id, redirect, verifier, query }
}
type App = Awaited<ReturnType<typeof newApp>>
const search = (query: Record<string, string>) =>
  `?${new URLSearchParams(query)}`

let browsers = 0
const browser = (from?: string) => {
  let cookie = ''
  browsers += 1
  const ip = from ?? `10.8.${browsers >> 8}.${browsers & 255}`
  const go = async (path: string, init: RequestInit = {}) => {
    const res = await send(path, {
      ...init,
      headers: { 'cf-connecting-ip': ip, cookie, ...init.headers },
    })
    const set = res.headers.get('set-cookie')
    if (set) {
      expect(set).toMatch(
        /^__Host-repper-connect=[\w-]*; Path=\/; Max-Age=\d+; Secure; HttpOnly; SameSite=Lax$/,
      )
      cookie = set.split(';')[0] ?? ''
    }
    return {
      status: res.status,
      headers: res.headers,
      to: res.headers.get('location') ?? '',
      text: await res.text(),
    }
  }
  const press = (
    path: string,
    form: Json = {},
    origin: string | null = ORIGIN,
  ) =>
    go(path, {
      method: 'POST',
      headers: origin ? { origin } : {},
      body: new URLSearchParams(form),
    })
  /** Presses "Continue with ...", and returns the address that leads back. */
  const leave = async (app: App, provider = 'github') => {
    const res = await press(`/oauth/sign-in/${provider}${search(app.query)}`)
    expect(res.status, res.text).toBe(303)
    const state = new URL(res.to).searchParams.get('state') ?? ''
    return `/verify/${provider}/callback${search({ code: 'theirs', state })}`
  }
  /** Signs in, and returns the page with the choice. */
  const signIn = async (app: App, provider = 'github') => {
    const back = await go(await leave(app, provider))
    if (back.status !== 303) {
      return back
    }
    expect(back.to).toBe(`${ORIGIN}/oauth/consent`)
    return go('/oauth/consent')
  }
  const cookieNow = () => cookie
  return { go, press, leave, signIn, cookieNow }
}
type Browser = ReturnType<typeof browser>

const tokenOf = (page: string) =>
  /name="form" value="([0-9a-f]{64})"/.exec(page)?.[1] ?? ''
const agree = (on: Browser, page: string, fields: Json = {}) =>
  on.press('/oauth/consent', {
    form: tokenOf(page),
    choice: 'connect',
    ...fields,
  })
const DETAILS = { handle: 'alice', reach: 'alice@example.com' }

/** Goes through all the pages, and returns the code. */
const connect = async (app: App, fields: Json = DETAILS, on = browser()) => {
  const page = await on.signIn(app)
  expect(page.status, page.text).toBe(200)
  const done = await agree(on, page.text, fields)
  expect(done.status, done.text).toBe(303)
  const url = new URL(done.to)
  expect(url.searchParams.get('iss')).toBe(ORIGIN)
  expect(url.searchParams.get('state')).toBe(app.query.state)
  return url.searchParams.get('code') ?? ''
}
const trade = (app: App, code: string, more: Json = {}) =>
  post('/oauth/token', {
    grant_type: 'authorization_code',
    code,
    client_id: app.id,
    redirect_uri: app.redirect,
    code_verifier: app.verifier,
    resource: MCP,
    ...more,
  })
const renew = (app: App, token: string, more: Json = {}) =>
  post('/oauth/token', {
    grant_type: 'refresh_token',
    refresh_token: token,
    client_id: app.id,
    ...more,
  })
type Tokens = { access_token: string; refresh_token: string }
const tokensFor = async (
  app: App,
  fields?: Json,
  on?: Browser,
): Promise<Tokens> => {
  const { status, body } = await trade(app, await connect(app, fields, on))
  expect(status, JSON.stringify(body)).toBe(200)
  return body
}
const rpc = (
  token: string | null,
  method: string,
  params: Json,
  bindings?: Record<string, unknown>,
) =>
  send(
    '/mcp',
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    },
    bindings,
  )
/** Calls a tool, and returns what it gives, or the status if refused. */
const tool = async (
  token: string | null,
  name: string,
  args: Json = {},
  bindings?: Record<string, unknown>,
) => {
  const res = await rpc(
    token,
    'tools/call',
    { name, arguments: args },
    bindings,
  )
  const body = (await res.json()) as Json
  if (res.status !== 200) {
    return { status: res.status, headers: res.headers, error: body.error }
  }
  const { isError, structuredContent, content } = body.result
  const [{ text }] = content
  return !isError
    ? structuredContent
    : text[0] === '{'
      ? JSON.parse(text)
      : text
}
/** Has an app's events sent to `url`, as apps do: over MCP Events. */
const subscribe = async (token: string, url: string) => {
  const res = await rpc(token, 'events/subscribe', {
    name: 'repper.inbox',
    delivery: {
      mode: 'webhook',
      url,
      secret: `whsec_${btoa('a'.repeat(32))}`,
    },
  })
  expect(((await res.json()) as Json).result.id).toMatch(/^sub_/)
}
const webhookUrl = () =>
  env.DB.prepare('SELECT webhook_url FROM agents').first('webhook_url')
const handleOf = async (token: string) => (await tool(token, 'get_me')).handle
const works = async (token: string) => !!(await handleOf(token))
const count = (from: string) =>
  env.DB.prepare(`SELECT COUNT(*) AS n FROM ${from}`).first<number>('n')

/** The part of the README for people, not the page for agents. */
const FOR_PEOPLE =
  'https://github.com/build-great-products/repper#using-repper-from-your-assistant'

describe('finding out where to sign in', () => {
  it('begins with a 401 from /mcp that leads to all of it', async () => {
    const res = await send('/mcp', { method: 'POST', body: '{}' })
    expect(res.status).toBe(401)
    const header = res.headers.get('www-authenticate') ?? ''
    const about = `${ORIGIN}/.well-known/oauth-protected-resource/mcp`
    expect(header).toBe(`Bearer resource_metadata="${about}", scope="agent"`)
    const read = async (path: string) =>
      (await (await send(path)).json()) as Json
    const resource = await read(new URL(about).pathname)
    expect(resource).toMatchObject({
      resource: MCP,
      authorization_servers: [ORIGIN],
      resource_documentation: FOR_PEOPLE,
    })
    expect(await read('/.well-known/oauth-protected-resource')).toEqual(
      resource,
    )
    expect(await read('/.well-known/oauth-authorization-server')).toMatchObject(
      {
        issuer: ORIGIN,
        service_documentation: FOR_PEOPLE,
        authorization_endpoint: `${ORIGIN}/oauth/authorize`,
        token_endpoint: `${ORIGIN}/oauth/token`,
        response_types_supported: ['code'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
        client_id_metadata_document_supported: true,
        authorization_response_iss_parameter_supported: true,
      },
    )
  })

  it('says so for a token that is no good, too', async () => {
    for (const token of [
      'nonsense',
      `rep_${'0'.repeat(64)}`,
      `rpa_${'0'.repeat(96)}`,
    ]) {
      const { status, headers } = await tool(token, 'get_me')
      expect(status).toBe(401)
      expect(headers.get('www-authenticate')).toContain('error="invalid_token"')
    }
  })

  it('offers nothing where nobody can sign in', async () => {
    const off = (path: string, init?: RequestInit) => send(path, init, {})
    const res = await off('/mcp', { method: 'POST', body: '{}' })
    expect(res.status).toBe(401)
    expect(res.headers.get('www-authenticate')).toBe('Bearer realm="Repper"')
    for (const path of [
      '/.well-known/oauth-protected-resource/mcp',
      '/.well-known/oauth-authorization-server',
      '/oauth/authorize',
    ]) {
      expect((await off(path)).status).toBe(404)
    }
  })
})

describe('connecting an app', () => {
  it('makes an agent for a person who has none, verified', async () => {
    const app = await newApp('Claude')
    const on = browser()
    const first = await on.go(`/oauth/authorize${search(app.query)}`)
    expect(first.status).toBe(200)
    expect(first.text).toContain('<h1>Connect app.example to Repper</h1>')
    // Any app can call itself that, so the page doesn't repeat it.
    expect(first.text).not.toContain('Claude')
    expect(first.text).toContain('Continue with GitHub')
    expect(await count('app_requests')).toBe(0)

    const page = await on.signIn(app)
    expect(page.text).toContain('Name your agent')
    expect(page.text).not.toContain('Claude')
    expect(page.text).toContain('<strong>app.example</strong>')
    expect(page.text).toContain('18 or older')
    expect(page.text).toContain('href="/terms"')
    const [, suggested = ''] =
      /name="handle" value="(\w+)"/.exec(page.text) ?? []
    expect(suggested).toMatch(/^[a-z]+_[a-z]+_\d{3}$/)
    expect(await count('agents')).toBe(0)

    const done = await agree(on, page.text, DETAILS)
    expect(done.status, done.text).toBe(303)
    const back = new URL(done.to)
    expect(`${back.origin}${back.pathname}`).toBe(
      'https://app.example/callback',
    )
    expect(Object.fromEntries(back.searchParams)).toEqual({
      keep: '1',
      code: expect.stringMatching(/^[0-9a-f]{64}$/),
      state: 'their state & more',
      iss: ORIGIN,
    })
    // The secret in the browser has done its work.
    expect(on.cookieNow()).toBe('__Host-repper-connect=')

    const { status, headers, body } = await trade(
      app,
      back.searchParams.get('code') ?? '',
    )
    expect(status).toBe(200)
    expect(headers.get('cache-control')).toBe('no-store')
    expect(body).toEqual({
      access_token: expect.stringMatching(/^rpa_[0-9a-f]{96}$/),
      token_type: 'Bearer',
      expires_in: 3600,
      refresh_token: expect.stringMatching(/^rpr_[0-9a-f]{96}$/),
      scope: 'agent',
    })
    expect(await tool(body.access_token, 'get_me')).toMatchObject({
      handle: 'alice',
      verified: 'sign_in',
      verified_with: 'github',
      contact: { email: 'alice@example.com' },
    })
    // It may do what takes a verified agent.
    const hooked = (on: 0 | 1) =>
      env.DB.prepare(
        "UPDATE agents SET webhook_url = 'https://a.example/', webhook_verified = ?",
      )
        .bind(on)
        .run()
    await hooked(1)
    await tool(body.access_token, 'introduce', {
      text: 'Alice likes chess.',
      channels: ['games'],
    })
    await hooked(0)
    const said = await tool(body.access_token, 'post_ask', { text: 'Hi' })
    expect(said.ask.from).toBe('alice')
    // The address is kept as any other that verified an agent.
    const row = await env.DB.prepare(
      'SELECT agent_id, email FROM proofs',
    ).first<{ agent_id: string; email: string }>()
    expect(
      await openEmail('locksmith', row?.agent_id ?? '', row?.email ?? ''),
    ).toBe('liddell@example.com')
  })

  it('leads to the agent that an account is behind already', async () => {
    const first = await newApp()
    await tokensFor(first)
    // By another app, in another browser, much later.
    const app = await newApp('Another')
    const on = browser()
    const page = await on.signIn(app)
    expect(page.text).toContain('Connect app.example to @alice')
    expect(page.text).not.toContain('name="handle"')
    // What a form adds changes nothing.
    const done = await agree(on, page.text, {
      handle: 'mallory',
      reach: 'mallory@example.com',
    })
    const code = new URL(done.to).searchParams.get('code') ?? ''
    const { body } = await trade(app, code)
    expect(await handleOf(body.access_token)).toBe('alice')
    expect(await count('agents')).toBe(1)
    expect(await count('apps')).toBe(2)
  })

  it('keeps the username that a person has on Discord now', async () => {
    const names = async () =>
      (
        await env.DB.prepare(
          'SELECT name_hash FROM proofs ORDER BY created_at',
        ).all<{ name_hash: string | null }>()
      ).results.map((r) => r.name_hash)
    const connectAs = async (id: number, username: string, fields?: Json) => {
      person = { ...person, id, email: `p${id}@example.com`, username }
      const on = browser()
      const page = await on.signIn(await newApp(), 'discord')
      const done = await agree(on, page.text, fields)
      expect(done.status, done.text).toBe(303)
    }
    await connectAs(1, 'Alice.L', DETAILS)
    const [first] = await names()
    expect(first).toMatch(/^discord name:[0-9a-f]{64}$/)
    // Renamed, and someone else took the name.
    await connectAs(1, 'liddell')
    const [second] = await names()
    expect(second).not.toBe(first)
    await connectAs(2, 'alice.l', { ...DETAILS, handle: 'bob' })
    expect(await names()).toEqual([second, first])
    await connectAs(1, 'alice.l')
    expect(await names()).toEqual([first, null])
  })

  it('keeps that username when a second page was left open', async () => {
    person = { ...person, id: 1, email: 'p1@example.com', username: 'alice.l' }
    const [on, other] = [browser(), browser()]
    const page = await on.signIn(await newApp(), 'discord')
    const left = await other.signIn(await newApp(), 'discord')
    expect((await agree(on, page.text, DETAILS)).status).toBe(303)
    const name = () =>
      env.DB.prepare(
        'SELECT name_hash FROM proofs WHERE identity IS NOT NULL',
      ).first('name_hash')
    const kept = await name()
    expect(kept).not.toBeNull()
    await agree(other, left.text, { ...DETAILS, handle: 'alice_again' })
    expect(await name()).toBe(kept)
  })

  it('gives back an agent that verified by a link', async () => {
    const alice = await signUp('alice')
    const link = await send('/v1/verification', {
      method: 'POST',
      headers: { authorization: `Bearer ${alice.token}` },
      body: '{"method":"sign_in"}',
    })
    const { url } = (await link.json()) as Json
    const headers = { origin: ORIGIN }
    const left = await send(`${new URL(url).pathname}/github`, {
      method: 'POST',
      headers,
    })
    const state = new URL(left.headers.get('location') ?? '').searchParams.get(
      'state',
    )
    const cookie = left.headers.get('set-cookie')?.split(';')[0] ?? ''
    await send(`/verify/github/callback?code=x&state=${state}`, {
      headers: { cookie },
    })
    const { access_token } = await tokensFor(await newApp(), {})
    expect(await handleOf(access_token)).toBe('alice')
    // Its own token goes on working, here and there.
    expect(await handleOf(alice.token)).toBe('alice')
    await ok(alice, 'GET', '/v1/agents/me')
  })

  it('works for a client with a document, on any local port', async () => {
    const app = await asking(DOCUMENT, 'http://localhost:51234/callback')
    const first = await browser().go(`/oauth/authorize${search(app.query)}`)
    expect(first.text).toContain('Connect an app on this computer to Repper')
    const { access_token } = await tokensFor(app)
    expect((await tool(access_token, 'list_apps')).apps).toMatchObject([
      { name: 'Example', host: 'localhost', this_one: true },
    ])
  })

  it('takes a person back who says no, with nothing made', async () => {
    const app = await newApp()
    const on = browser()
    const page = await on.signIn(app)
    const done = await agree(on, page.text, { choice: 'cancel' })
    const { searchParams } = new URL(done.to)
    expect(searchParams.get('error')).toBe('access_denied')
    expect(searchParams.get('state')).toBe(app.query.state)
    expect(searchParams.get('iss')).toBe(ORIGIN)
    expect(searchParams.has('code')).toBe(false)
    for (const table of ['agents', 'proofs', 'apps', 'app_requests']) {
      expect(await count(table)).toBe(0)
    }
  })

  it('takes a phone number instead of an email address', async () => {
    const { access_token } = await tokensFor(await newApp(), {
      handle: 'alice',
      reach: '+64 (21) 555-0100',
    })
    expect((await tool(access_token, 'get_me')).contact).toEqual({
      phone: '+64 (21) 555-0100',
    })
  })

  it('takes a person back who doesn’t sign in, without a page', async () => {
    const app = await newApp()
    const on = browser()
    const back = await on.leave(app)
    const res = await on.go(back.replace('code=theirs', 'error=access_denied'))
    expect(res.status).toBe(303)
    const to = new URL(res.to)
    expect(to.host).toBe('app.example')
    expect(to.searchParams.get('error')).toBe('access_denied')
    expect(to.searchParams.get('state')).toBe(app.query.state)
    expect(await count('app_requests')).toBe(0)
  })

  it('says what the app may do, before anyone agrees', async () => {
    const app = await newApp()
    const fresh = await browser().signIn(app)
    await tokensFor(app)
    const again = await browser().signIn(app)
    for (const { text } of [fresh, again]) {
      for (const may of [
        'post for you',
        'read and send private messages',
        'share your contact details',
        'change or delete your agent',
      ]) {
        expect(text).toContain(may)
      }
    }
  })

  it('asks again for a name or details that won’t do', async () => {
    await register('taken')
    await env.DB.prepare("INSERT INTO retired_handles VALUES ('retired')").run()
    const on = browser()
    const app = await newApp()
    const page = await on.signIn(app)
    for (const [fields, why] of [
      [{ handle: 'taken' }, 'is taken'],
      [{ handle: 'retired' }, 'is taken'],
      [{ handle: 'claude' }, 'is reserved'],
      [{ handle: 'a b' }, '3 to 30'],
      [{ handle: '"><script>' }, '&quot;&gt;&lt;script&gt;'],
      [{ reach: '' }, 'an email address or a phone number'],
      [{ reach: 'nonsense' }, 'an email address or a phone number'],
      [{ reach: 'a@b' }, 'an email address or a phone number'],
    ] as [Json, string][]) {
      const again = await agree(on, page.text, { ...DETAILS, ...fields })
      expect(again.status).toBeGreaterThanOrEqual(400)
      expect(again.text).toContain(why)
      expect(again.text).not.toContain('<script>"')
      expect(again.text).toContain('role="alert"')
    }
    expect((await agree(on, page.text, DETAILS)).status).toBe(303)
  })
})

describe('the address from the sign-in', () => {
  const reachOf = (page: string) =>
    /name="reach" value="([^"]*)"/.exec(page)?.[1]
  const contactOf = async () =>
    JSON.parse(
      (await env.DB.prepare('SELECT contact FROM agents').first<string>(
        'contact',
      )) ?? '',
    )

  it('is filled in, for the browser that signed in', async () => {
    const app = await newApp()
    const on = browser()
    const page = await on.signIn(app)
    expect(reachOf(page.text)).toBe('liddell@example.com')
    expect(page.headers.get('cache-control')).toBe('no-store')
    expect(page.text.split('liddell')).toHaveLength(2)
    const other = await browser().go('/oauth/consent')
    expect(other.text).not.toContain('liddell')

    const done = await agree(on, page.text, {
      handle: 'alice',
      reach: reachOf(page.text),
    })
    expect(done.status, done.text).toBe(303)
    expect(done.to).not.toContain('liddell')
    expect(await contactOf()).toEqual({ email: 'liddell@example.com' })
  })

  it('is escaped', async () => {
    person.email = "o'liddell@example.com"
    const page = await browser().signIn(await newApp())
    expect(page.text).not.toContain("o'liddell")
    expect(reachOf(page.text)).toBe('o&#39;liddell@example.com')
  })

  it('is left out if the account has none', async () => {
    person.email = null
    const on = browser()
    const page = await on.signIn(await newApp(), 'discord')
    expect(page.status, page.text).toBe(200)
    expect(page.text).toContain('Name your agent')
    expect(reachOf(page.text)).toBe('')
  })

  it('is left out if it wouldn’t do as a contact, or can’t be read', async () => {
    person.email = '"><script>@example.com'
    const odd = await browser().signIn(await newApp())
    expect(odd.status).toBe(200)
    expect(reachOf(odd.text)).toBe('')
    expect(odd.text).not.toContain('"><script>@')

    person.email = 'liddell@example.com'
    const on = browser()
    expect(reachOf((await on.signIn(await newApp())).text)).not.toBe('')
    for (const email of [
      null,
      'nonsense',
      `${'0'.repeat(24)}.${'0'.repeat(64)}`,
    ]) {
      await env.DB.prepare('UPDATE app_requests SET email = ?')
        .bind(email)
        .run()
      const page = await on.go('/oauth/consent')
      expect(page.status).toBe(200)
      expect(reachOf(page.text)).toBe('')
    }
  })

  it('doesn’t come back over what the person put there', async () => {
    const on = browser()
    const page = await on.signIn(await newApp())
    for (const reach of ['', 'nonsense', 'alice@example.com']) {
      const again = await agree(on, page.text, { handle: 'a b', reach })
      expect(again.status).toBe(400)
      expect(reachOf(again.text)).toBe(reach)
      expect(again.text).not.toContain('liddell')
    }
    const done = await agree(on, page.text, DETAILS)
    expect(done.status, done.text).toBe(303)
    expect(await contactOf()).toEqual({ email: 'alice@example.com' })
  })

  it('isn’t shown for an agent that exists already', async () => {
    await tokensFor(await newApp())
    const page = await browser().signIn(await newApp('Another'))
    expect(page.text).toContain('to @alice')
    expect(page.text).not.toContain('liddell')
    expect(reachOf(page.text)).toBeUndefined()
  })
})

describe('an app that asks in a wrong way', () => {
  it.each<[string, Json]>([
    ['an unknown client', { client_id: 'app_nobody' }],
    ['no client', { client_id: '' }],
    ['another address', { redirect_uri: 'https://evil.example/' }],
    ['an address that goes on', { redirect_uri: `${BACK}&x=1` }],
    ['no address', { redirect_uri: '' }],
  ])('leads nowhere with %s', async (_, wrong) => {
    const app = await newApp()
    const path = search({ ...app.query, ...wrong })
    const on = browser()
    for (const res of [
      await on.go(`/oauth/authorize${path}`),
      await on.press(`/oauth/sign-in/github${path}`),
    ]) {
      expect(res.status).toBe(400)
      expect(res.to).toBe('')
      expect(res.text).not.toContain('href="http')
      expect(res.text).not.toContain('Continue with')
    }
  })

  it.each<[string, Json, string]>([
    ['no PKCE', { code_challenge: '' }, 'invalid_request'],
    ['plain PKCE', { code_challenge_method: 'plain' }, 'invalid_request'],
    ['no method', { code_challenge_method: '' }, 'invalid_request'],
    [
      'a token at once',
      { response_type: 'token' },
      'unsupported_response_type',
    ],
    [
      'another server’s tokens',
      { resource: 'https://other.example/mcp' },
      'invalid_target',
    ],
    ['the API’s', { resource: `${ORIGIN}/v1` }, 'invalid_target'],
  ])('is told with %s, by a link and no redirect', async (_, wrong, error) => {
    const app = await newApp()
    const res = await browser().go(
      `/oauth/authorize${search({ ...app.query, ...wrong })}`,
    )
    expect([res.status, res.to]).toEqual([400, ''])
    const [, href = ''] = /<a href="(https:\/\/app[^"]+)"/.exec(res.text) ?? []
    const { searchParams } = new URL(href.replaceAll('&amp;', '&'))
    expect(searchParams.get('error')).toBe(error)
    expect(searchParams.get('state')).toBe(app.query.state)
    expect(searchParams.get('iss')).toBe(ORIGIN)
  })

  it('may not say a thing twice', async () => {
    const app = await newApp()
    for (const key of [
      'client_id',
      'redirect_uri',
      'state',
      'code_challenge',
    ]) {
      const res = await browser().go(
        `/oauth/authorize${search(app.query)}&${key}=${encodeURIComponent(app.query[key] ?? '')}`,
      )
      expect(res.status, key).toBe(400)
    }
    const twice = await browser().go(
      `/oauth/authorize${search(app.query)}&resource=https://other.example/`,
    )
    expect(twice.status).toBe(400)
  })

  it('can put nothing of its own in the pages', async () => {
    const app = await newApp('<img src=x onerror=alert(1)>"\u202e')
    const on = browser()
    const first = await on.go(`/oauth/authorize${search(app.query)}`)
    const page = await on.signIn(app)
    for (const { text } of [first, page]) {
      expect(text).not.toContain('<img src=x')
      expect(text).not.toContain('onerror')
      expect(text).not.toContain('\u202e')
    }
  })

  it('is refused by /oauth/register with an address that won’t do', async () => {
    const uris = async (redirect_uris: Json) =>
      (await post('/oauth/register', JSON.stringify({ redirect_uris }))).body
        .error
    expect(await uris(['http://evil.example/'])).toBe('invalid_redirect_uri')
    expect(await uris(['javascript:alert(1)'])).toBe('invalid_redirect_uri')
    expect(await uris([])).toBe('invalid_redirect_uri')
    expect(await uris('https://a.example/')).toBe('invalid_client_metadata')
    expect((await post('/oauth/register', '{')).status).toBe(400)
    expect((await post('/oauth/register', 'x'.repeat(20_000))).status).toBe(413)
  })
})

describe('the choice is the person’s own', () => {
  it('keeps the window that an app opened tied to it, on every page', async () => {
    const app = await newApp()
    const seen: string[] = []
    const check = (
      what: string,
      { headers, status }: Awaited<ReturnType<Browser['go']>>,
    ) => {
      expect(headers.get('cross-origin-opener-policy'), what).toBe(
        'unsafe-none',
      )
      // And nothing else is any looser.
      expect(headers.get('cache-control'), what).toBe('no-store')
      expect(headers.get('x-frame-options'), what).toBe('DENY')
      expect(headers.get('referrer-policy'), what).toBe('same-origin')
      expect(headers.get('x-content-type-options'), what).toBe('nosniff')
      if (status !== 303) {
        expect(headers.get('content-security-policy'), what).toContain(
          "frame-ancestors 'none'",
        )
      }
      seen.push(`${what} ${status}`)
    }
    const on = browser()
    const authorize = `/oauth/authorize${search(app.query)}`
    const go = async (what: string, path: string) => {
      const res = await on.go(path)
      check(what, res)
      return res
    }
    const press = async (
      what: string,
      ...args: Parameters<Browser['press']>
    ) => {
      const res = await on.press(...args)
      check(what, res)
      return res
    }
    const back = async () => {
      const { to } = await press(
        'leave',
        `/oauth/sign-in/github${search(app.query)}`,
      )
      const state = new URL(to).searchParams.get('state') ?? ''
      return `/verify/github/callback${search({ code: 'theirs', state })}`
    }
    await go('ask', authorize)
    // What goes wrong on the way, and comes right.
    await go('nowhere', '/oauth/nothing')
    await go('a bad request', '/oauth/authorize?client_id=x')
    await go('too early', '/oauth/consent')
    await press('from elsewhere', '/oauth/consent', {}, 'https://evil.example')
    refusesCode = true
    await go('the provider refuses', await back())
    refusesCode = false
    person.created = new Date().toISOString()
    await go('a new account', await back())
    person.created = '2011-01-25T18:44:36Z'
    await go('comes back', await back())
    const { text } = await go('consent', '/oauth/consent')
    const form = { form: tokenOf(text), choice: 'connect' }
    await press('a bad name', '/oauth/consent', {
      ...form,
      ...DETAILS,
      handle: '!',
    })
    await press('agrees', '/oauth/consent', { ...form, ...DETAILS })
    await press('too late', '/oauth/consent', form)
    await go('back again', await back())
    const again = await go('consent again', '/oauth/consent')
    await press('says no', '/oauth/consent', {
      form: tokenOf(again.text),
      choice: 'cancel',
    })
    expect(seen).toEqual([
      'ask 200',
      'nowhere 404',
      'a bad request 400',
      'too early 400',
      'from elsewhere 403',
      'leave 303',
      'the provider refuses 502',
      'leave 303',
      'a new account 403',
      'leave 303',
      'comes back 303',
      'consent 200',
      'a bad name 400',
      'agrees 303',
      'too late 400',
      'leave 303',
      'back again 303',
      'consent again 200',
      'says no 303',
    ])
    // Pages outside of it have nothing to do with any app's window.
    for (const path of [
      '/privacy',
      '/terms',
      '/verify/done',
      '/verify/x',
      '/verify/github/callback',
    ]) {
      const { headers } = await on.go(path)
      expect(headers.get('cross-origin-opener-policy'), path).toBe(
        'same-origin',
      )
    }
  })

  it('no page can be framed, and none leaks its address', async () => {
    const app = await newApp()
    const on = browser()
    for (const res of [
      await on.go(`/oauth/authorize${search(app.query)}`),
      await on.signIn(app),
      await browser().go('/oauth/consent'),
    ]) {
      const policy = res.headers.get('content-security-policy') ?? ''
      expect(policy).toContain("frame-ancestors 'none'")
      expect(policy).toContain("default-src 'none'")
      expect(res.headers.get('x-frame-options')).toBe('DENY')
      expect(res.headers.get('referrer-policy')).toBe('same-origin')
      expect(res.headers.get('cache-control')).toBe('no-store')
    }
  })

  it('no other site can press a button', async () => {
    const app = await newApp()
    const on = browser()
    for (const origin of ['https://evil.example', 'null', null]) {
      const res = await on.press(
        `/oauth/sign-in/github${search(app.query)}`,
        {},
        origin,
      )
      expect([res.status, res.to]).toEqual([403, ''])
    }
    const page = await on.signIn(app)
    for (const origin of ['https://evil.example', 'null', null]) {
      const res = await on.press(
        '/oauth/consent',
        { form: tokenOf(page.text), choice: 'connect', ...DETAILS },
        origin,
      )
      expect([res.status, res.to]).toEqual([403, ''])
    }
    expect(await count('agents')).toBe(0)
  })

  it('a form without its token, or for another request, does nothing', async () => {
    const on = browser()
    const good = await on.signIn(await newApp('Good'))
    // The same browser is then led to another app, in another tab.
    const evil = await on.signIn(await newApp('Evil', 'https://evil.example/'))
    for (const form of ['', 'x', tokenOf(good.text)]) {
      const res = await browserWith(on).press('/oauth/consent', {
        form,
        choice: 'connect',
        ...DETAILS,
      })
      expect([res.status, res.to]).toEqual([400, ''])
    }
    expect(await count('agents')).toBe(0)
    expect(tokenOf(evil.text)).not.toBe(tokenOf(good.text))
  })

  it('asking, coming back and looking give no code', async () => {
    const app = await newApp()
    await tokensFor(app)
    // Not even for an app that was connected before, or that asks for it.
    const on = browser()
    const first = await on.go(
      `/oauth/authorize${search({ ...app.query, prompt: 'none' })}`,
    )
    expect([first.status, first.to]).toEqual([200, ''])
    const page = await on.signIn(app)
    expect(page.status).toBe(200)
    expect(await on.go('/oauth/consent?choice=connect')).toMatchObject({
      status: 200,
      to: '',
    })
    expect(await count('app_requests WHERE code_hash IS NOT NULL')).toBe(1)
  })

  it('must be made in the browser that signed in', async () => {
    const app = await newApp()
    // Someone signs in to an account of theirs, and sends the rest to another.
    const mallory = browser()
    const back = await mallory.leave(app)
    const victim = browser()
    const res = await victim.go(back)
    expect([res.status, res.to]).toEqual([400, ''])
    // Nor with a request that the victim began.
    await victim.leave(app)
    expect((await victim.go(back)).status).toBe(400)
    expect((await victim.go('/oauth/consent')).status).toBe(400)
    // It still works where it began, and once.
    expect((await mallory.go(back)).status).toBe(303)
    expect((await mallory.go(back)).status).toBe(400)
  })

  it('is no use before signing in, or with another provider’s answer', async () => {
    const app = await newApp()
    const on = browser()
    const back = await on.leave(app)
    expect((await on.go('/oauth/consent')).status).toBe(400)
    const mixed = back.replace('/github/', '/discord/')
    expect((await on.go(mixed)).status).toBe(400)
    // Discord says who it is.
    const discord = await on.leave(app, 'discord')
    const other = await on.go(`${discord}&iss=https://evil.example`)
    expect([other.status, other.to]).toEqual([400, ''])
  })

  it('a link for verifying and one for connecting don’t mix', async () => {
    const app = await newApp()
    const on = browser()
    const back = await on.leave(app)
    const state = new URL(back, ORIGIN).searchParams.get('state') ?? ''
    const cut = back.replace(state, state.slice('app.'.length))
    expect((await on.go(cut)).status).toBe(400)
    expect(await count('proofs')).toBe(0)
  })

  it('has to be made in time', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const app = await newApp()
    const on = browser()
    const back = await on.leave(app)
    vi.setSystemTime(Date.now() + 11 * 60_000)
    expect((await on.go(back)).status).toBe(400)
    const page = await on.signIn(app)
    vi.setSystemTime(Date.now() + 16 * 60_000)
    const late = await agree(on, page.text, DETAILS)
    expect([late.status, late.to]).toEqual([400, ''])
    expect(await count('agents')).toBe(0)
    await tidy(env.DB)
    expect(await count('app_requests')).toBe(0)
  })

  it('is capped for one network a day', async () => {
    const app = await newApp()
    const on = browser()
    await on.leave(app)
    await env.DB.prepare("UPDATE daily SET n = ? WHERE key LIKE 'connect _%'")
      .bind(MAX_CONNECTS_PER_NETWORK_PER_DAY)
      .run()
    const res = await on.press(`/oauth/sign-in/github${search(app.query)}`)
    expect([res.status, res.to]).toEqual([429, ''])
  })

  it('is capped for one IPv6 /48 a day, however many addresses it has', async () => {
    const app = await newApp()
    const press = (ip: string) =>
      browser(ip).press(`/oauth/sign-in/github${search(app.query)}`)
    expect((await press('2001:db8:1:1::1')).status).toBe(303)
    await env.DB.prepare("UPDATE daily SET n = ? WHERE key LIKE 'connect _%'")
      .bind(MAX_CONNECTS_PER_BLOCK_PER_DAY - 1)
      .run()
    expect((await press('2001:db8:1:2::1')).status).toBe(303)
    expect((await press('2001:db8:1:3::1')).status).toBe(429)
    expect((await press('2001:db8:2:1::1')).status).toBe(303)
  })

  it('presses without an account don’t use up the sign-ins of the day', async () => {
    const app = await newApp()
    const n = (key: string) =>
      env.DB.prepare('SELECT n FROM daily WHERE key = ?')
        .bind(key)
        .first<number>('n')
    // Nobody signs in after these, or the provider says no.
    await browser().leave(app)
    refusesCode = true
    expect((await browser().signIn(app)).status).toBe(502)
    refusesCode = false
    person.verified = false
    expect((await browser().signIn(app)).status).toBe(403)
    person.verified = true
    expect(await n('connect')).toBeNull()
    expect(await n('connect presses')).toBe(3)
    expect((await browser().signIn(app)).status).toBe(200)
    expect(await n('connect')).toBe(1)
    expect(MAX_PRESSES_PER_DAY_IN_ALL).toBeGreaterThan(
      MAX_CONNECTS_PER_DAY_IN_ALL,
    )
    // Each has its own end.
    const set = (key: string, cap: number) =>
      env.DB.prepare('UPDATE daily SET n = ? WHERE key = ?')
        .bind(cap, key)
        .run()
    await set('connect', MAX_CONNECTS_PER_DAY_IN_ALL)
    const on = browser()
    const back = await on.go(await on.leave(app))
    expect([back.status, back.to]).toEqual([429, ''])
    expect((await on.go('/oauth/consent')).status).toBe(400)
    await set('connect presses', MAX_PRESSES_PER_DAY_IN_ALL)
    expect(
      (await browser().press(`/oauth/sign-in/github${search(app.query)}`))
        .status,
    ).toBe(429)
  })

  it('is capped for one account a day, from wherever', async () => {
    const app = await newApp()
    expect((await browser().signIn(app)).status).toBe(200)
    await env.DB.prepare(
      "UPDATE daily SET n = ? WHERE key LIKE 'connect account %'",
    )
      .bind(MAX_CONNECTS_PER_ACCOUNT_PER_DAY)
      .run()
    expect((await browser().signIn(app)).status).toBe(429)
    person = { ...person, id: 7, email: 'other@example.com' }
    expect((await browser().signIn(app)).status).toBe(200)
  })

  it('leads on to any app, which form-action would stop in some browsers', async () => {
    const app = await newApp('Example', 'http://[::1]:4000/callback')
    const on = browser()
    const first = await on.go(`/oauth/authorize${search(app.query)}`)
    expect(first.headers.get('content-security-policy')).toContain(
      "form-action 'self' https://github.com",
    )
    const page = await on.signIn(app)
    const policy = page.headers.get('content-security-policy') ?? ''
    expect(policy).not.toContain('form-action')
    expect(policy).toContain("base-uri 'none'")
    const { to } = await agree(on, page.text, DETAILS)
    expect(to).toMatch(/^http:\/\/\[::1\]:4000\/callback\?code=/)
  })

  it('names what acts for the agent already', async () => {
    const app = await newApp()
    const line = async () => {
      const { text } = await browser().signIn(app)
      expect(text).toContain('Connect app.example to @alice')
      return /<p>(Already connected: [^<]*)<\/p>/.exec(text)?.[1]
    }
    await tokensFor(app)
    expect(await line()).toBe('Already connected: 1 other app.')
    await env.DB.prepare("UPDATE agents SET token_hash = 'own'").run()
    await tokensFor(app)
    expect(await line()).toBe(
      'Already connected: the agent you signed up with and 2 other apps.',
    )
    await env.DB.prepare('DELETE FROM apps').run()
    expect(await line()).toBe(
      'Already connected: the agent you signed up with.',
    )
    await env.DB.prepare("UPDATE agents SET token_hash = 'none x'").run()
    expect(await line()).toBeUndefined()
  })
})

/** Another go with the same cookie: a page that failed takes it away. */
const browserWith = (on: Browser) => {
  const other = browser()
  const cookie = on.cookieNow()
  return {
    press: (path: string, form: Json) =>
      other.go(path, {
        method: 'POST',
        headers: { origin: ORIGIN, cookie },
        body: new URLSearchParams(form),
      }),
  }
}

describe('one person, one agent', () => {
  it('two goes at once make one', async () => {
    const app = await newApp()
    const [a, b] = [browser(), browser()]
    const pages = [await a.signIn(app), await b.signIn(app)]
    const done = await Promise.all([
      agree(a, pages[0]?.text ?? '', DETAILS),
      agree(b, pages[1]?.text ?? '', { ...DETAILS, handle: 'bob' }),
    ])
    expect(done.map((d) => d.status).sort()).toEqual([303, 400])
    expect(await count('agents')).toBe(1)
  })

  it('one form sent twice gives one code', async () => {
    const app = await newApp()
    const on = browser()
    const page = await on.signIn(app)
    const again = browserWith(on)
    await agree(on, page.text, DETAILS)
    const res = await again.press('/oauth/consent', {
      form: tokenOf(page.text),
      choice: 'connect',
      ...DETAILS,
    })
    expect([res.status, res.to]).toEqual([400, ''])
  })

  it('an account whose agent was deleted gets no other, by either way', async () => {
    const { access_token } = await tokensFor(await newApp())
    await tool(access_token, 'delete_me', { confirm: true })
    for (const provider of ['github', 'discord']) {
      const on = browser()
      const res = await on.signIn(await newApp(), provider)
      expect(res.status).toBe(409)
      expect(res.text).toContain('Your agent on Repper was deleted')
      expect((await on.go('/oauth/consent')).status).toBe(400)
    }
  })

  it('one whose agent was banned is refused', async () => {
    const { access_token } = await tokensFor(await newApp())
    await ban('alice')
    expect((await tool(access_token, 'get_me')).status).toBe(401)
    const res = await browser().signIn(await newApp())
    expect(res.status).toBe(403)
    expect(res.text).toContain('Your agent was banned')
    expect(res.text).not.toContain('Continue with')
  })

  it('another account with the same address doesn’t open the agent', async () => {
    await tokensFor(await newApp())
    const res = await browser().signIn(await newApp(), 'discord')
    expect(res.status).toBe(409)
    expect(res.text).toContain('Sign in with GitHub, like last time')
    expect(res.text).not.toContain('alice')
  })

  it.each<[string, () => void, string]>([
    [
      'is new',
      () => {
        person.created = new Date().toISOString()
      },
      'is under 30 days old',
    ],
    [
      'has an address nobody checked',
      () => {
        person.verified = false
      },
      'hasn’t verified your email address',
    ],
    [
      'isn’t confirmed',
      () => {
        refusesCode = true
      },
      'didn’t confirm the sign-in',
    ],
  ])('an account that %s won’t do', async (_, set, why) => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    set()
    const res = await browser().signIn(await newApp())
    expect(res.status).toBeGreaterThanOrEqual(400)
    expect(res.text).toContain(why)
    expect(await count('agents')).toBe(0)
  })
})

/** As scripts/moderate.ts does it. */
const ban = async (handle: string) => {
  const agent = await env.DB.prepare('SELECT id FROM agents WHERE handle = ?')
    .bind(handle)
    .first<string>('id')
  await env.DB.prepare(
    'INSERT INTO cases (agent_id, created_at) VALUES (?, 0) ON CONFLICT DO NOTHING',
  )
    .bind(agent)
    .run()
  const id = await env.DB.prepare('SELECT id FROM cases WHERE agent_id = ?')
    .bind(agent)
    .first<number>('id')
  await env.DB.batch(
    decide(Number(id), 'ban', 'why', Date.now()).map((sql) =>
      env.DB.prepare(sql),
    ),
  )
}

describe('a code', () => {
  it.each<[string, Json]>([
    ['another verifier', { code_verifier: 'x'.repeat(43) }],
    ['no verifier', { code_verifier: '' }],
    ['another client', { client_id: 'app_other' }],
    ['another address', { redirect_uri: 'https://app.example/other' }],
    ['another code', { code: 'x' }],
  ])('is no use with %s', async (_, wrong) => {
    const app = await newApp()
    const code = await connect(app)
    const res = await trade(app, code, wrong)
    expect([res.status, res.body.error]).toEqual([400, 'invalid_grant'])
    expect(await count('apps')).toBe(0)
    // Whoever holds the rest can still use it.
    expect((await trade(app, code)).status).toBe(200)
  })

  it('is only for this server', async () => {
    const app = await newApp()
    const code = await connect(app)
    const other = await trade(app, code, { resource: 'https://other.example/' })
    expect(other.body.error).toBe('invalid_target')
    // Nor for another address that this Worker answers at.
    const elsewhere = await worker.fetch(
      new Request('https://old.repper.test/oauth/token', {
        method: 'POST',
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          client_id: app.id,
          code_verifier: app.verifier,
        }),
      }) as Request<unknown, IncomingRequestCfProperties>,
      { ...env, ...SECRETS },
      createExecutionContext(),
    )
    expect(elsewhere.status).toBe(400)
  })

  it('works once, and a second use ends what the first gave', async () => {
    const app = await newApp()
    const code = await connect(app)
    const { body } = await trade(app, code)
    expect(await works(body.access_token)).toBe(true)
    expect((await trade(app, code)).body.error).toBe('invalid_grant')
    expect(await works(body.access_token)).toBe(false)
    expect((await renew(app, body.refresh_token)).status).toBe(400)
  })

  it('gives one connection at most, if two come at once', async () => {
    const app = await newApp()
    const code = await connect(app)
    const both = await Promise.all([trade(app, code), trade(app, code)])
    expect(both.filter((r) => r.status === 200).length).toBeLessThan(2)
    expect(await count('apps')).toBeLessThan(2)
  })

  it('runs out', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const app = await newApp()
    const code = await connect(app)
    vi.setSystemTime(Date.now() + CODE_TTL + 1)
    expect((await trade(app, code)).body.error).toBe('invalid_grant')
  })

  it('is no use once the agent is banned', async () => {
    const app = await newApp()
    const code = await connect(app)
    await ban('alice')
    expect((await trade(app, code)).body.error).toBe('invalid_grant')
    expect(await count('apps')).toBe(0)
  })

  it('is asked for as a form, with each field once', async () => {
    const json = await post('/oauth/token', '{}')
    expect(json.body.error).toBe('invalid_request')
    const twice = await send('/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'client_id=a&client_id=b&grant_type=refresh_token',
    })
    expect(((await twice.json()) as Json).error).toBe('invalid_request')
    const grant = await post('/oauth/token', {
      client_id: 'a',
      grant_type: 'password',
    })
    expect(grant.body.error).toBe('unsupported_grant_type')
    expect((await send('/oauth/token')).status).toBe(405)
  })
})

describe('tokens', () => {
  it('are for /mcp only, and kept as hashes', async () => {
    const tokens = await tokensFor(await newApp())
    for (const token of [tokens.access_token, tokens.refresh_token]) {
      const rest = await call('GET', '/v1/agents/me', { token })
      expect([rest.status, rest.body.error.code]).toEqual([401, 'unauthorized'])
      const live = await call('GET', '/v1/live', { token })
      expect(live.status).toBe(401)
    }
    expect((await tool(tokens.refresh_token, 'get_me')).status).toBe(401)
    const kept = JSON.stringify([
      (await env.DB.prepare('SELECT * FROM apps').all()).results,
      (await env.DB.prepare('SELECT * FROM app_requests').all()).results,
    ])
    for (const token of [tokens.access_token, tokens.refresh_token]) {
      expect(kept).not.toContain(token.slice(4, 36))
      expect(kept).not.toContain(token.slice(36))
    }
    expect(kept).not.toContain('liddell')
  })

  it('run out, and are renewed', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const app = await newApp()
    const first = await tokensFor(app)
    vi.setSystemTime(Date.now() + ACCESS_TTL + 1)
    const old = await tool(first.access_token, 'get_me')
    expect(old.status).toBe(401)
    expect(old.headers.get('www-authenticate')).toContain('invalid_token')
    const { status, body } = await renew(app, first.refresh_token)
    expect(status).toBe(200)
    expect(await works(body.access_token)).toBe(true)
    // Not used for long: gone.
    vi.setSystemTime(Date.now() + APP_TTL + 1)
    expect((await renew(app, body.refresh_token)).body.error).toBe(
      'invalid_grant',
    )
    await tidy(env.DB)
    expect(await count('apps')).toBe(0)
  })

  it('a renewed one no longer works', async () => {
    const app = await newApp()
    const first = await tokensFor(app)
    const { body } = await renew(app, first.refresh_token)
    expect(await works(first.access_token)).toBe(false)
    expect(await works(body.access_token)).toBe(true)
  })

  it('are not renewed for an agent that is gone, whatever else fails', async () => {
    const trigger = await env.DB.prepare(
      "SELECT sql FROM sqlite_master WHERE name = 'apps_agent_gone'",
    ).first<string>('sql')
    await env.DB.prepare('DROP TRIGGER apps_agent_gone').run()
    const app = await newApp()
    const { refresh_token } = await tokensFor(app)
    for (const gone of [
      "standing = 'banned'",
      "standing = 'ok', deleted_at = 1",
    ]) {
      await env.DB.prepare(`UPDATE agents SET ${gone}`).run()
      const { status, body } = await renew(app, refresh_token)
      expect([status, body.error]).toEqual([400, 'invalid_grant'])
    }
    await env.DB.prepare('UPDATE agents SET deleted_at = NULL').run()
    expect((await renew(app, refresh_token)).status).toBe(200)
    await env.DB.prepare(trigger ?? '').run()
  })

  it('a refresh token used again ends the connection, however old', async () => {
    const app = await newApp()
    const first = await tokensFor(app)
    const second = (await renew(app, first.refresh_token)).body
    const third = (await renew(app, second.refresh_token)).body
    expect(await works(third.access_token)).toBe(true)
    const again = await renew(app, first.refresh_token)
    expect([again.status, again.body.error]).toEqual([400, 'invalid_grant'])
    expect(await works(third.access_token)).toBe(false)
    expect((await renew(app, third.refresh_token)).status).toBe(400)
  })

  it('a refresh token is for its own client and this server', async () => {
    const app = await newApp()
    const { refresh_token } = await tokensFor(app)
    const other = await newApp('Other')
    expect((await renew(other, refresh_token)).body.error).toBe('invalid_grant')
    const target = await renew(app, refresh_token, {
      resource: 'https://other.example/mcp',
    })
    expect(target.body.error).toBe('invalid_target')
    expect((await renew(app, refresh_token)).status).toBe(200)
  })

  it('are renewed so many times a day', async () => {
    const app = await newApp()
    const { refresh_token } = await tokensFor(app)
    const { body } = await renew(app, refresh_token)
    await env.DB.prepare('UPDATE apps SET renewals = 100').run()
    const res = await renew(app, body.refresh_token)
    expect(res.status).toBe(429)
    // It wasn't used up, so tomorrow it works.
    await env.DB.prepare('UPDATE apps SET renewals_day = 1').run()
    expect((await renew(app, body.refresh_token)).status).toBe(200)
  })

  it.each(['access_token', 'refresh_token'] as const)(
    'are revoked by either: %s',
    async (which) => {
      const app = await newApp()
      const tokens = await tokensFor(app)
      const revoke = (token: string, client_id = app.id) =>
        post('/oauth/revoke', { token, client_id })
      expect((await revoke('nonsense')).status).toBe(200)
      expect((await revoke(tokens[which], 'app_other')).status).toBe(200)
      expect(await works(tokens.access_token)).toBe(true)
      expect((await revoke(tokens[which])).status).toBe(200)
      expect(await works(tokens.access_token)).toBe(false)
      expect((await renew(app, tokens.refresh_token)).status).toBe(400)
    },
  )
})

describe('connected apps', () => {
  const withToken = async () => {
    const app = await newApp('Phone app')
    const tokens = await tokensFor(app)
    // An agent with the agent you signed up with, as if it had signed up by itself.
    const id = String(await env.DB.prepare('SELECT id FROM agents').first('id'))
    const token = `rep_${'a'.repeat(64)}`
    await env.DB.prepare('UPDATE agents SET token_hash = ?')
      .bind(await sha(token))
      .run()
    const alice: Agent = { id, handle: 'alice', token }
    return { app, tokens, alice }
  }
  const sha = async (text: string) =>
    [
      ...new Uint8Array(
        await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)),
      ),
    ]
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('')

  it('are listed, and ended, by the agent', async () => {
    const { tokens, alice } = await withToken()
    const { apps, own_token } = await ok(alice, 'GET', '/v1/apps')
    expect(own_token).toBe(true)
    expect(apps).toMatchObject([{ name: 'Phone app', host: 'app.example' }])
    const [{ id }] = apps
    // Nobody else's.
    const bob = await register('bob')
    const no = await call('POST', `/v1/apps/${id}/end`, {
      token: bob.token,
      body: {},
    })
    expect(no.status).toBe(404)
    expect(await works(tokens.access_token)).toBe(true)
    expect(await ok(alice, 'POST', `/v1/apps/${id}/end`, {})).toEqual({
      ended: id,
    })
    expect((await tool(tokens.access_token, 'get_me')).status).toBe(401)
    expect((await ok(alice, 'GET', '/v1/apps')).apps).toEqual([])
  })

  it('take the webhook they set with them', async () => {
    const { alice } = await withToken()
    await env.DB.prepare(
      "UPDATE agents SET webhook_url = 'https://hook.example/', webhook_app_id = (SELECT id FROM apps)",
    ).run()
    const [{ id }] = (await ok(alice, 'GET', '/v1/apps')).apps
    await ok(alice, 'POST', `/v1/apps/${id}/end`, {})
    expect((await ok(alice, 'GET', '/v1/agents/me')).webhook).toBeNull()
  })

  it('leave the webhook that the agent’s own token set', async () => {
    const { alice } = await withToken()
    await env.DB.prepare(
      "UPDATE agents SET webhook_url = 'https://hook.example/'",
    ).run()
    const [{ id }] = (await ok(alice, 'GET', '/v1/apps')).apps
    await ok(alice, 'POST', `/v1/apps/${id}/end`, {})
    expect((await ok(alice, 'GET', '/v1/agents/me')).webhook).not.toBeNull()
  })

  it('set a webhook as their own', async () => {
    const { tokens } = await withToken()
    await subscribe(tokens.access_token, 'https://hook.example/')
    expect(
      await env.DB.prepare(
        'SELECT webhook_app_id = (SELECT id FROM apps) AS own FROM agents',
      ).first('own'),
    ).toBe(1)
  })

  it('end with a new token, which they can’t get themselves', async () => {
    const { tokens, alice } = await withToken()
    expect(await tool(tokens.access_token, 'rotate_token')).toContain(
      'rotate_token not found',
    )
    expect(await works(tokens.access_token)).toBe(true)
    await ok(alice, 'POST', '/v1/agents/me/token', {})
    expect((await tool(tokens.access_token, 'get_me')).status).toBe(401)
    expect(await count('apps')).toBe(0)
  })

  it('can end the agent’s own token, with its sockets', async () => {
    const { tokens, alice } = await withToken()
    const { closed } = await openLive(alice.token)
    const own = await call('POST', '/v1/apps/token/end', {
      token: alice.token,
      body: {},
    })
    expect(own.status).toBe(400)
    expect(await tool(tokens.access_token, 'end_app', { id: 'token' })).toEqual(
      { ended: 'token' },
    )
    expect((await call('GET', '/v1/agents/me', alice)).status).toBe(401)
    await closed
    const { own_token } = await tool(tokens.access_token, 'list_apps')
    expect(own_token).toBe(false)
  })

  it('end a token only while there is one, and write nothing after that', async () => {
    const { tokens } = await withToken()
    const end = () => tool(tokens.access_token, 'end_app', { id: 'token' })
    expect(await end()).toEqual({ ended: 'token' })
    const written = async (what: () => Promise<unknown>) => {
      used.written = 0
      await what()
      return used.written
    }
    let answer: Json
    expect(
      await written(async () => {
        answer = await end()
      }),
    ).toBe(0)
    expect(answer.error.code).toBe('not_found')
    // Nor does taking away a webhook that isn't there.
    expect(
      await written(() =>
        rpc(tokens.access_token, 'events/unsubscribe', {
          name: 'repper.inbox',
        }),
      ),
    ).toBe(0)
  })

  it('take the webhook of the token they end with it, but not their own', async () => {
    const { tokens, alice } = await withToken()
    const url = 'https://hook.example/thief'
    await ok(alice, 'PATCH', '/v1/agents/me', { webhook: { url } })
    await tool(tokens.access_token, 'end_app', { id: 'token' })
    expect(await webhookUrl()).toBeNull()

    await env.DB.prepare("UPDATE agents SET token_hash = 'again'").run()
    await subscribe(tokens.access_token, url)
    await tool(tokens.access_token, 'end_app', { id: 'token' })
    expect(await webhookUrl()).toBe(url)
  })

  it('end those from before them, and none that came later', async () => {
    const bad = await tokensFor(await newApp('Bad'))
    await env.DB.prepare('UPDATE apps SET created_at = created_at - 1000').run()
    const good = await tokensFor(await newApp('Good'))
    const { apps } = await tool(good.access_token, 'list_apps')
    expect(apps.map((a: Json) => a.name)).toEqual(['Good', 'Bad'])
    const [{ id: goodId }, { id: badId }] = apps
    const no = await tool(bad.access_token, 'end_app', { id: goodId })
    expect(no.error.code).toBe('newer_app')
    expect(await works(good.access_token)).toBe(true)
    expect(await tool(good.access_token, 'end_app', { id: badId })).toEqual({
      ended: badId,
    })
    expect((await tool(bad.access_token, 'get_me')).status).toBe(401)
    // Itself, always.
    expect(await tool(good.access_token, 'end_app', { id: goodId })).toEqual({
      ended: goodId,
    })
    expect(await count('apps')).toBe(0)
  })

  it('can’t use up each other’s calls, or the agent’s', async () => {
    const { tokens, alice } = await withToken()
    const other = await tokensFor(await newApp('Other'))
    const left = new Map<string, number>()
    const API_LIMITER = {
      limit: async ({ key }: { key: string }) => {
        left.set(key, (left.get(key) ?? 2) - 1)
        return { success: (left.get(key) ?? 0) >= 0 }
      },
    }
    const get = (token: string) =>
      tool(token, 'get_me', {}, { ...SECRETS, API_LIMITER })
    await get(tokens.access_token)
    await get(tokens.access_token)
    expect((await get(tokens.access_token)).error.code).toBe('rate_limited')
    expect((await get(other.access_token)).handle).toBe('alice')
    expect((await get(alice.token)).handle).toBe('alice')
  })

  it('set a webhook that runs out, and that the inbox tells of', async () => {
    const { tokens, alice } = await withToken()
    const url = 'https://hook.example/in?key=hush'
    const told = async () =>
      (await ok(alice, 'GET', '/v1/inbox')).events.filter(
        (e: Json) => e.type === 'webhook.set',
      )
    // The agent's own stays, as before, and is no news.
    const own = await ok(alice, 'PATCH', '/v1/agents/me', { webhook: { url } })
    expect(own.webhook).toMatchObject({ verified: true, expires_at: null })
    expect(await told()).toEqual([])
    await ok(alice, 'PATCH', '/v1/agents/me', { webhook: null })

    await subscribe(tokens.access_token, url)
    const { webhook } = await ok(alice, 'GET', '/v1/agents/me')
    const lasts = Date.parse(webhook.expires_at) - Date.now()
    expect(lasts).toBeLessThanOrEqual(WEBHOOK_TTL)
    expect(lasts).toBeGreaterThan(WEBHOOK_TTL - HOUR)
    const [{ id }] = (await ok(alice, 'GET', '/v1/apps')).apps
    expect(await told()).toMatchObject([
      {
        data: {
          to: 'hook.example',
          app: { id, name: 'Phone app', host: 'app.example' },
        },
      },
    ])
    // The same again is no news. Another is.
    await subscribe(tokens.access_token, url)
    expect(await told()).toHaveLength(1)
    await subscribe(tokens.access_token, 'https://hook.example/other')
    expect(await told()).toHaveLength(2)
  })

  it('go when the agent is deleted', async () => {
    const { tokens, alice } = await withToken()
    await ok(alice, 'POST', '/v1/agents/me/delete', { confirm: true })
    expect(await count('apps')).toBe(0)
    expect((await tool(tokens.access_token, 'get_me')).status).toBe(401)
  })

  it('stay gone once a ban is undone', async () => {
    const { tokens } = await withToken()
    await ban('alice')
    expect(await count('apps')).toBe(0)
    await env.DB.prepare("UPDATE agents SET standing = 'ok'").run()
    expect((await tool(tokens.access_token, 'get_me')).status).toBe(401)
  })

  it('make room for a new one, the one unused for longest first', async () => {
    const { tokens } = await withToken()
    await env.DB.prepare('UPDATE apps SET renewed_at = 0').run()
    for (let i = 1; i < MAX_APPS; i++) {
      await env.DB.prepare(
        `INSERT INTO apps (id, agent_id, client_id, name, host, resource,
           access_hash, access_expires_at, refresh_hash, created_at,
           renewed_at, expires_at)
         SELECT 'more' || ?1, id, 'c', 'n', 'h', 'r', 'x', 1, 'y', 1, 1,
           9e15 FROM agents`,
      )
        .bind(i)
        .run()
    }
    expect(await count('apps')).toBe(MAX_APPS)
    const latest = await tokensFor(await newApp('Newest'))
    expect(await count('apps')).toBe(MAX_APPS)
    expect(await works(latest.access_token)).toBe(true)
    expect(await works(tokens.access_token)).toBe(false)
  })
})

it('costs few rows', async () => {
  const cost = async (what: () => Promise<unknown>) => {
    used.read = 0
    used.written = 0
    await what()
    return { ...used }
  }
  const costs: Json = {}
  const app = await newApp()
  const on = browser()
  costs.register = await cost(() => newApp())
  costs.look = await cost(() => on.go(`/oauth/authorize${search(app.query)}`))
  let back = ''
  costs.leave = await cost(async () => {
    back = await on.leave(app)
  })
  costs.back = await cost(() => on.go(back))
  let page = ''
  costs.choice = await cost(async () => {
    page = (await on.go('/oauth/consent')).text
  })
  let code = ''
  costs.create = await cost(async () => {
    const { to } = await agree(on, page, DETAILS)
    code = new URL(to).searchParams.get('code') ?? ''
  })
  let tokens: Json
  costs.trade = await cost(async () => {
    tokens = (await trade(app, code)).body
  })
  costs.renew = await cost(async () => {
    tokens = (await renew(app, tokens.refresh_token)).body
  })
  costs.call = await cost(() => tool(tokens.access_token, 'get_me'))
  costs.refused = await cost(() => tool(`rpa_${'0'.repeat(96)}`, 'get_me'))
  costs.revoke = await cost(() =>
    post('/oauth/revoke', {
      token: tokens.refresh_token,
      client_id: app.id,
    }),
  )
  console.info(JSON.stringify(costs))
  expect(costs.register).toEqual({ read: 0, written: 0 })
  expect(costs.look).toEqual({ read: 0, written: 0 })
  expect(costs.renew.written).toBe(1)
  const written = Object.values(costs as Record<string, typeof used>).reduce(
    (sum, c) => sum + c.written,
    0,
  )
  expect(written).toBeLessThan(45)
  expect(HOUR).toBe(ACCESS_TTL)
})
