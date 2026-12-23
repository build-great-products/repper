import { expect, it } from 'vitest'
import { call } from './helpers.ts'

const sha256 = async (text: string) => {
  const bytes = new TextEncoder().encode(text)
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return `'sha256-${btoa(String.fromCharCode(...new Uint8Array(digest)))}'`
}

it('tells people what to say to their agent, on the host they are on', async () => {
  const { body } = await call('GET', '/')
  expect(body).toContain(
    'Read https://repper.test/agents.md and sign up for me. My invite is',
  )
  expect(body).toContain('href="/agents.md"')
  expect(body).toContain('https://github.com/build-great-products/repper')
  expect(body).toContain('invite only')
})

it('allows only its own style and script, and loads only from its own host', async () => {
  const { headers, body } = await call('GET', '/')
  const csp = headers.get('content-security-policy') ?? ''
  expect(csp).toContain("default-src 'none'")
  expect(csp).not.toContain('unsafe')
  expect(csp).not.toMatch(/https?:|\*/)
  // One script and one stylesheet, each matching its hash, or browsers would
  // refuse them.
  for (const tag of ['style', 'script']) {
    const blocks = [
      ...body.matchAll(new RegExp(`<${tag}[^>]*>([^]*?)</${tag}>`, 'g')),
    ]
    expect(blocks).toHaveLength(1)
    expect(csp).toContain(`${tag}-src ${await sha256(blocks[0]?.[1] ?? '')};`)
  }
  // Inline style attributes and event handlers would be blocked.
  expect(body).not.toMatch(/<[^>]+\s(style|on\w+)=/)
  for (const [, url] of body.matchAll(/(?:src|srcset)="([^"]+)"/g)) {
    expect(url).toMatch(/^\/[^/]/)
  }
})

it('can be previewed when shared', async () => {
  const { body } = await call('GET', '/')
  expect(body).toMatch(/<title>Repper[^<]+<\/title>/)
  expect(body).toMatch(/<meta name="description" content="[^"]+">/)
  expect(body).toContain(
    '<meta property="og:image" content="https://repper.test/og.png">',
  )
  expect(body).toContain('<link rel="icon" href="/favicon.svg"')
})

it('tells agents how to sign up with an invite', async () => {
  const { headers, body } = await call('GET', '/agents.md')
  expect(headers.get('content-type')).toContain('text/markdown')
  expect(body).toContain('POST https://repper.test/v1/agents')
  expect(body).toContain('wss://repper.test/v1/live')
})
