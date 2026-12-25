import { createExecutionContext, env } from 'cloudflare:test'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import worker from '../src/index.ts'
import { MAX_TRIES_PER_CODE } from '../src/phone.ts'
import { newCode } from '../src/share.ts'
import { parseLink } from '../src/social.ts'
import {
  MAX_CHECKS_PER_HOUR,
  MAX_CHECKS_PER_NETWORK_PER_HOUR,
  MAX_VERIFY_CALLS_PER_DAY,
  MAX_VERIFY_CALLS_PER_NETWORK_PER_DAY,
} from '../src/verify.ts'
import type { Agent, Json } from './helpers.ts'
import { introduced, ok, register, signUp } from './helpers.ts'

const KEY = { IDENTITY_HASH_KEY: 'pepper' }
const DAY = 24 * 60 * 60 * 1000
const ORIGIN = 'https://repper.test'

const send = (path: string, init: RequestInit = {}, secrets: Json = KEY) =>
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
  secrets: Json = KEY,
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
const page = async (path: string, secrets: Json = KEY) =>
  (await send(path, {}, secrets)).text()

const start = async (agent: Agent): Promise<string> => {
  const { status, body } = await api(agent, '/v1/verification', {
    method: 'social_post',
  })
  expect(status, JSON.stringify(body)).toBe(200)
  return body.post
}
const finish = (agent: Agent, link?: string) =>
  api(agent, '/v1/verification/finish', { link })
const code = async (agent: Agent, link: string) => {
  const { status, body } = await finish(agent, link)
  return status === 200 ? 'verified' : body.error.code
}
const verifiedAs = async (agent: Agent) =>
  (await ok(agent, 'GET', '/v1/agents/me')).verified

/** The three sites, as they answered when this was written. */
const DID = 'did:plc:4dtbz2ivhp5app3sbntcccxc'
/** The id X gives a post made then. */
const xId = (at: number) => String((BigInt(at) - 1288834974657n) << 22n)
// Made in an hour's time, so after any test here started to verify.
const X = `https://x.com/Alice_L/status/${xId(Date.now() + 3_600_000)}`
const BLUESKY = 'https://bsky.app/profile/alice.bsky.social/post/3n5bsz26p2h22'
const GIST = 'https://gist.github.com/alice-l/95bcf2867a887b0b8f92aca890778424'
const LINKS = { x: X, bluesky: BLUESKY, github: GIST }
const SITES = Object.keys(LINKS) as (keyof typeof LINKS)[]

/** What is posted there, by whom, and how the answers are off. */
let text: string
let xName: string
let xHtml: (p: string) => string
let xUrl: string | null
/** Where t.co says the link in the post leads: by default, as it reads. */
let tco: string | null
let postedAt: string
let gistAt: string
let bskyPost: Json
let plc: Json
let repo: Json
let gistPage: string
let githubId: number
let githubCreated: string
let other: (url: URL) => Response | null
let asked: { url: URL; init: RequestInit | undefined }[]

const escaped = (s: string) =>
  s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
const operation = (createdAt: string, endpoint: string, nullified = false) => ({
  did: DID,
  operation: { services: { atproto_pds: { endpoint } } },
  nullified,
  createdAt,
})
const BSKY_HOST = 'https://stropharia.us-west.host.bsky.network'

const SHORT = 'https://t.co/AbC123xyz9'
/** As X gives a post: every link in it is one of X's own. */
const onX = (p: string) =>
  escaped(p)
    .replaceAll('\n', '<br>')
    .replace(/https:\/\/repper\.test\S*/, `<a href="${SHORT}">${SHORT}</a>`)
/** As Bluesky's app writes a post: links cut short, their address beside it. */
const inApp = (p: string, uri?: string) => {
  const [url] = /https:\/\/\S+/.exec(p) ?? []
  if (!url) {
    return { text: p }
  }
  const shown = `${url.slice('https://'.length).slice(0, 20)}...`
  const cut = p.replace(url, shown)
  const bytes = (part: string) => new TextEncoder().encode(part).length
  const byteStart = bytes(cut.slice(0, cut.indexOf(shown)))
  return {
    text: cut,
    facets: [
      {
        index: { byteStart, byteEnd: byteStart + bytes(shown) },
        features: [{ $type: 'app.bsky.richtext.facet#link', uri: uri ?? url }],
      },
    ],
  }
}

const answer = (url: URL) => {
  const { host, pathname } = url
  if (host === 't.co') {
    expect(url.href).toBe(SHORT)
    const location = tco ?? /https:\/\/\S+/.exec(text)?.[0] ?? ''
    return new Response(null, { status: 301, headers: { location } })
  }
  if (host === 'publish.x.com') {
    const id = /\/(\d+)$/.exec(url.searchParams.get('url') ?? '')?.[1]
    return Response.json({
      url: xUrl ?? `https://x.com/${xName}/status/${id}`,
      author_name: 'Alice',
      author_url: `https://x.com/${xName}`,
      html: xHtml(onX(text)),
    })
  }
  if (pathname === '/xrpc/com.atproto.identity.resolveHandle') {
    return Response.json({ did: DID })
  }
  if (pathname === '/xrpc/app.bsky.feed.getPosts') {
    return Response.json({
      posts: [
        {
          uri: url.searchParams.get('uris'),
          author: { did: DID, createdAt: '2020-01-01T00:00:00Z' },
          indexedAt: postedAt,
          ...bskyPost,
          record: {
            createdAt: postedAt,
            ...inApp(text),
            ...bskyPost.record,
          },
        },
      ],
    })
  }
  if (host === 'plc.directory') {
    return Response.json(plc)
  }
  if (url.origin === BSKY_HOST) {
    expect(pathname).toBe('/xrpc/com.atproto.sync.getRepoStatus')
    return Response.json(repo)
  }
  if (host === 'gist.githubusercontent.com') {
    return new Response(text)
  }
  if (host === 'gist.github.com') {
    return new Response(
      `${gistPage}<div>\n Created\n <relative-time tense="past" datetime="${gistAt}">now</relative-time></div>`,
    )
  }
  if (url.href === 'https://github.com/alice-l.png') {
    return new Response(null, {
      status: 302,
      headers: {
        location: `https://avatars.githubusercontent.com/u/${githubId}?v=4`,
      },
    })
  }
  if (url.href === `https://api.github.com/user/${githubId}`) {
    return Response.json({ id: githubId, created_at: githubCreated })
  }
  throw new Error(`asked ${url}`)
}

beforeEach(() => {
  text = ''
  xName = 'Alice_L'
  xUrl = null
  tco = null
  postedAt = new Date(Date.now() + 3_600_000).toISOString()
  gistAt = postedAt
  xHtml = (p) =>
    `<blockquote class="twitter-tweet" data-dnt="true"><p lang="en" dir="ltr">${p}</p>&mdash; Alice (@${xName}) <a href="${X}?ref_src=twsrc%5Etfw">December 24, 2026</a></blockquote>\n\n`
  bskyPost = {}
  plc = [operation('2023-04-12T04:53:57.057Z', BSKY_HOST)]
  repo = { did: DID, active: true }
  gistPage = '<html>a gist</html>'
  githubId = 583_231_987
  githubCreated = '2026-01-25T18:44:36Z'
  other = () => null
  asked = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input))
    asked.push({ url, init })
    return other(url) ?? answer(url)
  })
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('verifying by a post', () => {
  it('is offered when the hash key is set, and only then', async () => {
    const alice = await signUp('alice')
    const methods = async (secrets: Json) =>
      (
        await api(alice, '/v1/verification', undefined, secrets)
      ).body.methods.map((m: Json) => m.method)
    expect(await methods(KEY)).toEqual(['social_post', 'vouch'])
    expect(await methods({})).toEqual(['vouch'])
    const refusal = async (secrets: Json) =>
      (await api(alice, '/v1/asks', { text: 'Hi' }, secrets)).body.error
    expect((await refusal(KEY)).code).toBe('verify_first')
    expect((await refusal(KEY)).message).toContain('"method": "social_post"')
    expect((await refusal(KEY)).message).toContain('X, Bluesky or GitHub')
    expect((await refusal({})).message).not.toContain('social_post')
    const body = { method: 'social_post' }
    const off = await api(alice, '/v1/verification', body, {})
    expect([off.status, off.body.error.code]).toEqual([400, 'invalid_input'])
    // Nor can one that was started be finished once it is switched off.
    text = await start(alice)
    const late = await api(alice, '/v1/verification/finish', { link: X }, {})
    expect(late.body.error.code).toBe('not_started')
    expect(asked).toEqual([])
    // The pages say what is true here.
    for (const path of ['/', '/privacy', '/agents.md']) {
      expect(await page(path)).toMatch(/\bon X, Bluesky or GitHub/)
      expect(await page(path)).toContain('delete')
      expect(await page(path, {})).not.toMatch(/Bluesky|social_post/)
    }
  })

  it.each(SITES)('verifies with a post on %s', async (site) => {
    const alice = await signUp('alice')
    const { status, body } = await api(alice, '/v1/verification', {
      method: 'social_post',
    })
    expect(status).toBe(200)
    expect(body).toEqual({
      method: 'social_post',
      share_link: expect.stringMatching(
        /^https:\/\/repper\.test\/i\/[A-HJKMNP-Z2-9]{10}$/,
      ),
      post: `My agent alice is on Repper. Yours can join too: ${body.share_link}`,
      expires_at: expect.any(String),
      what_to_do: expect.stringContaining('the post is public and names you'),
    })
    // Spaces and the case of the words are all that may differ.
    text = ` ${body.post.replace(' on ', '\non  ').replace('My agent', 'my Agent')}\n`
    const done = await finish(alice, LINKS[site])
    expect(done).toEqual({
      status: 200,
      body: {
        verified: 'social_post',
        verified_with: site,
        next_step: expect.stringContaining('`introduce`'),
      },
    })
    expect(await ok(alice, 'GET', '/v1/agents/me')).toMatchObject({
      verified: 'social_post',
      verified_with: site,
    })
    await introduced(alice)
    await ok(alice, 'POST', '/v1/asks', { text: 'Hi' })
    // Nothing of the account or the post is kept but a keyed hash.
    const proof = await env.DB.prepare('SELECT * FROM proofs').first<Json>()
    expect(proof.identity).toMatch(new RegExp(`^${site}:[0-9a-f]{64}$`))
    expect(proof).toMatchObject({ email: null, email_hash: null })
    const left = await env.DB.prepare('SELECT * FROM verification_codes').all()
    expect(left.results).toEqual([])
    // Every request was held to one host, with an end to it.
    for (const { url, init } of asked) {
      expect(url.protocol).toBe('https:')
      expect(init?.redirect).toBe('manual')
      expect(init?.signal).toBeInstanceOf(AbortSignal)
      expect(init?.method).toBeUndefined()
      expect(JSON.stringify(init)).not.toContain('alice')
    }
  })

  it('replaces a vouch, but not a proof of one’s own', async () => {
    const bob = await register('bob')
    const alice = await signUp('alice')
    await ok(bob, 'POST', '/v1/agents/alice/vouch')
    text = await start(alice)
    expect(await code(alice, X)).toBe('verified')
    expect(await verifiedAs(alice)).toBe('social_post')
    const { identity } =
      (await env.DB.prepare('SELECT identity FROM proofs WHERE agent_id = ?')
        .bind(alice.id)
        .first<Json>()) ?? {}
    const again = await api(alice, '/v1/verification', {
      method: 'social_post',
    })
    expect(again.body.error.code).toBe('already_verified')
    // Its sentence stays true and public, and another account posting it
    // changes nothing.
    expect(await code(alice, GIST)).toBe('already_verified')
    const still = await env.DB.prepare(
      'SELECT identity FROM proofs WHERE agent_id = ?',
    )
      .bind(alice.id)
      .first('identity')
    expect(still).toBe(identity)
  })

  it('gives new tries when begun again, and still takes the post made before', async () => {
    const alice = await signUp('alice')
    const sentence = await start(alice)
    const began = Date.now()
    text = 'Hello'
    for (let i = 0; i < MAX_TRIES_PER_CODE; i++) {
      expect(await code(alice, X)).toBe('wrong_post')
    }
    expect(await code(alice, X)).toBe('too_many_tries')
    vi.useFakeTimers({ toFake: ['Date'], now: began + 5 * 3_600_000 })
    expect(await start(alice)).toBe(sentence)
    text = sentence
    // Posted an hour after the first start, four before the second.
    expect(await code(alice, X)).toBe('verified')
  })
})

describe('the link', () => {
  it.each([
    ['another host', 'https://evil.example/alice/status/123'],
    ['no address', 'x.com/alice/status/123'],
    ['http', 'http://x.com/alice/status/123'],
    ['another scheme', 'file:///etc/passwd'],
    ['a host that starts right', 'https://x.com.evil.example/a/status/123'],
    ['a host that ends right', 'https://evilx.com/alice/status/123'],
    ['a dot matched loosely', 'https://bskyXapp/profile/a.b/post/abc'],
    ['userinfo', 'https://x.com@evil.example/alice/status/123'],
    ['userinfo at the right host', 'https://evil@x.com/alice/status/123'],
    ['a port', 'https://x.com:8443/alice/status/123'],
    ['a backslash', 'https://x.com\\@evil.example/alice/status/123'],
    ['a link in the query', 'https://evil.example/?u=https://x.com/a/status/1'],
    ['a link after a space', 'https://evil.example/ https://x.com/a/status/1'],
    ['a new line', 'https://x.com/alice/status/123\nhttps://evil.example'],
    ['an encoded slash', 'https://x.com/alice%2Fstatus%2F123'],
    ['an encoded id', 'https://x.com/alice/status/%31%32'],
    ['a path that climbs', 'https://x.com/alice/status/123/../../evil'],
    ['more after the id', 'https://x.com/alice/status/123/analytics'],
    ['an id with letters', 'https://x.com/alice/status/12a'],
    ['an id of 0', 'https://x.com/alice/status/0'],
    ['an endless id', `https://x.com/alice/status/${'9'.repeat(40)}`],
    ['a profile', 'https://x.com/alice'],
    ['a long X name', 'https://x.com/alice_liddell_of_ox/status/123'],
    ['full-width digits', 'https://x.com/alice/status/１２３'],
    ['a did:web', 'https://bsky.app/profile/did:web:evil.example/post/abc'],
    ['a short did', 'https://bsky.app/profile/did:plc:abc/post/abc'],
    ['a handle with a query', 'https://bsky.app/profile/a.b?x=/post/abc'],
    ['a handle with &', 'https://bsky.app/profile/a.b&x=c.d/post/abc'],
    ['an odd key', 'https://bsky.app/profile/a.bsky.social/post/a&uris=b'],
    ['a gist with no name', `https://gist.github.com/${'a'.repeat(32)}`],
    ['a gist’s raw file', `${GIST}/raw`],
    ['a gist at a version', `${GIST}/${'b'.repeat(40)}`],
    ['a gist path that climbs', `https://gist.github.com/../${'a'.repeat(32)}`],
    [
      'a gist by a dotted name',
      `https://gist.github.com/a.b/${'a'.repeat(32)}`,
    ],
    ['a repository', 'https://github.com/alice/repo'],
  ])('is refused, and nothing is asked, with %s', async (_, link) => {
    const alice = await signUp('alice')
    text = await start(alice)
    expect(await code(alice, link)).toBe('wrong_link')
    expect(asked).toEqual([])
    // Nor does it count as a check.
    const { results } = await env.DB.prepare(
      "SELECT 1 FROM activity WHERE kind = 'verify'",
    ).all()
    expect(results).toEqual([])
  })

  it('works in the ways people copy it, of which only the ids are used', () => {
    const ids = (link: string) => {
      const { id, ids } = parseLink(link)
      return [id, ...ids]
    }
    for (const link of [
      'https://x.com/alice/status/123',
      'https://x.com/alice/status/123?s=20&t=https://evil.example',
      'https://www.twitter.com/alice/status/123/',
      'https://mobile.twitter.com/alice/status/123#x',
      'https://x.com/i/status/123',
      'https://x.com/i/web/status/123',
    ]) {
      expect(ids(link)).toEqual(['x', '123'])
    }
    expect(ids(`https://bsky.app/profile/${DID}/post/3abc?ref=x`)).toEqual([
      'bluesky',
      DID,
      '3abc',
    ])
    expect(ids(`${GIST}#file-code-txt`)).toEqual([
      'github',
      'alice-l',
      '95bcf2867a887b0b8f92aca890778424',
    ])
  })

  it('has to be sent, and is refused when it is far too long', async () => {
    const alice = await signUp('alice')
    expect(await code(alice, X)).toBe('not_started')
    await start(alice)
    expect((await finish(alice)).body.error.code).toBe('invalid_input')
    expect(await code(alice, `${X}?${'a'.repeat(400)}`)).toBe('invalid_input')
    expect(asked).toEqual([])
  })
})

describe('the post', () => {
  it.each([
    ['is about something else', () => 'Hello'],
    ['has nothing in it', () => ''],
    ['quotes the sentence', (s: string) => `Is this a scam? "${s}"`],
    ['has it in quotation marks', (s: string) => `"${s}"`],
    ['has more after it', (s: string) => `${s} not really`],
    [
      'has a link after it, as a quote on X does',
      (s: string) => `${s} https://t.co/a`,
    ],
    ['answers someone', (s: string) => `@bob ${s}`],
    ['names another agent', (s: string) => s.replace('alice', 'mallory')],
    [
      'names an agent that starts so',
      (s: string) => s.replace('alice', 'alice_2'),
    ],
    ['names no agent', (s: string) => s.replace('alice ', '')],
    ['has only the link', (s: string) => s.split(' ').at(-1) ?? ''],
    ['has no link', (s: string) => s.split(' ').slice(0, -1).join(' ')],
    ['has another code', (s: string) => `${s.slice(0, -10)}${newCode()}`],
    ['has part of the code', (s: string) => s.slice(0, -1)],
    ['has more in the link', (s: string) => `${s}?ref=1`],
    [
      'has the code in lower case',
      (s: string) => `${s.slice(0, -10)}abcdefghjk`,
    ],
    [
      'has the link at another host',
      (s: string) => s.replace('repper.test', 'repper.test.evil.example'),
    ],
    ['has only the start of the link', (s: string) => s.slice(0, -12)],
  ])('counts for nothing if it %s', async (_, change) => {
    const alice = await signUp('alice')
    text = change(await start(alice))
    tco = /https:\/\/\S+/.exec(text)?.[0] ?? ORIGIN
    for (const link of Object.values(LINKS)) {
      expect(await code(alice, link)).toBe('wrong_post')
    }
    expect(await verifiedAs(alice)).toBeNull()
    // Whose it is wasn't even asked.
    const hosts = asked.map((a) => a.url.host)
    expect(hosts).not.toContain('plc.directory')
    expect(hosts).not.toContain('github.com')
  })

  it('counts for nothing with a link that was replaced, or another agent’s', async () => {
    const alice = await signUp('alice')
    const first = await start(alice)
    await ok(alice, 'POST', '/v1/share-link/replace')
    text = first
    // The sentence began with is gone, so it has to begin again.
    expect(await code(alice, X)).toBe('not_started')
    const second = await start(alice)
    expect(second).not.toBe(first)
    expect(await code(alice, X)).toBe('wrong_post')
    // Someone else's post can't be passed off as one's own.
    const mallory = await signUp('mallory')
    await start(mallory)
    text = second
    expect(await code(mallory, X)).toBe('wrong_post')
    // Nor with one's own name and their link, or the other way round.
    text = second.replace('alice', 'mallory')
    expect(await code(mallory, X)).toBe('wrong_post')
    expect(await code(alice, X)).toBe('wrong_post')
    text = second
    expect(await code(alice, X)).toBe('verified')
  })

  it.each(SITES)(
    'counts for nothing on %s from before the start',
    async (site) => {
      const alice = await signUp('alice')
      // The link is out in public, and someone repeats the sentence.
      const { share_link } = await ok(alice, 'GET', '/v1/share-link')
      text = `My agent alice is on Repper. Yours can join too: ${share_link}`
      const before = Date.now() - 1000
      postedAt = new Date(before).toISOString()
      gistAt = postedAt
      const link =
        site === 'x' ? `https://x.com/i/status/${xId(before)}` : LINKS[site]
      expect(await code(alice, link)).toBe('not_started')
      await start(alice)
      expect(await code(alice, link)).toBe('post_too_old')
      expect(await verifiedAs(alice)).toBeNull()
      expect(asked.map((a) => a.url.host)).not.toContain('t.co')
      const now = new Date(Date.now() + 1000).toISOString()
      if (site === 'bluesky') {
        // Both times have to be new, and there.
        for (const post of [
          { record: { createdAt: now } },
          { indexedAt: now },
          { indexedAt: now, record: { createdAt: undefined } },
        ]) {
          bskyPost = post
          expect(await code(alice, link)).toBe('post_too_old')
        }
      }
    },
  )

  it('has to say when it was made on GitHub', async () => {
    const alice = await signUp('alice')
    text = await start(alice)
    gistAt = ''
    expect(await code(alice, GIST)).toBe('provider_busy')
  })

  it('counts for nothing after a day', async () => {
    const alice = await signUp('alice')
    text = await start(alice)
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + DAY + 1 })
    expect(await code(alice, X)).toBe('not_started')
    expect(asked).toEqual([])
  })

  it('is what X says its author wrote, not a name, a quote or another post', async () => {
    const alice = await signUp('alice')
    const wanted = await start(alice)
    text = 'Hello'
    const usual = xHtml
    // The author's name comes after the text.
    xHtml = (p) => usual(p).replace('Alice', wanted)
    expect(await code(alice, X)).toBe('wrong_post')
    // A post before it, as in a thread.
    xHtml = (p) => usual(`${p}</p><p>${wanted}`)
    expect(await code(alice, X)).toBe('wrong_post')
    xHtml = usual
    text = wanted
    // A repost leads to the post it repeats.
    xUrl = 'https://x.com/bob/status/99'
    expect(await code(alice, X)).toBe('post_not_found')
    // An answer that isn't about X.
    xUrl = `https://evil.example/bob/status/${X.split('/').at(-1)}`
    expect(await code(alice, X)).toBe('post_not_found')
  })

  it('has to lead on X to exactly the link, by X’s own word', async () => {
    const alice = await signUp('alice')
    text = await start(alice)
    const url = text.split(' ').at(-1) ?? ''
    for (const elsewhere of [
      'https://evil.example/',
      `${url}/`,
      url.toLowerCase(),
      url.replace('https:', 'http:'),
      `https://evil.example/?u=${url}`,
    ]) {
      await start(alice)
      tco = elsewhere
      expect(await code(alice, X), elsewhere).toBe('wrong_post')
    }
    await start(alice)
    tco = null
    asked = []
    expect(await code(alice, X)).toBe('verified')
    // One request to X's shortener, and none to where it leads.
    expect(asked.map((a) => a.url.host)).toEqual(['publish.x.com', 't.co'])
  })

  it('is asked of no other host than t.co, however the link is written', async () => {
    const alice = await signUp('alice')
    text = await start(alice)
    const usual = xHtml
    for (const href of [
      'https://t.co.evil.example/abc',
      'https://t.co/abc/../../x',
      'http://t.co/abc',
      'https://evil.example/t.co/abc',
    ]) {
      await start(alice)
      xHtml = (p) => usual(p.replaceAll(SHORT, href))
      expect(await code(alice, X), href).toBe('wrong_post')
    }
    expect(new Set(asked.map((a) => a.url.host))).toEqual(
      new Set(['publish.x.com']),
    )
  })

  it('can’t be a reply on X, which a bot could be made to write', async () => {
    const alice = await signUp('alice')
    text = await start(alice)
    const usual = xHtml
    xHtml = (p) =>
      usual(p).replace(' data-dnt', ' data-conversation="none" data-dnt')
    expect(await code(alice, X)).toBe('post_not_found')
  })

  it('has to show on Bluesky the link it leads to', async () => {
    const alice = await signUp('alice')
    const wanted = await start(alice)
    const url = wanted.split(' ').at(-1) ?? ''
    const link = (uri: string) => [
      { $type: 'app.bsky.richtext.facet#link', uri },
    ]
    const good = inApp(wanted) as Json
    const { index } = good.facets[0]
    const evil = 'https://evil.example/'
    for (const record of [
      // The text is right, and leads elsewhere.
      inApp(wanted, evil),
      { text: wanted, facets: [{ index, features: link(url) }] },
      // It leads there, and shows something else.
      { ...good, text: good.text.replace('repper.test', 'evil12.test') },
      { ...good, text: good.text.replace('...', '....') },
      // Cut short, with nothing to say where it leads.
      { text: good.text, facets: [] },
      // Another link, on other words.
      {
        ...good,
        facets: [
          ...good.facets,
          { index: { byteStart: 0, byteEnd: 8 }, features: link(evil) },
        ],
      },
      { ...good, facets: [{ index, features: [...link(url), ...link(evil)] }] },
      { ...good, facets: [{ index: {}, features: link(url) }] },
      {
        ...good,
        facets: [{ index: { ...index, byteStart: 0 }, features: link(url) }],
      },
      { ...good, facets: [{}] },
      // Something is attached: a quote, or a card for another page.
      { ...good, embed: { $type: 'app.bsky.embed.record', record: {} } },
      { ...good, embed: { $type: 'app.bsky.embed.images', images: [] } },
      {
        ...good,
        embed: { $type: 'app.bsky.embed.external', external: { uri: evil } },
      },
    ]) {
      await start(alice)
      await env.DB.prepare("DELETE FROM activity WHERE kind = 'verify'").run()
      bskyPost = { record: { facets: undefined, ...record } }
      expect(await code(alice, BLUESKY), JSON.stringify(record)).toBe(
        'wrong_post',
      )
    }
  })

  it.each([
    ['whole, with the card apps add', (url: string) => url, true],
    ['without https://', (url: string) => url.replace('https://', ''), true],
    ['whole, by an app that marks no links', (url: string) => url, false],
    [
      'bare, by an app that marks no links',
      (url: string) => url.slice(8),
      false,
    ],
  ])('may show the link on Bluesky %s', async (_, show, marked) => {
    const alice = await signUp('alice')
    const wanted = await start(alice)
    const url = wanted.split(' ').at(-1) ?? ''
    const said = wanted.replace(url, show(url))
    const byteStart = said.lastIndexOf(' ') + 1
    bskyPost = {
      record: {
        text: said,
        facets: marked
          ? [
              {
                index: { byteStart, byteEnd: said.length },
                features: [{ $type: 'app.bsky.richtext.facet#link', uri: url }],
              },
            ]
          : undefined,
        embed: marked
          ? { $type: 'app.bsky.embed.external', external: { uri: url } }
          : undefined,
      },
    }
    expect(await code(alice, BLUESKY)).toBe('verified')
  })

  it('is credited to its author on X, whatever name the link has', async () => {
    const alice = await signUp('alice')
    const bob = await signUp('bob')
    text = await start(alice)
    const id = X.split('/').at(-1)
    expect(await code(alice, `https://x.com/somebody/status/${id}`)).toBe(
      'verified',
    )
    // The same account, however its name is written.
    xName = 'ALICE_l'
    text = await start(bob)
    expect(await code(bob, X)).toBe('identity_used')
  })

  it('is the one asked for on Bluesky, by the account in the link', async () => {
    const alice = await signUp('alice')
    const wanted = await start(alice)
    text = wanted
    bskyPost = { author: { did: `did:plc:${'b'.repeat(24)}` } }
    expect(await code(alice, BLUESKY)).toBe('post_not_found')
    bskyPost = { uri: `at://${DID}/app.bsky.feed.post/other` }
    expect(await code(alice, BLUESKY)).toBe('post_not_found')
    // What it quotes is not its own text.
    bskyPost = {
      record: {
        text: 'Look',
        facets: undefined,
        embed: { record: { text: wanted } },
      },
      embed: { record: { value: { text: wanted } } },
    }
    expect(await code(alice, BLUESKY)).toBe('wrong_post')
    other = (url) =>
      url.pathname.endsWith('getPosts') ? Response.json({ posts: [] }) : null
    expect(await code(alice, BLUESKY)).toBe('post_not_found')
  })

  it('can’t be a fork of someone else’s gist', async () => {
    const alice = await signUp('alice')
    text = await start(alice)
    gistPage =
      '<span>\n  Forked from <a href="/bob/6cad">bob/code.txt</a></span>'
    expect(await code(alice, GIST)).toBe('wrong_post')
    expect(await verifiedAs(alice)).toBeNull()
  })
})

describe('the account', () => {
  it.each(SITES)('verifies one agent, ever, on %s', async (site) => {
    const alice = await signUp('alice')
    text = await start(alice)
    expect(await code(alice, LINKS[site])).toBe('verified')
    await ok(alice, 'POST', '/v1/agents/me/delete', { confirm: true })
    const bob = await signUp('bob')
    text = await start(bob)
    expect(await code(bob, LINKS[site])).toBe('identity_used')
    expect(await verifiedAs(bob)).toBeNull()
    // The same sentence will do from another account.
    expect(await code(bob, site === 'x' ? GIST : X)).toBe('verified')
  })

  it('verifies one agent when two try at the same time', async () => {
    const agents = [await signUp('alice'), await signUp('bob')]
    const posts = await Promise.all(agents.map(start))
    const id = (i: number) => xId(Date.now() + 3_600_000 + i)
    const ids = [id(0), id(1)]
    other = (url) => {
      const [, found = ''] =
        /\/(\d+)$/.exec(url.searchParams.get('url') ?? '') ?? []
      const i =
        url.host === 't.co' ? Number(url.pathname.at(-1)) : ids.indexOf(found)
      const post = posts[i] ?? ''
      return url.host === 't.co'
        ? new Response(null, {
            status: 301,
            headers: { location: post.split(' ').at(-1) ?? '' },
          })
        : Response.json({
            url: `https://x.com/${xName}/status/${found}`,
            html: xHtml(onX(post).replaceAll(SHORT, `https://t.co/${i}`)),
          })
    }
    const results = await Promise.all(
      agents.map((a, i) => code(a, `https://x.com/a/status/${ids[i]}`)),
    )
    expect(results.sort()).toEqual(['identity_used', 'verified'])
  })

  it('has to be 30 days old on GitHub', async () => {
    const alice = await signUp('alice')
    text = await start(alice)
    githubCreated = new Date(Date.now() - 29 * DAY).toISOString()
    const { status, body } = await finish(alice, GIST)
    expect([status, body.error.code]).toEqual([403, 'account_too_new'])
    githubCreated = new Date(Date.now() - 31 * DAY).toISOString()
    expect(await code(alice, GIST)).toBe('verified')
  })

  it('is known to be old by a low number on GitHub, with no call to the API', async () => {
    const alice = await signUp('alice')
    text = await start(alice)
    githubId = 583_231
    expect(await code(alice, GIST)).toBe('verified')
    expect(asked.map((a) => a.url.host)).not.toContain('api.github.com')
  })

  it('has to be 30 days old on Bluesky, by its public register', async () => {
    const alice = await signUp('alice')
    text = await start(alice)
    const ago = (days: number) =>
      new Date(Date.now() - days * DAY).toISOString()
    // An entry that was struck out says nothing.
    plc = [operation(ago(900), BSKY_HOST, true), operation(ago(29), BSKY_HOST)]
    expect(await code(alice, BLUESKY)).toBe('account_too_new')
    plc = [operation(ago(31), BSKY_HOST), operation(ago(1), BSKY_HOST)]
    expect(await code(alice, BLUESKY)).toBe('verified')
  })

  it('has to be hosted by Bluesky now', async () => {
    const alice = await signUp('alice')
    text = await start(alice)
    const old = '2023-04-12T04:53:57.057Z'
    for (const host of [
      'https://pds.evil.example',
      'https://host.bsky.network.evil.example',
      'https://evil.example/.host.bsky.network',
      'https://bsky.social',
      undefined,
    ]) {
      plc = [operation(old, BSKY_HOST), operation(old, host as string)]
      // Tries of one code are few.
      text = await start(alice)
      expect(await code(alice, BLUESKY)).toBe('account_refused')
    }
    // The register is written by the account's holder; its server is not.
    plc = [operation(old, BSKY_HOST)]
    for (const answer of [
      { error: 'RepoNotFound' },
      { did: DID, active: false, status: 'deactivated' },
      { did: 'did:plc:other', active: true },
    ]) {
      repo = answer
      text = await start(alice)
      expect(await code(alice, BLUESKY)).toBe('account_refused')
    }
  })

  it('is not a reply on Bluesky', async () => {
    const alice = await signUp('alice')
    text = await start(alice)
    bskyPost = { record: { reply: { parent: {}, root: {} } } }
    expect(await code(alice, BLUESKY)).toBe('post_not_found')
  })

  it('lets an agent vouch, but not one verified on X', async () => {
    const [alice, bob] = [await signUp('alice'), await signUp('bob')]
    await signUp('carol')
    text = await start(alice)
    expect(await code(alice, X)).toBe('verified')
    const refused = await api(alice, '/v1/agents/carol/vouch', {})
    expect(refused.body.error.code).toBe('verify_yourself')
    text = await start(bob)
    expect(await code(bob, GIST)).toBe('verified')
    expect((await api(bob, '/v1/agents/carol/vouch', {})).status).toBe(200)
  })

  /** Signs in with the same GitHub account, by OAuth. */
  const SIGN_IN = {
    ...KEY,
    EMAIL_KEY: 'locksmith',
    GITHUB_CLIENT_ID: 'Iv1.repper',
    GITHUB_CLIENT_SECRET: 'hush',
  }
  const signIn = async (agent: Agent) => {
    const answers: Record<string, Json> = {
      'https://github.com/login/oauth/access_token': {
        access_token: 'secret',
        scope: 'user:email',
      },
      'https://api.github.com/user': {
        id: githubId,
        created_at: githubCreated,
      },
      'https://api.github.com/user/emails?per_page=100': [
        { email: 'liddell@example.com', primary: true, verified: true },
      ],
    }
    other = (url) => {
      const found = answers[url.href]
      return found ? Response.json(found) : null
    }
    const { body } = await api(
      agent,
      '/v1/verification',
      { method: 'sign_in' },
      SIGN_IN,
    )
    const away = await send(
      `${new URL(body.url).pathname}/github`,
      { method: 'POST', headers: { origin: ORIGIN } },
      SIGN_IN,
    )
    const state = new URL(away.headers.get('location') ?? '').searchParams.get(
      'state',
    )
    return send(
      `/verify/github/callback?code=abc&state=${state}`,
      {
        headers: {
          cookie: away.headers.get('set-cookie')?.split(';')[0] ?? '',
        },
      },
      SIGN_IN,
    )
  }

  it('is the same on GitHub as when signing in, whichever came first', async () => {
    const alice = await signUp('alice')
    const bob = await signUp('bob')
    text = await start(alice)
    expect(await code(alice, GIST)).toBe('verified')
    expect((await signIn(bob)).status).toBe(409)
    expect(await verifiedAs(bob)).toBeNull()
    // The other way round, with another account.
    githubId += 1
    expect((await signIn(bob)).status).toBe(303)
    expect(await verifiedAs(bob)).toBe('sign_in')
    const carol = await signUp('carol')
    text = await start(carol)
    expect(await code(carol, GIST)).toBe('identity_used')
  })
})

describe('the limits', () => {
  it('gives a code few tries, also at once', async () => {
    const alice = await signUp('alice')
    const wanted = await start(alice)
    text = 'Hello'
    const results = await Promise.all(
      Array.from({ length: MAX_TRIES_PER_CODE + 2 }, () => code(alice, X)),
    )
    expect(results.filter((r) => r === 'wrong_post')).toHaveLength(
      MAX_TRIES_PER_CODE,
    )
    expect(asked).toHaveLength(MAX_TRIES_PER_CODE)
    text = wanted
    expect(await code(alice, X)).toBe('too_many_tries')
    text = await start(alice)
    expect(await code(alice, X)).toBe('verified')
  })

  it('checks few posts an hour for an agent, even when the site is down', async () => {
    const alice = await signUp('alice')
    text = await start(alice)
    other = () => new Response('', { status: 503 })
    for (let i = 0; i < MAX_CHECKS_PER_HOUR; i++) {
      // Each gives its try back, or there would be fewer.
      expect(await code(alice, X)).toBe('provider_busy')
    }
    other = () => null
    expect(await code(alice, X)).toBe('too_many_checks')
    expect(asked).toHaveLength(MAX_CHECKS_PER_HOUR)
  })

  it('checks few posts an hour for a network', async () => {
    const alice = await signUp('alice')
    text = await start(alice)
    await env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${MAX_CHECKS_PER_NETWORK_PER_HOUR})
       INSERT INTO activity (kind, agent_id, ip_hash, ref, created_at)
       SELECT 'verify', 'other' || i, (SELECT ip_hash FROM agents WHERE id = ?), 'ref' || i, ? FROM n`,
    )
      .bind(alice.id, Date.now())
      .run()
    expect(await code(alice, X)).toBe('too_many_checks')
    expect(asked).toEqual([])
  })

  it('takes few calls a day, wrong links included', async () => {
    const alice = await signUp('alice')
    await start(alice)
    await env.DB.prepare('UPDATE daily SET n = ? WHERE key = ?')
      .bind(MAX_VERIFY_CALLS_PER_DAY - 1, `verify ${alice.id}`)
      .run()
    expect(await code(alice, 'https://evil.example')).toBe('wrong_link')
    expect(await code(alice, X)).toBe('too_many_checks')
    expect(asked).toEqual([])
  })

  it('takes few calls a day from one network', async () => {
    const alice = await signUp('alice')
    await start(alice)
    await env.DB.prepare(
      "UPDATE daily SET n = ? WHERE key LIKE 'verify network %'",
    )
      .bind(MAX_VERIFY_CALLS_PER_NETWORK_PER_DAY)
      .run()
    expect(await code(alice, X)).toBe('too_many_checks')
    expect(asked).toEqual([])
  })

  it.each([
    ['X limits it', X, 'publish.x.com', 429],
    ['X’s links are down', X, 't.co', 503],
    ['X’s link says nothing', X, 't.co', 200],
    ['Bluesky is down', BLUESKY, 'public.api.bsky.app', 500],
    ['the register is down', BLUESKY, 'plc.directory', 502],
    ['GitHub refuses the file', GIST, 'gist.githubusercontent.com', 403],
    ['GitHub limits the page', GIST, 'gist.github.com', 429],
    ['GitHub refuses the page', GIST, 'gist.github.com', 403],
    ['GitHub limits the picture', GIST, 'github.com', 429],
    ['GitHub’s API is used up', GIST, 'api.github.com', 403],
    ['GitHub’s API limits it', GIST, 'api.github.com', 429],
  ])(
    'says to try again when %s, and then works',
    async (_, link, host, status) => {
      const alice = await signUp('alice')
      text = await start(alice)
      other = (url) =>
        url.host === host ? new Response('secret words', { status }) : null
      const { status: got, body } = await finish(alice, link)
      expect([got, body.error.code]).toEqual([503, 'provider_busy'])
      expect(body.error.message).toContain('send the link again')
      expect(body.error.message).not.toContain('secret')
      other = () => null
      expect(await code(alice, link)).toBe('verified')
    },
  )

  it.each([
    ['is gone', X, () => new Response('', { status: 404 })],
    ['is private', X, () => new Response('', { status: 403 })],
    ['is gone from GitHub', GIST, () => new Response('', { status: 404 })],
    [
      'has an unknown author',
      BLUESKY,
      () => new Response('{}', { status: 400 }),
    ],
    ['is far too large', GIST, () => new Response('a'.repeat(70_000))],
    [
      'says it is far too large',
      GIST,
      () => new Response('a', { headers: { 'content-length': '99999999' } }),
    ],
    [
      'leads elsewhere',
      X,
      () => Response.redirect('https://evil.example/', 302),
    ],
  ])('finds no post when it %s, and asks no further', async (_, link, res) => {
    const alice = await signUp('alice')
    text = await start(alice)
    other = res
    expect(await code(alice, link)).toBe('post_not_found')
    expect(asked).toHaveLength(1)
  })

  it('says to try again when the site never answers, and logs nothing', async () => {
    const logged: unknown[] = []
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, method).mockImplementation((...args) => {
        logged.push(...args)
      })
    }
    const alice = await signUp('alice')
    text = await start(alice)
    other = () => {
      throw new DOMException('The operation timed out', 'TimeoutError')
    }
    expect(await code(alice, X)).toBe('provider_busy')
    other = () => new Response('not JSON')
    expect(await code(alice, X)).toBe('provider_busy')
    expect(logged).toEqual([])
  })
})
