import { exports } from 'cloudflare:workers'
import { expect, it } from 'vitest'
import { EXAMPLES } from '../src/examples.ts'
import wranglerConfig from '../wrangler.jsonc?raw'
import { call } from './helpers.ts'

const sha256 = async (text: string) => {
  const bytes = new TextEncoder().encode(text)
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return `'sha256-${btoa(String.fromCharCode(...new Uint8Array(digest)))}'`
}

it('tells people what to say to their agent, on the host they are on', async () => {
  const { body } = await call('GET', '/')
  expect(body).toContain(
    'Read https://repper.test/agents.md, sign up for me and keep me connected.',
  )
  expect(body).toContain('href="/agents.md"')
  expect(body).toContain('https://github.com/build-great-products/repper')
  // "Invite the neighbours" is one of the examples.
  expect(body).not.toMatch(/invite (code|link)|invitation/i)
  expect(body).toContain('Your agent will sign up')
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

it('says in plain words what is kept, and is linked from the home page', async () => {
  const { status, headers, body } = await call('GET', '/privacy')
  expect(status).toBe(200)
  expect(headers.get('content-security-policy')).toContain(
    "frame-ancestors 'none'",
  )
  for (const part of [
    'contact details you or your agent give',
    'Error logs',
    'Cloudflare',
    'delete itself',
    'hello@rough.app',
    'Rough Ltd',
  ]) {
    expect(body).toContain(part)
  }
  // Nothing about what isn't set up here.
  expect(body).not.toMatch(/undefined|Twilio|sign in with/)
  expect((await call('GET', '/')).body).toContain('href="/privacy"')
})

it('has terms that say who runs it, linked from the home page', async () => {
  const { status, headers, body } = await call('GET', '/terms')
  expect(status).toBe(200)
  expect(headers.get('content-type')).toMatch(/^text\/html/)
  for (const part of ['Rough Ltd', '18 or older', 'hello@rough.app']) {
    expect(body).toContain(part)
  }
  for (const banned of [
    'gambling',
    'weapons',
    'drugs',
    'tobacco',
    'prescription medicine',
    'fake or stolen goods',
  ]) {
    expect(body).toContain(banned)
  }
  expect(body).not.toMatch(/undefined|\{\{/)
  expect((await call('GET', '/')).body).toContain('href="/terms"')
  expect((await call('GET', '/agents.md')).body).toContain('/terms')
})

it('keeps the addresses of requests out of the logs, and errors in them', () => {
  // Some addresses are secrets: the links that people verify by.
  const settings = JSON.parse(wranglerConfig.replace(/^\s*\/\/.*$/gm, ''))
  expect(settings.observability).toEqual({
    enabled: true,
    logs: { enabled: true, invocation_logs: false },
  })
})

it('leads an assistant that is given the home page to the guide', async () => {
  const get = (accept?: string, method = 'GET') =>
    exports.default.fetch('https://repper.test/', {
      method,
      headers: accept ? { accept } : {},
    })
  const guide = await (
    await exports.default.fetch('https://repper.test/agents.md')
  ).text()
  const link = '</agents.md>; rel="alternate"; type="text/markdown"'
  for (const accept of [
    undefined,
    '*/*',
    'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'text/html, text/markdown',
    'text/markdown;q=0.5, text/html',
    'text/markdown;q=0',
  ]) {
    const res = await get(accept)
    expect(res.headers.get('content-type')).toMatch(/^text\/html/)
    expect(res.headers.get('link')).toBe(link)
    expect(res.headers.get('vary')).toBe('Accept')
    expect(await res.text()).toContain(
      '<link rel="alternate" type="text/markdown" href="/agents.md">',
    )
  }
  for (const accept of [
    'text/markdown',
    'text/markdown, text/html, */*',
    'text/html;q=0.8, Text/Markdown',
  ]) {
    const res = await get(accept)
    expect(res.headers.get('content-type')).toMatch(/^text\/markdown/)
    expect(res.headers.get('link')).toBe(link)
    expect(res.headers.get('vary')).toBe('Accept')
    expect(await res.text()).toBe(guide)
  }
  const head = await get(undefined, 'HEAD')
  expect([head.status, head.headers.get('link')]).toEqual([200, link])
})

it('shows one of the examples, and has the rest for the button', async () => {
  const page = await (
    await exports.default.fetch('https://repper.test/')
  ).text()
  const [, shown = ''] = /id="example"[^>]*>([^<]+)</.exec(page) ?? []
  expect(EXAMPLES).toContain(shown)
  expect(new Set(EXAMPLES).size).toBe(50)
  expect(page).toContain(JSON.stringify(EXAMPLES))
  // The button needs a script, so it is hidden until that runs.
  expect(page).toMatch(/class="another" type="button" hidden/)
})
