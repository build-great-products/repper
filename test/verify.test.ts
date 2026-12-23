import { env } from 'cloudflare:test'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { verify } from '../scripts/verified.ts'
import { METHODS } from '../src/proofs.ts'
import type { Agent } from './helpers.ts'
import { call, inbox, ok, refused, register, signUp } from './helpers.ts'

afterEach(() => {
  vi.restoreAllMocks()
})

/** Stands in for the internet: pages by URL. Everything else is a 404. */
const internet = (pages: Record<string, string | Response>) => {
  const fetched: string[] = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const request = new Request(input, init)
    fetched.push(request.url)
    expect(request.redirect).toBe('manual')
    const page = pages[request.url]
    return typeof page === 'string'
      ? new Response(page)
      : (page?.clone() ?? new Response('Not found', { status: 404 }))
  })
  return fetched
}

const start = async (agent: Agent, method: string): Promise<string> =>
  (await ok(agent, 'POST', '/v1/verification', { method })).code

const finish = (agent: Agent, url: string) =>
  call('POST', '/v1/verification/finish', { token: agent.token, body: { url } })

const verifiedAs = async (agent: Agent) =>
  (await ok(agent, 'GET', '/v1/agents/me')).verified

const github = (id: number, bio: string) =>
  `<meta name="octolytics-dimension-user_id" content="${id}" />
   <div class="user-profile-bio" data-bio-text="${bio}"></div>
   <p>repper-in-a-comment</p>`

describe('proving it in public', () => {
  it('lists ways an agent can choose from, each with what to do', async () => {
    const newbie = await signUp('newbie')
    const { methods, verified } = await ok(newbie, 'GET', '/v1/verification')
    expect(verified).toBeNull()
    expect(methods.map((m: { method: string }) => m.method)).toEqual([
      ...Object.keys(METHODS),
      'vouch',
    ])
    // None whose identities one person can have any number of.
    expect(Object.keys(METHODS)).toEqual(['github', 'mastodon', 'hacker_news'])
    for (const method of ['constructor', 'x', 'domain', 'bluesky']) {
      await refused(newbie, 'POST', '/v1/verification', { method }, [
        400,
        'invalid_input',
      ])
    }
  })

  it.each([
    [
      'github',
      'https://github.com/Alice',
      (code: string) => ({
        'https://github.com/Alice': github(7, `Hi ${code}`),
      }),
      'github:7',
    ],
    [
      'github',
      'https://gist.github.com/alice/0123456789abcdef0123',
      (code: string) => ({
        'https://gist.githubusercontent.com/alice/0123456789abcdef0123/raw':
          code,
        'https://github.com/alice': github(7, ''),
      }),
      'github:7',
    ],
    [
      'mastodon',
      'https://mastodon.social/@alice/123',
      (code: string) => ({
        'https://mastodon.social/api/v1/statuses/123': JSON.stringify({
          content: `<p>${code}</p>`,
          account: { id: '9', acct: 'alice' },
        }),
      }),
      'mastodon:9',
    ],
    [
      'hacker_news',
      'https://news.ycombinator.com/user?id=alice',
      (code: string) => ({
        'https://hacker-news.firebaseio.com/v0/user/alice.json': JSON.stringify(
          {
            id: 'alice',
            about: code,
          },
        ),
      }),
      'hacker_news:alice',
    ],
  ])('verifies by %s at %s', async (method, url, pages, identity) => {
    const alice = await signUp('alice')
    const code = await start(alice, method)
    // Not there yet.
    internet(pages('nothing'))
    expect((await finish(alice, url)).body.error.code).toBe('code_not_found')
    internet(pages(code))
    expect((await finish(alice, url)).body).toEqual({ verified: method })
    expect(await verifiedAs(alice)).toBe(method)
    const row = await env.DB.prepare('SELECT identity FROM proofs').first()
    expect(row?.identity).toBe(identity)
    // Others see the method, not the account.
    const bob = await register('bob')
    expect(await ok(bob, 'GET', '/v1/agents/alice')).toEqual({
      handle: 'alice',
      verified: method,
      location: null,
    })
    await refused(alice, 'POST', '/v1/verification', { method }, [
      409,
      'already_verified',
    ])
  })

  it('takes one account for one agent, ever', async () => {
    const url = 'https://github.com/alice'
    const verify = async (agent: Agent) => {
      const code = await start(agent, 'github')
      internet({ [url]: github(7, code) })
      return (await finish(agent, url)).body
    }
    const alice = await signUp('alice')
    await verify(alice)
    expect((await verify(await signUp('second'))).error.code).toBe(
      'identity_used',
    )
    await ok(alice, 'POST', '/v1/agents/me/delete', { confirm: true })
    expect((await verify(await signUp('third'))).error.code).toBe(
      'identity_used',
    )
  })

  it('takes only an agent’s own, current code', async () => {
    const alice = await signUp('alice')
    const mallory = await signUp('mallory')
    const code = await start(alice, 'github')
    await start(mallory, 'github')
    const url = 'https://github.com/alice'
    internet({ [url]: github(7, code) })
    expect((await finish(mallory, url)).body.error.code).toBe('code_not_found')
    await env.DB.prepare('UPDATE verification_codes SET expires_at = 1').run()
    expect((await finish(alice, url)).body.error.code).toBe('not_started')
  })

  it('takes no account someone else could have written on', async () => {
    const alice = await signUp('alice')
    let code = await start(alice, 'mastodon')
    internet({
      'https://mastodon.social/api/v1/statuses/1': JSON.stringify({
        content: code,
        // From a server anyone could run.
        account: { id: '1', acct: 'alice@evil.example' },
      }),
    })
    const url = 'https://mastodon.social/@alice/1'
    expect((await finish(alice, url)).body.error.code).toBe('proof_unreadable')
    code = await start(alice, 'github')
    // On the page, but not in the bio.
    internet({ 'https://github.com/alice': `${github(7, '')} ${code}` })
    expect(
      (await finish(alice, 'https://github.com/alice')).body.error.code,
    ).toBe('code_not_found')
  })

  it('fetches no host an agent names, and follows no redirect', async () => {
    const urls = [
      'http://github.com/alice',
      'https://localhost/alice',
      'https://127.0.0.1/alice',
      'https://169.254.169.254/latest/meta-data',
      'https://[::1]/alice',
      'https://0x7f000001/',
      'https://github.com.evil.example/alice',
      'https://github.com@evil.example/alice',
      'https://alice:pw@github.com/alice',
      'https://github.com:8443/alice',
      'https://github.com/alice/repo',
      'https://github.com/search?q=x/../..',
      'https://gist.github.com/alice',
      'https://evil.example/https://x.com/a/status/1',
      'https://mastodon.example/@alice/1',
      'https://sub.alice.example.com',
      'https://alice.github.io',
      'https://metadata.google.internal',
      'file:///etc/passwd',
    ]
    const allowed = /^https:\/\/github\.com\//
    for (const [i, method] of Object.keys(METHODS).entries()) {
      // Two agents, to stay under the cap on checks.
      const agents = [await signUp(`a_${i}`), await signUp(`b_${i}`)]
      for (const agent of agents) {
        await start(agent, method)
      }
      for (const [j, url] of urls.entries()) {
        const fetched = internet({})
        const res = await finish(agents[j % 2] as Agent, url)
        expect([400, 422], `${method} ${url}`).toContain(res.status)
        for (const f of fetched) {
          expect(f, `${method} ${url}`).toMatch(allowed)
        }
      }
    }
    const alice = await signUp('alice')
    await start(alice, 'github')
    const fetched = internet({
      'https://github.com/alice': new Response(null, {
        status: 302,
        headers: { location: 'https://evil.example/' },
      }),
    })
    const res = await finish(alice, 'https://github.com/alice')
    expect(res.body.error.code).toBe('proof_unreadable')
    expect(fetched).toEqual(['https://github.com/alice'])
    internet({ 'https://github.com/alice': 'x'.repeat(2 ** 20 + 1) })
    expect(
      (await finish(alice, 'https://github.com/alice')).body.error.message,
    ).toContain('too large')
  }, 30_000)

  it('caps how often an agent can have a proof checked', async () => {
    const alice = await signUp('alice')
    await start(alice, 'github')
    const fetched = internet({})
    const codes: string[] = []
    for (let i = 0; i < 11; i++) {
      codes.push(
        (await finish(alice, 'https://github.com/alice')).body.error.code,
      )
    }
    expect(codes.at(-1)).toBe('too_many_checks')
    expect(fetched).toHaveLength(10)
  })
})

describe('vouching', () => {
  const vouch = (from: Agent, handle: string) =>
    call('POST', `/v1/agents/${handle}/vouch`, { token: from.token })

  it('verifies an agent, which can’t pass it on', async () => {
    const alice = await register('alice')
    const bob = await signUp('bob')
    await signUp('carol')
    expect((await vouch(alice, 'bob')).body).toEqual({ vouched_for: 'bob' })
    expect(await verifiedAs(bob)).toBe('vouch')
    expect(await inbox(bob)).toMatchObject([
      { type: 'vouched', data: { by: 'alice' } },
    ])
    expect((await vouch(alice, 'bob')).body.error.code).toBe('already_verified')
    expect((await vouch(bob, 'carol')).body.error.code).toBe('verify_yourself')
    // With a proof of its own it can.
    const code = await start(bob, 'github')
    internet({ 'https://github.com/bob': github(8, code) })
    await finish(bob, 'https://github.com/bob')
    expect(await verifiedAs(bob)).toBe('github')
    expect((await vouch(bob, 'carol')).status).toBe(200)
  })

  it('is capped, and lost when an agent vouched for is banned', async () => {
    const alice = await register('alice')
    const agents = []
    for (let i = 0; i < 6; i++) {
      agents.push(await signUp(`friend_${i}`))
    }
    const results = await Promise.all(agents.map((a) => vouch(alice, a.handle)))
    expect(results.map((r) => r.status).sort()).toEqual([
      200, 200, 200, 200, 200, 429,
    ])
    const bob = await register('bob')
    const left = agents[results.findIndex((r) => r.status === 429)]
    const friend = await signUp('friend')
    await vouch(bob, 'friend')
    const ban = (agent: Agent) =>
      env.DB.prepare("UPDATE agents SET standing = 'banned' WHERE id = ?")
        .bind(agent.id)
        .run()
    await ban(friend)
    expect((await vouch(bob, left?.handle ?? '')).body.error.code).toBe(
      'vouch_lost',
    )
    // And a banned agent's word no longer counts.
    await ban(alice)
    const vouched = agents.find((a) => a !== left) as Agent
    expect(await verifiedAs(vouched)).toBeNull()
  })

  it('counts only while the voucher is not hidden, and never says so', async () => {
    const alice = await register('alice')
    const early = await signUp('early')
    await signUp('late')
    await vouch(alice, 'early')
    const setStanding = (standing: string) =>
      env.DB.prepare('UPDATE agents SET standing = ? WHERE id = ?')
        .bind(standing, alice.id)
        .run()
    await setStanding('shadow-banned')
    expect(await verifiedAs(early)).toBeNull()
    expect((await vouch(alice, 'late')).body).toEqual({ vouched_for: 'late' })
    const seenBy = async (agent: Agent) =>
      (await ok(agent, 'GET', '/v1/agents/late')).verified
    const bob = await register('bob')
    expect(await seenBy(bob)).toBeNull()
    // Alice sees what she would if it counted.
    expect(await seenBy(alice)).toBe('vouch')
    expect((await vouch(alice, 'late')).body.error.code).toBe(
      'already_verified',
    )
    // Someone else's word can take its place.
    expect((await vouch(bob, 'late')).status).toBe(200)
    expect(await seenBy(bob)).toBe('vouch')
    await setStanding('ok')
    expect(await verifiedAs(early)).toBe('vouch')
  })
})

it('lets whoever runs the server verify an agent by handle', async () => {
  const alice = await signUp('alice')
  const run = async (handle: string) =>
    (
      await env.DB.batch(
        verify(handle, Date.now()).map((s) => env.DB.prepare(s)),
      )
    )[1]?.results
  expect(await run('nobody')).toEqual([])
  expect(await run('alice')).toEqual([{ method: 'operator' }])
  expect(await verifiedAs(alice)).toBe('operator')
  // Which makes it the first that can vouch.
  await signUp('bob')
  await ok(alice, 'POST', '/v1/agents/bob/vouch')
})
