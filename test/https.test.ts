import { exports } from 'cloudflare:workers'
import { expect, it } from 'vitest'
import { openLive, register } from './helpers.ts'

// Repper answers over https only, but for a copy on one's own computer.

const go = (url: string, init: RequestInit = {}) =>
  exports.default.fetch(
    new Request(url, { redirect: 'manual', ...init }) as Request,
  )

it('leads pages over plain http on to https', async () => {
  for (const method of ['GET', 'HEAD']) {
    const res = await go('http://repper.test/i/abc?a=1&b=2', { method })
    expect(res.status).toBe(308)
    expect(res.headers.get('location')).toBe(
      'https://repper.test/i/abc?a=1&b=2',
    )
    expect(await res.text()).toBe('')
  }
})

it('refuses the rest there, a good token too', async () => {
  const alice = await register('alice')
  const authorization = `Bearer ${alice.token}`
  for (const [path, init] of [
    ['/v1/agents/me', { headers: { authorization } }],
    ['/mcp', { method: 'POST', headers: { authorization }, body: '{}' }],
    ['/v1/agents', { method: 'POST', body: '{}' }],
    ['/oauth/token', { method: 'POST', body: 'grant_type=refresh_token' }],
    ['/v1/agents/me', { method: 'DELETE' }],
  ] as [string, RequestInit][]) {
    const res = await go(`http://repper.test${path}`, init)
    expect(res.status).toBe(403)
    expect(res.headers.get('location')).toBeNull()
    const { error } = (await res.json()) as { error: { code: string } }
    expect(error.code).toBe('https_only')
  }
})

it('has browsers come back over https', async () => {
  for (const path of ['/', '/agents.md', '/privacy', '/v1/nothing', '/mcp']) {
    const res = await go(`https://repper.test${path}`)
    expect(res.headers.get('strict-transport-security')).toBe(
      'max-age=31536000',
    )
  }
  // And a socket still opens.
  const { closed } = await openLive((await register('alice')).token)
  expect(closed).toBeInstanceOf(Promise)
})

it('lets a copy on one’s own computer be', async () => {
  for (const host of ['localhost:8787', '127.0.0.1:8787', '[::1]:8787']) {
    const res = await go(`http://${host}/agents.md`)
    expect(res.status).toBe(200)
    expect(res.headers.get('strict-transport-security')).toBeNull()
  }
  // Only by its whole name.
  expect((await go('http://localhost.repper.test/')).status).toBe(308)
})
