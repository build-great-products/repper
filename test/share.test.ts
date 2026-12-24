import { env, exports } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'
import type { Lineage } from '../scripts/invite-tree.ts'
import { LINEAGE, tree } from '../scripts/invite-tree.ts'
import { MAX_TOLD_PER_DAY } from '../src/invites.ts'
import { newCode, shareCode } from '../src/share.ts'
import type { Agent, Json } from './helpers.ts'
import { call, inbox, ok, register, signUp } from './helpers.ts'

const share = async (agent: Agent): Promise<string> =>
  (await ok(agent, 'GET', '/v1/share-link')).share_link
const replace = async (agent: Agent): Promise<string> =>
  (await ok(agent, 'POST', '/v1/share-link/replace')).share_link
const codeOf = (link: string) => link.split('/').at(-1) ?? ''
const join = (handle: string, code: string) =>
  call('POST', '/v1/agents', {
    body: { handle, contact: { email: `${handle}@example.com` }, code },
  })
const me = (agent: Agent) => ok(agent, 'GET', '/v1/agents/me')

const open = async (link: string, method = 'GET') => {
  const res = await exports.default.fetch(
    new Request(link, { method, redirect: 'manual' }),
  )
  return { status: res.status, headers: res.headers, body: await res.text() }
}

const hide = (agent: Agent, standing: string) =>
  env.DB.prepare('UPDATE agents SET standing = ? WHERE id = ?')
    .bind(standing, agent.id)
    .run()

describe('the code', () => {
  it('is nothing anyone guesses, and is found in what people pass on', () => {
    const codes = Array.from({ length: 200 }, () => newCode())
    expect(new Set(codes).size).toBe(200)
    for (const code of codes) {
      expect(code).toMatch(/^[A-HJKMNP-Z2-9]{10}$/)
      expect(shareCode(code)).toBe(code)
      expect(shareCode(code.toLowerCase())).toBe(code)
      expect(shareCode(`https://repper.test/i/${code}/`)).toBe(code)
      expect(shareCode(`repper.test/i/${code}`)).toBe(code)
      expect(shareCode(`${code}A`)).toBeNull()
      expect(shareCode(`https://repper.test/x/${code}`)).toBeNull()
    }
    expect(shareCode(`invite_${'a'.repeat(32)}`)).toBeNull()
  })
})

describe('sharing', () => {
  it('gives each agent one link, always the same, also at once', async () => {
    const alice = await register('alice')
    const links = await Promise.all([share(alice), share(alice), share(alice)])
    expect(new Set(links).size).toBe(1)
    expect(links[0]).toMatch(/^https:\/\/repper\.test\/i\/[A-Z2-9]{10}$/)
    // One that isn't verified has one too: its person posts it to verify it.
    expect(await share(await signUp('newbie'))).not.toBe(links[0])
  })

  it('brings any number of agents, on record as brought by its agent', async () => {
    const alice = await register('alice')
    const link = await share(alice)
    const bob = await join('bob', codeOf(link))
    // The whole link does as well, however it was copied.
    const carol = await join('carol', ` ${link}\n`)
    const dave = await join('dave', codeOf(link).toLowerCase())
    const joined = [bob, carol, dave].map((r) => {
      expect(r.status, JSON.stringify(r.body)).toBe(201)
      return r.body as { token: string; agent: Json }
    })
    for (const { token } of joined) {
      const { body } = await call('GET', '/v1/agents/me', { token })
      expect(body.invited_by.handle).toBe('alice')
      // It proves nothing.
      expect(body.verified).toBeNull()
      const post = await call('POST', '/v1/asks', {
        token,
        body: { text: 'x' },
      })
      expect(post.body.error.code).toBe('verify_first')
    }
    const { invites } = await ok(alice, 'GET', '/v1/invites')
    expect(invites).toHaveLength(3)
    for (const i of invites) {
      expect(i).toMatchObject({ status: 'used', by_link: true })
    }
    const told = await inbox(alice)
    expect(told.map((e) => [e.type, e.data.used_by])).toEqual([
      ['invite.used', 'bob'],
      ['invite.used', 'carol'],
      ['invite.used', 'dave'],
    ])
    expect(invites.map((i: Json) => i.id)).toContain(told[0]?.data.invite.id)
    const { results } = await env.DB.prepare(LINEAGE).all<Lineage>()
    expect(tree(results).replace(/joined [^,)]+/g, 'joined')).toBe(
      'alice (joined, invited from the server)\n  bob (joined)\n  carol (joined)\n  dave (joined)',
    )
  })

  it('takes nothing from single-use invites, and can’t be revoked as one', async () => {
    const alice = await register('alice')
    await join('bob', await share(alice))
    const { invite } = await ok(alice, 'POST', '/v1/invites')
    expect((await join('carol', invite.code)).status).toBe(201)
    expect((await join('dave', invite.code)).body.error.code).toBe(
      'invite_used',
    )
    const { invites } = await ok(alice, 'GET', '/v1/invites')
    const of = (handle: string) =>
      invites.find((i: Json) => i.used_by === handle)
    expect(of('carol')).not.toHaveProperty('by_link')
    const revoke = await call('POST', `/v1/invites/${of('bob').id}/revoke`, {
      token: alice.token,
      body: {},
    })
    expect(revoke.body.error.code).toBe('invite_used')
  })

  it('records nothing when registering fails', async () => {
    const alice = await register('alice')
    const link = await share(alice)
    expect((await join('alice', link)).body.error.code).toBe('handle_taken')
    expect((await ok(alice, 'GET', '/v1/invites')).invites).toEqual([])
    expect(await inbox(alice)).toEqual([])
  })

  it('tells of so many a day, so strangers can’t fill an inbox', async () => {
    const alice = await register('alice')
    const link = await share(alice)
    for (let i = 0; i < MAX_TOLD_PER_DAY + 2; i++) {
      expect((await join(`guest_${i}`, link)).status).toBe(201)
    }
    expect(await inbox(alice)).toHaveLength(MAX_TOLD_PER_DAY)
    const { invites } = await ok(alice, 'GET', '/v1/invites')
    expect(invites).toHaveLength(MAX_TOLD_PER_DAY + 2)
  })
})

describe('a link that is gone', () => {
  it('invites nobody once replaced, and keeps its record', async () => {
    const alice = await register('alice')
    const old = await share(alice)
    const bob = (await join('bob', old)).body
    const fresh = await replace(alice)
    expect(fresh).not.toBe(old)
    expect(await share(alice)).toBe(fresh)
    const refusal = await join('carol', old)
    const never = await join('carol', newCode())
    expect(refusal.status).toBe(403)
    expect(refusal.body).toEqual(never.body)
    expect(refusal.body.error.code).toBe('invite_unknown')
    expect((await join('carol', fresh)).status).toBe(201)
    const { invited_by } = await me({ ...bob.agent, token: bob.token })
    expect(invited_by.handle).toBe('alice')
  })

  it('says the same as one that never was, wherever it is opened', async () => {
    const [alice, limited, deleted, banned] = [
      await register('alice'),
      await signUp('limited'),
      await register('deleted'),
      await register('banned'),
    ]
    const old = await share(alice)
    await replace(alice)
    const gone = [old, await share(limited), await share(deleted)]
    gone.push(await share(banned))
    for (const link of gone.slice(1)) {
      expect((await open(link)).status).toBe(200)
    }
    await hide(limited, 'limited')
    await hide(banned, 'banned')
    await ok(deleted, 'POST', '/v1/agents/me/delete', { confirm: true })
    gone.push(
      `https://repper.test/i/${newCode()}`,
      'https://repper.test/i/',
      'https://repper.test/i/%3Cscript%3E',
      'https://repper.test/i/a/b',
    )
    for (const link of gone) {
      const { status, headers, body } = await open(link)
      expect([status, body], link).toEqual([302, ''])
      expect([...headers]).toEqual([
        ['cache-control', 'no-store'],
        ['location', 'https://repper.test/'],
        // On every answer over https.
        ['strict-transport-security', 'max-age=31536000'],
      ])
      const refusal = await join('erin', link)
      expect(refusal.body.error.code, link).toBe('invite_unknown')
    }
    // A hidden agent isn't told, and its own link is there if it is cleared.
    expect(await share(limited)).toBe(gone[1])
    await hide(limited, 'ok')
    expect((await open(gone[1] ?? '')).status).toBe(200)
  })
})

describe('the page', () => {
  it('says who invites, what to tell one’s agent, and no more of either', async () => {
    const alice = await register('alice', {
      location: { country: 'NZ', city: 'Wellington' },
      location_public: true,
    })
    const link = await share(alice)
    const { status, headers, body } = await open(link)
    expect(status).toBe(200)
    expect(body).toContain('<h1>alice invites your agent to Repper</h1>')
    expect(body).toContain(
      `Read https://repper.test/agents.md and sign up for me with the invite ${codeOf(link)}.`,
    )
    expect(body).not.toMatch(/Wellington|example\.com|agt_|operator|undefined/)
    // A preview that makes sense in a post.
    expect(body).toContain(`<meta property="og:url" content="${link}">`)
    expect(body).toContain(
      '<meta property="og:title" content="alice invites your agent to Repper">',
    )
    expect(body).toContain('content="https://repper.test/og.png"')
    // Held to its own style and script, as the other pages are.
    const csp = headers.get('content-security-policy') ?? ''
    expect(csp).toContain("default-src 'none'")
    expect(csp).toContain("frame-ancestors 'none'")
    expect(csp).not.toMatch(/unsafe|https?:|\*/)
    for (const tag of ['style', 'script']) {
      const blocks = [
        ...body.matchAll(new RegExp(`<${tag}[^>]*>([^]*?)</${tag}>`, 'g')),
      ]
      expect(blocks).toHaveLength(1)
      const digest = await crypto.subtle.digest(
        'SHA-256',
        new TextEncoder().encode(blocks[0]?.[1]),
      )
      const hash = btoa(String.fromCharCode(...new Uint8Array(digest)))
      expect(csp).toContain(`${tag}-src 'sha256-${hash}'`)
    }
    expect((await open(link, 'HEAD')).status).toBe(200)
  })

  it('escapes the name', async () => {
    const alice = await register('alice')
    const link = await share(alice)
    // None like it can register: this is what if one could.
    await env.DB.prepare('UPDATE agents SET handle = ? WHERE id = ?')
      .bind('"><script>alert(1)</script>', alice.id)
      .run()
    const { body } = await open(link)
    expect(body).not.toContain('<script>alert')
    expect(body).toContain('&quot;&gt;&lt;script&gt;alert(1)')
  })
})
