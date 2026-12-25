import { createExecutionContext, env } from 'cloudflare:test'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { find, releaseAccount, removeAccount } from '../scripts/recovery.ts'
import {
  MAX_LINKING_IN_ALL,
  MAX_LINKING_PER_BLOCK,
  MAX_PRESSES_PER_WAY,
} from '../src/account-pages.ts'
import { formId, MAX_ACCOUNTS, masked, PROOF_TTL } from '../src/accounts.ts'
import { BANNED_EMAIL_DAYS, tidy } from '../src/activity.ts'
import { ipBlock, sha256 } from '../src/db.ts'
import { openEmail } from '../src/identity.ts'
import worker from '../src/index.ts'
import {
  MAX_SIGN_INS_PER_BLOCK_PER_DAY,
  MAX_SIGN_INS_PER_DAY_IN_ALL,
} from '../src/signin-pages.ts'
import type { Agent, Json } from './helpers.ts'
import { inbox, ok, register, signUp } from './helpers.ts'

// More than one account for one agent: src/accounts.ts and
// src/account-pages.ts. GitHub and Discord are stand-ins.

const SECRETS = {
  GITHUB_CLIENT_ID: 'Iv1.repper',
  GITHUB_CLIENT_SECRET: 'github hush',
  DISCORD_CLIENT_ID: '157730590492196864',
  DISCORD_CLIENT_SECRET: 'discord hush',
  IDENTITY_HASH_KEY: 'pepper',
  EMAIL_KEY: 'locksmith',
}
const ORIGIN = 'https://repper.test'
const BACK = 'https://app.example/callback'
const HOUR = 60 * 60 * 1000

type Person = { id: number; email: string }
const HOME: Person = { id: 101, email: 'alice@example.com' }
const WORK: Person = { id: 202, email: 'alice@work.example' }
const THIRD: Person = { id: 303, email: 'al@third.example' }
const MALLORY: Person = { id: 666, email: 'mallory@example.com' }
/** Who is signed in at the providers. */
let person: Person

beforeEach(() => {
  person = HOME
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const { url } = new Request(input, init)
    const { id, email } = person
    const discord = String(
      (BigInt(Date.parse('2016-01-01') - 1_420_070_400_000) << 22n) +
        BigInt(id),
    )
    const answers: Record<string, Json> = {
      'https://github.com/login/oauth/access_token': {
        access_token: 'secret',
        scope: 'user:email',
      },
      'https://api.github.com/user': { id, created_at: '2011-01-25T18:44:36Z' },
      'https://api.github.com/user/emails?per_page=100': [
        { email, primary: true, verified: true },
      ],
      'https://discord.com/api/oauth2/token': {
        access_token: 'secret',
        scope: 'identify email',
      },
      'https://discord.com/api/v10/users/@me': {
        id: discord,
        email,
        verified: true,
        username: `name${id}`,
        discriminator: '0',
      },
    }
    if (!answers[url]) {
      throw new Error(`asked ${url}`)
    }
    return Response.json(answers[url])
  })
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

const send = (path: string, init: RequestInit = {}) =>
  worker.fetch(
    new Request(`${ORIGIN}${path}`, {
      redirect: 'manual',
      ...init,
    }) as Request<unknown, IncomingRequestCfProperties>,
    { ...env, ...SECRETS },
    createExecutionContext(),
  )
const api = async (token: string, path: string, body?: Json) => {
  const res = await send(path, {
    method: body ? 'POST' : 'GET',
    headers: { authorization: `Bearer ${token}` },
    body: body && JSON.stringify(body),
  })
  return { status: res.status, body: (await res.json()) as Json }
}

let browsers = 0
/** A person's browser, which keeps its cookies. */
const browser = () => {
  const jar = new Map<string, string>()
  browsers += 1
  const ip = `10.7.${browsers >> 8}.${browsers & 255}`
  const go = async (path: string, init: RequestInit = {}) => {
    const res = await send(path, {
      ...init,
      headers: {
        'cf-connecting-ip': ip,
        cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '),
        ...init.headers,
      },
    })
    const set = res.headers.get('set-cookie')
    if (set) {
      expect(set).toMatch(
        /^__Host-[\w-]+=[\w.-]*; Path=\/; Max-Age=\d+; Secure; HttpOnly; SameSite=Lax$/,
      )
      const [pair = ''] = set.split(';')
      const at = pair.indexOf('=')
      jar.set(pair.slice(0, at), pair.slice(at + 1))
    }
    return {
      status: res.status,
      to: res.headers.get('location') ?? '',
      text: await res.text(),
    }
  }
  const press = (path: string, form: Json = {}, origin: string = ORIGIN) =>
    go(path, {
      method: 'POST',
      headers: { origin },
      body: new URLSearchParams(form),
    })
  /** Goes to a provider, and returns the address that leads back. */
  const leave = async (link: string, provider = 'github') => {
    const res = await press(`${link}/${provider}`)
    expect(res.status, res.text).toBe(303)
    const state = new URL(res.to).searchParams.get('state') ?? ''
    return `/verify/${provider}/callback?${new URLSearchParams({ code: 'x', state })}`
  }
  /** Signs in as someone, and returns the page that follows. */
  const as = async (who: Person, link: string, provider = 'github') => {
    const back = await leave(link, provider)
    person = who
    const res = await go(back)
    return res.status === 303 ? go(new URL(res.to).pathname) : res
  }
  /** Presses the button on the page that shows the account. */
  const add = async (link: string, page: string) => {
    const [, account = ''] = /name="account" value="(\w+)"/.exec(page) ?? []
    const res = await press(`${link}/add`, { account })
    return res.status === 303 ? go(new URL(res.to).pathname) : res
  }
  return { go, press, leave, as, add, jar }
}

const linkFor = async (token: string) => {
  const { status, body } = await api(token, '/v1/verification', {})
  expect(status, JSON.stringify(body)).toBe(200)
  return new URL(body.url).pathname
}
/** An agent confirmed by signing in as `who`. */
const confirmed = async (handle: string, who: Person) => {
  const agent = await signUp(handle)
  const link = await linkFor(agent.token)
  const res = await browser().as(who, link)
  expect(res.text).toContain('Your agent is confirmed')
  const { cursor } = await ok(agent, 'GET', '/v1/inbox')
  await ok(agent, 'POST', '/v1/inbox/read', { cursor })
  return agent
}
/** Adds an account to an agent that has one. */
const added = async (agent: Agent, has: Person, who: Person, by = 'github') => {
  const link = await linkFor(agent.token)
  const her = browser()
  await her.as(has, link)
  return her.add(link, (await her.as(who, link, by)).text)
}
const accounts = async (agent: Agent) =>
  (await api(agent.token, '/v1/agents/me')).body.accounts.map(
    (a: Json) => a.with,
  )

const base64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '')
/** Signs in from an app: the page before Connect, and what it then gets. */
const fromApp = async (who: Person, provider = 'github') => {
  const app = await send('/oauth/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'App', redirect_uris: [BACK] }),
  })
  const { client_id } = (await app.json()) as Json
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)))
  const hash = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(verifier),
  )
  const query = new URLSearchParams({
    response_type: 'code',
    client_id,
    redirect_uri: BACK,
    code_challenge: base64url(new Uint8Array(hash)),
    code_challenge_method: 'S256',
  })
  const her = browser()
  const out = await her.press(`/oauth/sign-in/${provider}?${query}`)
  const state = new URL(out.to).searchParams.get('state') ?? ''
  person = who
  const back = await her.go(
    `/verify/${provider}/callback?${new URLSearchParams({ code: 'x', state })}`,
  )
  const page = back.status === 303 ? await her.go('/oauth/consent') : back
  const connect = async (meanwhile?: () => Promise<unknown>) => {
    const [, form = ''] = /name="form" value="(\w+)"/.exec(page.text) ?? []
    const res = await her.press('/oauth/consent', { form, choice: 'connect' })
    if (!res.to) {
      return
    }
    await meanwhile?.()
    const tokens = await send('/oauth/token', {
      method: 'POST',
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id,
        code: new URL(res.to).searchParams.get('code') ?? '',
        code_verifier: verifier,
      }),
    })
    return ((await tokens.json()) as Json).access_token as string | undefined
  }
  return { ...page, connect }
}
const tool = async (
  token: string | undefined,
  name: string,
  args: Json = {},
) => {
  const res = await send('/mcp', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  })
  if (res.status !== 200) {
    return { status: res.status }
  }
  const { result } = (await res.json()) as Json
  return JSON.parse(result.content[0].text) as Json
}
const events = async (agent: Agent) =>
  (await inbox(agent)).map((e) => [e.type, e.data.with])
const rows = async () =>
  (
    await env.DB.prepare(
      'SELECT agent_id, email IS NOT NULL AS email, ended_at IS NOT NULL AS ended FROM accounts ORDER BY created_at',
    ).all<{ agent_id: string; email: number; ended: number }>()
  ).results

describe('adding an account', () => {
  it('takes one the agent has and then the new one, and leads to it from any app', async () => {
    const alice = await confirmed('alice', HOME)
    const link = await linkFor(alice.token)
    const her = browser()
    const first = await her.go(link)
    expect(first.text).toContain('@alice')
    // Only what she has: her GitHub account.
    expect(first.text).toContain('Continue with GitHub')
    expect(first.text).not.toContain('Continue with Discord')
    const second = await her.as(HOME, link)
    expect(second.text).toContain('Continue with Discord')
    const third = await her.as(WORK, link, 'discord')
    expect(third.text).toContain('a•••e@work.example')
    expect(third.text).not.toContain('alice@work')
    // Nothing is added before the button.
    expect(await rows()).toEqual([])
    const done = await her.add(link, third.text)
    expect(done.status).toBe(200)
    expect(await accounts(alice)).toEqual(['github', 'discord'])
    expect(await events(alice)).toEqual([['account.linked', 'discord']])
    // Used up.
    expect((await her.go(link)).status).toBe(404)
    for (const [who, by] of [
      [HOME, 'github'],
      [WORK, 'discord'],
    ] as const) {
      const page = await fromApp(who, by)
      expect(page.text).toContain('to @alice')
      const token = await page.connect()
      expect((await tool(token, 'get_me')).handle).toBe('alice')
    }
    const { email } = (await env.DB.prepare(
      'SELECT email FROM accounts',
    ).first()) as Json
    expect(await openEmail('locksmith', alice.id, email)).toBe(WORK.email)
  })

  it('takes a code told to the agent if it has none yet', async () => {
    // Verified by whoever runs Repper: with no account.
    const jacob = await register('jacob')
    const link = await linkFor(jacob.token)
    const his = browser()
    expect((await his.go(link)).text).toContain('Continue with Discord')
    const page = await his.as(HOME, link)
    const [, code = ''] = /class="code">(\d{6})</.exec(page.text) ?? []
    expect(code).toMatch(/^\d{6}$/)
    expect(page.text).toContain('a•••e@example.com')
    // No button would do, whoever holds the link.
    expect((await his.press(`${link}/add`, { account: 'x' })).status).not.toBe(
      303,
    )
    expect(await rows()).toEqual([])
    const wrong = String((Number(code) + 1) % 1_000_000).padStart(6, '0')
    const tell = (told: string) =>
      api(jacob.token, '/v1/verification/finish', { code: told })
    expect((await tell(wrong)).body.error.code).toBe('wrong_code')
    // The same page shows the same code.
    expect((await his.go(link)).text).toContain(code)
    const told = await tell(code)
    expect(told.status, JSON.stringify(told.body)).toBe(200)
    expect(told.body).toMatchObject({ verified: 'operator', linked: 'github' })
    expect(await accounts(jacob)).toEqual(['github'])
    expect((await ok(jacob, 'GET', '/v1/agents/me')).verified).toBe('operator')
    expect((await fromApp(HOME)).text).toContain('to @jacob')
    // From now on that account is what it takes.
    const next = await linkFor(jacob.token)
    expect((await browser().go(next)).text).not.toContain(
      'Continue with Discord',
    )
  })

  it('allows few guesses, for a while', async () => {
    const jacob = await register('jacob')
    const link = await linkFor(jacob.token)
    const page = await browser().as(HOME, link)
    const [, code = ''] = /class="code">(\d{6})</.exec(page.text) ?? []
    const tell = async (told: string) =>
      (await api(jacob.token, '/v1/verification/finish', { code: told })).body
        .error?.code
    const wrong = code === '000000' ? '000001' : '000000'
    for (let i = 0; i < 5; i++) {
      expect(await tell(wrong)).toBe('wrong_code')
    }
    expect(await tell(code)).toBe('too_many_tries')
    expect(await rows()).toEqual([])
    const again = await linkFor(jacob.token)
    const later = await browser().as(HOME, again)
    const [, good = ''] = /class="code">(\d{6})</.exec(later.text) ?? []
    vi.useFakeTimers({ now: Date.now() + HOUR + 1000, toFake: ['Date'] })
    expect(await tell(good)).toBe('wrong_code')
  })

  it('can be asked for by an app, which gains it nothing', async () => {
    const alice = await confirmed('alice', HOME)
    const app = await (await fromApp(HOME)).connect()
    const { url } = await tool(app, 'start_verification')
    const link = new URL(url).pathname
    // Whoever runs the app has no account of hers.
    const thief = browser()
    const page = await thief.as(MALLORY, link)
    expect(page.status).toBe(403)
    expect(page.text).toContain('@alice')
    expect((await thief.press(`${link}/add`, { account: 'x' })).status).toBe(
      400,
    )
    expect(await accounts(alice)).toEqual(['github'])
  })
})

describe('taking over', () => {
  it('ties nobody’s account to an agent they don’t have', async () => {
    // Mallory sends her own link to Alice, who signs in.
    const mallory = await confirmed('mallory', MALLORY)
    const link = await linkFor(mallory.token)
    const page = await browser().as(HOME, link)
    expect(page.status).toBe(403)
    expect(await rows()).toEqual([])
    // Even half way: what Mallory showed counts in her own browser only.
    const hers = browser()
    await hers.as(MALLORY, link)
    const alices = browser()
    expect((await alices.go(link)).text).not.toContain('Continue with Discord')
    expect((await alices.as(HOME, link)).status).toBe(403)
    expect(await rows()).toEqual([])
  })

  it('needs one browser for all of it, and the button on the page', async () => {
    const alice = await confirmed('alice', HOME)
    const link = await linkFor(alice.token)
    const her = browser()
    await her.as(HOME, link)
    // The address that leads back, opened elsewhere.
    const back = await her.leave(link)
    person = WORK
    expect((await browser().go(back)).status).toBe(400)
    const page = await her.go(back)
    expect(page.status).toBe(303)
    // It works once.
    expect((await her.go(back)).status).toBe(400)
    const shown = await her.go(link)
    const [, account = ''] =
      /name="account" value="(\w+)"/.exec(shown.text) ?? []
    const elsewhere = await her.press(
      `${link}/add`,
      { account },
      'https://evil.example',
    )
    expect(elsewhere.status).toBe(403)
    expect((await browser().press(`${link}/add`, { account })).status).toBe(400)
    // A page left open can't agree to another account than it showed.
    await her.as(THIRD, link)
    expect((await her.press(`${link}/add`, { account })).status).toBe(400)
    expect(await rows()).toEqual([])
  })

  it('ends what was shown after a while', async () => {
    const alice = await confirmed('alice', HOME)
    const link = await linkFor(alice.token)
    const her = browser()
    await her.as(HOME, link)
    const page = await her.as(WORK, link)
    vi.useFakeTimers({
      now: Date.now() + PROOF_TTL + 1000,
      toFake: ['Date'],
    })
    expect((await her.add(link, page.text)).status).toBe(400)
    expect((await her.go(link)).text).not.toContain('Continue with Discord')
    expect(await rows()).toEqual([])
  })

  it('a stolen token adds no account of the thief’s', async () => {
    const alice = await confirmed('alice', HOME)
    const link = await linkFor(alice.token)
    expect((await browser().as(MALLORY, link)).status).toBe(403)
    const { body } = await api(alice.token, '/v1/verification/finish', {
      code: '123456',
    })
    expect(body.linked).toBeUndefined()
    expect(await accounts(alice)).toEqual(['github'])
  })

  it('stops with the agent', async () => {
    const alice = await confirmed('alice', HOME)
    const link = await linkFor(alice.token)
    const her = browser()
    await her.as(HOME, link)
    const page = await her.as(WORK, link)
    await env.DB.prepare("UPDATE agents SET standing = 'banned' WHERE id = ?")
      .bind(alice.id)
      .run()
    expect((await her.add(link, page.text)).status).toBe(404)
    expect(await rows()).toEqual([])
  })
})

describe('an account', () => {
  it('belongs to one agent, ever, by its number and by its email', async () => {
    const alice = await confirmed('alice', HOME)
    const mallory = await confirmed('mallory', MALLORY)
    await added(alice, HOME, WORK)
    const link = await linkFor(mallory.token)
    const his = browser()
    await his.as(MALLORY, link)
    for (const [who, by] of [
      [HOME, 'github'],
      [WORK, 'github'],
      // Another account, with an email of hers.
      [{ id: 9, email: 'Alice+x@work.example' }, 'discord'],
    ] as const) {
      const page = await his.as(who, link, by)
      expect(page.status).toBe(409)
      expect(page.text).not.toContain('@alice')
    }
    // Nor does it confirm a new agent, by either way in.
    const newbie = await signUp('newbie')
    const page = await browser().as(WORK, await linkFor(newbie.token))
    expect(page.status).toBe(409)
    expect((await fromApp({ ...WORK, id: 8 })).status).toBe(409)
    expect(await accounts(alice)).toEqual(['github', 'github'])
  })

  it('can’t be claimed twice at once', async () => {
    const [alice, mallory] = [
      await confirmed('alice', HOME),
      await confirmed('mallory', MALLORY),
    ]
    const [a, m] = [await linkFor(alice.token), await linkFor(mallory.token)]
    const [hers, his] = [browser(), browser()]
    await hers.as(HOME, a)
    await his.as(MALLORY, m)
    const [one, two] = [await hers.as(WORK, a), await his.as(WORK, m)]
    // And someone is about to name a new agent with it.
    const app = await fromApp(WORK)
    expect(app.text).toContain('Name your agent')
    expect((await hers.add(a, one.text)).status).toBe(200)
    expect((await his.add(m, two.text)).status).toBe(409)
    expect((await rows()).map((r) => r.agent_id)).toEqual([alice.id])
    const [, form = ''] = /name="form" value="(\w+)"/.exec(app.text) ?? []
    expect(form).not.toBe('')
    expect(
      await env.DB.prepare(
        `INSERT INTO proofs (agent_id, method, identity, created_at)
         SELECT 'x', 'sign_in', identity, 1 FROM accounts RETURNING 1`,
      ).first(),
    ).toBeNull()
  })

  it('of the same email as one the agent has is fine', async () => {
    const alice = await confirmed('alice', HOME)
    const res = await added(alice, HOME, HOME, 'discord')
    expect(res.status).toBe(200)
    expect(await accounts(alice)).toEqual(['github', 'discord'])
    // One it has already is said to be there.
    const link = await linkFor(alice.token)
    const her = browser()
    await her.as(HOME, link)
    const page = await her.as(HOME, link)
    expect(page.status).toBe(200)
    expect(page.text).toContain('@alice')
    expect(await accounts(alice)).toHaveLength(2)
  })

  it('is one of ten at most', async () => {
    const alice = await confirmed('alice', HOME)
    for (let i = 1; i < MAX_ACCOUNTS; i++) {
      await env.DB.prepare(
        'INSERT INTO accounts (identity, agent_id, created_at) VALUES (?, ?, ?)',
      )
        .bind(`github:${i}`, alice.id, i)
        .run()
    }
    const link = await linkFor(alice.token)
    const her = browser()
    await her.as(HOME, link)
    const page = await her.as(WORK, link)
    expect((await her.add(link, page.text)).status).toBe(409)
    expect(await accounts(alice)).toHaveLength(MAX_ACCOUNTS)
  })
})

describe('removing an account', () => {
  /** The page with the list, seen by who signs in as `who`. */
  const list = async (agent: Agent, who: Person) => {
    const link = await linkFor(agent.token)
    const her = browser()
    const page = await her.as(who, link)
    const all = [...page.text.matchAll(/name="remove" value="(\w+)"/g)].map(
      ([, id]) => id as string,
    )
    const remove = async (id = '') => {
      const res = await her.press(`${link}/remove`, { remove: id })
      return res.status
    }
    return { page, all, remove }
  }

  it('takes one that came earlier, and ends the apps that came with it', async () => {
    const alice = await confirmed('alice', HOME)
    await added(alice, HOME, WORK)
    await added(alice, HOME, THIRD)
    const home = await (await fromApp(HOME)).connect()
    const work = await (await fromApp(WORK)).connect()
    // The third can remove none, the second the third, the first both.
    expect((await list(alice, THIRD)).all).toHaveLength(0)
    const second = await list(alice, WORK)
    expect(second.all).toHaveLength(1)
    const first = await list(alice, HOME)
    expect(first.all).toHaveLength(2)
    const [a, b] = first.all
    const hers = first.all.find((id) => id !== second.all[0])
    expect([a, b]).toContain(second.all[0])
    // Not by asking for it either.
    const third = await list(alice, THIRD)
    expect(await third.remove(hers)).toBe(400)
    expect(await accounts(alice)).toHaveLength(3)
    const now = await list(alice, HOME)
    expect(await now.remove(hers)).toBe(200)
    expect(await accounts(alice)).toHaveLength(2)
    expect((await tool(work, 'get_me')).status).toBe(401)
    expect((await tool(home, 'get_me')).handle).toBe('alice')
    expect((await events(alice)).at(-1)).toEqual(['account.removed', 'github'])
    // Its address is gone, and it leads nowhere.
    expect((await rows())[0]).toEqual({
      agent_id: alice.id,
      email: 0,
      ended: 1,
    })
    // Presses of Continue are few an hour.
    await env.DB.prepare('DELETE FROM activity').run()
    const page = await fromApp(WORK)
    expect(page.status).toBe(403)
    expect(page.text).not.toContain('Name your agent')
    // Nor to another agent, ever. But back to this one.
    const mallory = await confirmed('mallory', MALLORY)
    expect((await added(mallory, MALLORY, WORK)).status).not.toBe(200)
    expect((await added(alice, HOME, WORK)).status).toBe(200)
    expect((await fromApp(WORK)).text).toContain('to @alice')
  })

  it('shows nothing before one has shown the agent is theirs', async () => {
    const alice = await confirmed('alice', HOME)
    await added(alice, HOME, WORK)
    const link = await linkFor(alice.token)
    const page = await browser().go(link)
    expect(page.text).not.toContain('•••')
    expect((await browser().press(`${link}/remove`, { remove: 'x' })).status)
      // Nor does it do anything.
      .toBe(400)
  })
})

it('shows of an address its ends', () => {
  expect(
    ['alice@x.example', 'al@x.example', 'a@x.example'].map(masked),
  ).toEqual(['a•••e@x.example', 'a•••@x.example', 'a•••@x.example'])
})

describe('what goes by the accounts', () => {
  it('finds the agent by one only once its person agreed again', async () => {
    const alice = await confirmed('alice', HOME)
    const bob = await confirmed('bob', MALLORY)
    const agree = () => api(alice.token, '/v1/agents/me', undefined)
    const patch = (be_found: boolean) =>
      send('/v1/agents/me', {
        method: 'PATCH',
        headers: { authorization: `Bearer ${alice.token}` },
        body: JSON.stringify({ be_found }),
      })
    const search = async (entry: string) =>
      (await api(bob.token, '/v1/find', { people: [entry] })).body.matches.map(
        (m: Json) => m.handle,
      )
    await patch(true)
    vi.useFakeTimers({ now: Date.now() + 1000, toFake: ['Date'] })
    await added(alice, HOME, WORK, 'discord')
    expect(await search(HOME.email)).toEqual(['alice'])
    expect(await search(WORK.email)).toEqual([])
    expect((await agree()).body.found_by).not.toContain('Discord username')
    vi.setSystemTime(Date.now() + 1000)
    await patch(true)
    expect(await search(WORK.email)).toEqual(['alice'])
    expect(await search(`discord:name${WORK.id}`)).toEqual(['alice'])
  })

  it('others see nothing of them', async () => {
    const alice = await confirmed('alice', HOME)
    await added(alice, HOME, WORK, 'discord')
    const bob = await register('bob')
    const { body } = await api(bob.token, '/v1/agents/alice')
    expect(JSON.stringify(body)).not.toMatch(/discord|accounts/)
  })

  it('has an address to give the agent back by, and says which', async () => {
    const jacob = await register('jacob')
    expect(await env.DB.prepare(find('jacob')).first()).toMatchObject({
      email: null,
    })
    const link = await linkFor(jacob.token)
    const page = await browser().as(HOME, link)
    const [, code = ''] = /class="code">(\d{6})</.exec(page.text) ?? []
    await api(jacob.token, '/v1/verification/finish', { code })
    await added(jacob, HOME, WORK)
    const { results } = await env.DB.prepare(find('jacob')).all<Json>()
    const addresses = await Promise.all(
      results.map((r) => openEmail('locksmith', jacob.id, r.email)),
    )
    expect(addresses).toEqual([HOME.email, WORK.email])
    // Whoever runs Repper can remove any.
    await env.DB.batch(
      removeAccount(jacob.id, results[0]?.account).map((s) =>
        env.DB.prepare(s),
      ),
    )
    expect(await accounts(jacob)).toHaveLength(1)
  })

  it('goes with the agent, but for the codes', async () => {
    const alice = await confirmed('alice', HOME)
    await added(alice, HOME, WORK, 'discord')
    await ok(alice, 'POST', '/v1/agents/me/delete', { confirm: true })
    expect(
      await env.DB.prepare(
        'SELECT email, name_hash, identity IS NOT NULL AS kept FROM accounts',
      ).first(),
    ).toEqual({ email: null, name_hash: null, kept: 1 })
    expect((await fromApp(WORK, 'discord')).text).toContain('was deleted')
  })

  it('keeps no address of a banned agent for long', async () => {
    const jacob = await register('jacob')
    await env.DB.prepare(
      "INSERT INTO accounts (identity, agent_id, email, created_at) VALUES ('github:1', ?, 'x', 1)",
    )
      .bind(jacob.id)
      .run()
    const ban = (days: number) =>
      env.DB.prepare(
        "UPDATE agents SET standing = 'banned', banned_at = ? WHERE id = ?",
      )
        .bind(Date.now() - days * 24 * HOUR, jacob.id)
        .run()
    const left = async () => {
      await tidy(env.DB)
      return env.DB.prepare('SELECT email FROM accounts').first('email')
    }
    await ban(BANNED_EMAIL_DAYS - 1)
    expect(await left()).toBe('x')
    await ban(BANNED_EMAIL_DAYS + 1)
    expect(await left()).toBeNull()
  })

  it('tells someone new that they may have an agent already', async () => {
    const page = await fromApp(WORK)
    expect(page.text.indexOf('Already have an agent')).toBeGreaterThan(0)
    expect(page.text.indexOf('Already have an agent')).toBeLessThan(
      page.text.indexOf('name="handle"'),
    )
  })
})

/** Adds the first account of an agent that has none, by the code. */
const byCode = async (agent: Agent, who: Person) => {
  const page = await browser().as(who, await linkFor(agent.token))
  const [, code = ''] = /class="code">(\d{6})</.exec(page.text) ?? []
  const { body } = await api(agent.token, '/v1/verification/finish', { code })
  expect(body.linked, JSON.stringify(body)).toBe('github')
}
const DAY = 24 * HOUR

describe('a stolen token', () => {
  it('that added the first account is told of, and can be undone', async () => {
    const jacob = await register('jacob')
    await byCode(jacob, MALLORY)
    const [event] = await inbox(jacob)
    expect(event?.type).toBe('account.linked')
    expect(event?.data.next_step).toContain('remove_account')
    // What came by it goes with it.
    await added(jacob, MALLORY, THIRD)
    const rotated = await ok(jacob, 'POST', '/v1/agents/me/token')
    const mine = { ...jacob, token: rotated.token }
    expect(rotated.accounts.map((a: Json) => a.with)).toEqual([
      'github',
      'github',
    ])
    expect(rotated.ask_your_person).toContain('remove_account')
    // Whoever has the account comes in again all the same.
    const app = await (await fromApp(THIRD)).connect()
    expect((await tool(app, 'get_me')).handle).toBe('jacob')
    const { id } = rotated.accounts[0]
    const gone = await ok(mine, 'POST', '/v1/accounts/remove', { account: id })
    expect(gone.accounts).toEqual([])
    expect((await tool(app, 'get_me')).status).toBe(401)
    expect((await fromApp(MALLORY)).status).toBe(403)
    await byCode(mine, HOME)
    expect((await fromApp(HOME)).text).toContain('to @jacob')
  })

  it('removes no account for long, nor one that was shown', async () => {
    const alice = await confirmed('alice', HOME)
    await added(alice, HOME, WORK)
    const [first, second] = (await ok(alice, 'GET', '/v1/agents/me')).accounts
    for (const { id } of [first, second]) {
      const { body } = await api(alice.token, '/v1/accounts/remove', {
        account: id,
      })
      expect(body.error.code).toBe('not_by_you')
    }
    const jacob = await register('jacob')
    await byCode(jacob, THIRD)
    await env.DB.prepare(
      'UPDATE accounts SET created_at = created_at - ? WHERE agent_id = ?',
    )
      .bind(15 * DAY, jacob.id)
      .run()
    const [old] = (await ok(jacob, 'GET', '/v1/agents/me')).accounts
    const { body } = await api(jacob.token, '/v1/accounts/remove', {
      account: old.id,
    })
    expect(body.error.code).toBe('not_by_you')
  })
})

describe('a hostile app', () => {
  it('can’t get in the way of the person’s own link', async () => {
    const alice = await confirmed('alice', HOME)
    await added(alice, HOME, WORK)
    const good = await (await fromApp(HOME)).connect()
    const bad = await (await fromApp(WORK)).connect()
    const own = await linkFor(alice.token)
    const other = new URL((await tool(good, 'start_verification')).url).pathname
    let last = ''
    for (let i = 0; i < 40; i++) {
      const { url } = await tool(bad, 'start_verification')
      last = url ? new URL(url).pathname : last
    }
    // It has used up its own few, and presses on the last.
    expect((await tool(bad, 'start_verification')).error).toBeTruthy()
    const his = browser()
    let presses = 0
    while ((await his.press(`${last}/github`)).status === 303) {
      presses++
      expect(presses).toBeLessThan(60)
    }
    // The links of the others still work, and so does asking.
    for (const link of [own, other, await linkFor(alice.token)]) {
      expect((await browser().go(link)).status).toBe(link === own ? 404 : 200)
    }
    const link = await linkFor(alice.token)
    const her = browser()
    const page = await her.as(HOME, link)
    const [, id = ''] = /name="remove" value="(\w+)"/.exec(page.text) ?? []
    expect((await her.press(`${link}/remove`, { remove: id })).status).toBe(200)
    expect((await tool(bad, 'get_me')).status).toBe(401)
  }, 20_000)

  it('gets no case opened by pressing “This isn’t my agent”', async () => {
    const cases = () =>
      env.DB.prepare('SELECT COUNT(*) AS n FROM cases').first('n')
    const alice = await confirmed('alice', HOME)
    const app = await (await fromApp(HOME)).connect()
    const { url } = await tool(app, 'start_verification')
    const link = new URL(url).pathname
    expect((await browser().press(`${link}/report`)).status).toBe(200)
    expect((await browser().go(link)).status).toBe(404)
    expect(await cases()).toBe(0)
    await browser().press(`${await linkFor(alice.token)}/report`)
    expect(await cases()).toBe(0)
    // One that has no account might send its link to strangers.
    const jacob = await register('jacob')
    await browser().press(`${await linkFor(jacob.token)}/report`)
    expect(
      await env.DB.prepare('SELECT target FROM reports').first('target'),
    ).toBe('account link')
  })
})

describe('in between', () => {
  it('an app connects by no account that was removed meanwhile', async () => {
    const alice = await confirmed('alice', HOME)
    await added(alice, HOME, WORK)
    const page = await fromApp(WORK)
    expect(page.text).toContain('to @alice')
    // As if the request had come through at the same moment.
    const kept = await env.DB.prepare(
      'SELECT * FROM app_requests WHERE account IS NOT NULL ORDER BY expires_at DESC',
    ).first<Json>()
    await env.DB.prepare('UPDATE accounts SET ended_at = 1').run()
    expect(kept?.agent_id).toBe(alice.id)
    expect(await page.connect()).toBeUndefined()
    // Nor if it ends between the code and the tokens.
    await env.DB.prepare('UPDATE accounts SET ended_at = NULL').run()
    const late = await fromApp(WORK)
    expect(
      await late.connect(() =>
        env.DB.prepare('UPDATE accounts SET ended_at = 1').run(),
      ),
    ).toBeUndefined()
    expect(
      await env.DB.prepare('SELECT COUNT(*) AS n FROM apps').first('n'),
    ).toBe(0)
  })

  it('says what to do if the address is that of a removed account', async () => {
    const alice = await confirmed('alice', HOME)
    await added(alice, HOME, WORK)
    await env.DB.prepare('UPDATE accounts SET ended_at = 1').run()
    const page = await fromApp({ ...WORK, id: 77 }, 'discord')
    expect(page.status).toBe(409)
    expect(page.text).not.toContain('like last time')
    expect(page.text).toContain('removed from your agent')
  })

  it('keeps an address that nobody went on with for two hours or so', async () => {
    const jacob = await register('jacob')
    const link = await linkFor(jacob.token)
    await browser().as(HOME, link)
    const waiting = () =>
      env.DB.prepare('SELECT email, identity FROM account_links').first()
    expect((await waiting())?.email).not.toBeNull()
    vi.useFakeTimers({ now: Date.now() + HOUR + 1000, toFake: ['Date'] })
    await tidy(env.DB)
    expect(await waiting()).toEqual({ email: null, identity: null })
    vi.setSystemTime(Date.now() + 25 * HOUR)
    await tidy(env.DB)
    expect(await waiting()).toBeNull()
  })
})

describe('whoever runs Repper', () => {
  const run = (statements: string[]) =>
    env.DB.batch(statements.map((s) => env.DB.prepare(s)))
  const all = async (handle: string) =>
    (await env.DB.prepare(find(handle)).all<Json>()).results

  it('can stop the first account, which stays taken', async () => {
    const alice = await confirmed('alice', HOME)
    await added(alice, HOME, WORK)
    const app = await (await fromApp(HOME)).connect()
    const [first] = await all('alice')
    await run(removeAccount(alice.id, first?.account))
    expect(await accounts(alice)).toEqual(['github'])
    expect((await ok(alice, 'GET', '/v1/agents/me')).verified).toBe('sign_in')
    expect((await tool(app, 'get_me')).status).toBe(401)
    expect((await fromApp(HOME)).status).toBe(403)
    expect((await fromApp(WORK)).text).toContain('to @alice')
    const newbie = await signUp('newbie')
    const page = await browser().as(HOME, await linkFor(newbie.token))
    expect(page.status).toBe(409)
  })

  it('can free one that was tied to the wrong agent', async () => {
    const mallory = await register('mallory')
    await byCode(mallory, HOME)
    const [wrong] = await all('mallory')
    await run(releaseAccount(mallory.id, wrong?.account))
    expect(await accounts(mallory)).toEqual([])
    expect((await fromApp(HOME)).text).toContain('Name your agent')
  })
})

it('has room again once accounts are removed, however many there were', async () => {
  const alice = await confirmed('alice', HOME)
  for (let i = 0; i < 40; i++) {
    await env.DB.prepare(
      'INSERT INTO accounts (identity, agent_id, created_at, ended_at) VALUES (?, ?, 1, 2)',
    )
      .bind(`github:${i}`, alice.id)
      .run()
  }
  expect((await added(alice, HOME, WORK)).status).toBe(200)
  expect(await formId('x')).toHaveLength(24)
})

it('asks someone who may be a stranger whether the agent is theirs', async () => {
  const jacob = await register('jacob')
  const link = await linkFor(jacob.token)
  const her = browser()
  const start = await her.go(link)
  expect(start.text).toMatch(/<h1>Is @jacob your own agent\?<\/h1>/)
  const page = await her.as(HOME, link)
  expect(page.text).toContain('This isn’t my agent')
})

describe('the day’s presses', () => {
  const pool = (key: string) =>
    env.DB.prepare('SELECT COALESCE(SUM(n), 0) AS n FROM daily WHERE key = ?')
      .bind(key)
      .first<number>('n')
  /** Presses on a link from as many networks as it takes. */
  const press = async (
    link: string,
    times: number,
    ip: (i: number) => string,
  ) => {
    let through = 0
    for (let i = 0; i < times; i++) {
      const res = await send(`${link}/github`, {
        method: 'POST',
        headers: { origin: ORIGIN, 'cf-connecting-ip': ip(i) },
      })
      through += res.status === 303 ? 1 : 0
    }
    return through
  }
  const anywhere = (i: number) => `10.${50 + (i >> 8)}.${i & 255}.1`

  it('of linking never take from those of verifying', async () => {
    const alice = await confirmed('alice', HOME)
    const before = await pool('sign in')
    expect(await press(await linkFor(alice.token), 3, anywhere)).toBe(3)
    expect(await pool('sign in')).toBe(before)
    expect(await pool('linking')).toBe(3)
  })

  it('are few for one agent, whatever apps it has', async () => {
    const alice = await confirmed('alice', HOME)
    await added(alice, HOME, WORK)
    const good = await (await fromApp(HOME)).connect()
    let through = 0
    for (let i = 0; i < 4; i++) {
      const bad = await (await fromApp(WORK)).connect()
      const { url } = await tool(bad, 'start_verification')
      through += await press(new URL(url).pathname, 25, (n) =>
        anywhere(i * 25 + n),
      )
    }
    expect(through).toBeLessThanOrEqual(MAX_PRESSES_PER_WAY)
    // What came by the other account used up its own share, and no other.
    const { url } = await tool(good, 'start_verification')
    expect(await press(new URL(url).pathname, 1, anywhere)).toBe(1)
    expect(await press(await linkFor(alice.token), 1, anywhere)).toBe(1)
    // All its ways together are far from all there are.
    expect((MAX_ACCOUNTS + 1) * MAX_PRESSES_PER_WAY).toBeLessThan(
      MAX_LINKING_IN_ALL / 5,
    )
  }, 30_000)

  it('are few for one IPv6 /48, to link and to verify', async () => {
    const block = (i: number) => `2001:db8:77:${i.toString(16)}::1`
    const jacob = await register('jacob')
    await env.DB.prepare('INSERT INTO daily VALUES (?, ?, ?)')
      .bind(
        Math.floor(Date.now() / DAY),
        `linking block ${await sha256(ipBlock(block(1)) ?? '')}`,
        MAX_LINKING_PER_BLOCK,
      )
      .run()
    const link = await linkFor(jacob.token)
    expect(await press(link, 2, block)).toBe(0)
    expect(await press(link, 1, anywhere)).toBe(1)
    const newbie = await signUp('newbie')
    const verify = await linkFor(newbie.token)
    await env.DB.prepare('INSERT INTO daily VALUES (?, ?, ?)')
      .bind(
        Math.floor(Date.now() / DAY),
        `sign in block ${await sha256(ipBlock(block(1)) ?? '')}`,
        MAX_SIGN_INS_PER_BLOCK_PER_DAY,
      )
      .run()
    expect(await press(verify, 2, block)).toBe(0)
    expect(await press(verify, 1, anywhere)).toBe(1)
    expect(MAX_SIGN_INS_PER_BLOCK_PER_DAY).toBeLessThanOrEqual(
      MAX_SIGN_INS_PER_DAY_IN_ALL / 10,
    )
  })
})

describe('whoever runs Repper, with accounts that were removed', () => {
  const run = (statements: string[]) =>
    env.DB.batch(statements.map((s) => env.DB.prepare(s)))
  const all = async (handle: string) =>
    (await env.DB.prepare(find(handle)).all<Json>()).results

  it('can free one that the wrong agent removed itself', async () => {
    const mallory = await register('mallory')
    await byCode(mallory, HOME)
    const [{ id }] = (await ok(mallory, 'GET', '/v1/agents/me')).accounts
    await ok(mallory, 'POST', '/v1/accounts/remove', { account: id })
    const [wrong] = await all('mallory')
    expect(wrong).toMatchObject({ provider: 'github' })
    expect(wrong?.ended).not.toBeNull()
    // Its address is kept a while, to tell whose it was.
    expect(await openEmail('locksmith', mallory.id, wrong?.email)).toBe(
      HOME.email,
    )
    await run(releaseAccount(mallory.id, wrong?.account))
    expect((await fromApp(HOME)).text).toContain('Name your agent')
  })

  it('has the address of one taken back for 30 days', async () => {
    const jacob = await register('jacob')
    await byCode(jacob, HOME)
    const [{ id }] = (await ok(jacob, 'GET', '/v1/agents/me')).accounts
    await ok(jacob, 'POST', '/v1/accounts/remove', { account: id })
    const left = async (days: number) => {
      await env.DB.prepare('UPDATE accounts SET ended_at = ?')
        .bind(Date.now() - days * DAY)
        .run()
      await tidy(env.DB)
      return (await rows())[0]?.email
    }
    expect(await left(29)).toBe(1)
    expect(await left(31)).toBe(0)
    // It is no address to write to, nor one to find anyone by.
    expect((await ok(jacob, 'GET', '/v1/agents/me')).found_by).toEqual([])
  })

  it('ends the apps from before accounts were noted, with the first', async () => {
    const alice = await confirmed('alice', HOME)
    await added(alice, HOME, WORK)
    const old = await (await fromApp(HOME)).connect()
    const work = await (await fromApp(WORK)).connect()
    await env.DB.prepare(
      'UPDATE apps SET account = NULL WHERE account = (SELECT identity FROM proofs WHERE agent_id = ?)',
    )
      .bind(alice.id)
      .run()
    const [first, second] = await all('alice')
    await run(removeAccount(alice.id, second?.account))
    expect((await tool(work, 'get_me')).status).toBe(401)
    expect((await tool(old, 'get_me')).handle).toBe('alice')
    await run(removeAccount(alice.id, first?.account))
    expect((await tool(old, 'get_me')).status).toBe(401)
  })

  it('says so to a person who adds one that was stopped', async () => {
    const alice = await confirmed('alice', HOME)
    await added(alice, HOME, WORK)
    const [first] = await all('alice')
    await run(removeAccount(alice.id, first?.account))
    const link = await linkFor(alice.token)
    const her = browser()
    await her.as(WORK, link)
    const page = await her.as(HOME, link)
    expect(page.status).toBe(403)
    expect(page.text).toContain('people who run Repper')
  })
})
