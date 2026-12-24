import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  allows,
  BadClient,
  clientById,
  MAX_DOCUMENT_BYTES,
  redirectHost,
  registered,
} from '../src/clients.ts'
import type { Json } from './helpers.ts'

const SELF = 'https://repper.test'
const BACK = 'https://app.example/callback'

let n = 0
/** An address that no test used before, since good documents are kept. */
const fresh = () => {
  n += 1
  return `https://client${n}.example/oauth/client.json`
}
let asked: Request[] = []
let answer: (url: string) => Response | Promise<Response>
const document = (id: string, more: Json = {}): Json => ({
  client_id: id,
  client_name: 'Example',
  redirect_uris: [BACK],
  ...more,
})

beforeEach(() => {
  asked = []
  answer = (url) => Response.json(document(url))
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const request = new Request(input, init)
    asked.push(request)
    return answer(request.url)
  })
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('the document of a client', () => {
  it('is read from its id, without following redirects', async () => {
    const id = fresh()
    expect(await clientById(id, SELF)).toEqual({
      id,
      name: 'Example',
      redirects: [BACK],
      host: new URL(id).host,
    })
    expect(asked.map((r) => [r.url, r.redirect])).toEqual([[id, 'manual']])
    expect(asked[0]?.signal).toBeTruthy()
  })

  it.each([
    'http://client.example/c.json',
    'https://client.example',
    'https://client.example/',
    'https://client.example:8443/c.json',
    'https://client.example:443/c.json',
    'https://CLIENT.example/c.json',
    'https://client.example./c.json',
    'https://user:pass@client.example/c.json',
    'https://client.example/c.json#x',
    'https://client.example/c.json?x=1',
    'https://client.example/a/../c.json',
    'https://client.example/c d.json',
    'https://127.0.0.1/c.json',
    'https://127.1/c.json',
    'https://0x7f.0.0.1/c.json',
    'https://2130706433/c.json',
    'https://10.0.0.1/c.json',
    'https://169.254.169.254/latest/meta-data',
    'https://[::1]/c.json',
    'https://[::ffff:10.0.0.1]/c.json',
    'https://localhost/c.json',
    'https://intranet/c.json',
    'https://a.localhost/c.json',
    'https://metadata.google.internal/c.json',
    'https://printer.local/c.json',
    'https://repper.test/agents.md',
    'javascript:alert(1)',
    'file:///etc/passwd',
    'nonsense',
    '',
  ])('is never asked for at %s', async (id) => {
    await expect(clientById(id, SELF)).rejects.toThrow(BadClient)
    expect(asked).toEqual([])
  })

  it.each<[string, (url: string) => Response | Promise<Response>]>([
    ['another id', (id) => Response.json(document(`${id}x`))],
    ['no name', (id) => Response.json(document(id, { client_name: ' ' }))],
    [
      'no redirects',
      (id) => Response.json(document(id, { redirect_uris: [] })),
    ],
    [
      'only bad redirects',
      (id) =>
        Response.json(document(id, { redirect_uris: ['http://app.example/'] })),
    ],
    ['a secret', (id) => Response.json(document(id, { client_secret: 'x' }))],
    [
      'a key to sign with only',
      (id) =>
        Response.json(
          document(id, { token_endpoint_auth_method: 'private_key_jwt' }),
        ),
    ],
    ['a redirect', () => Response.redirect('https://10.0.0.1/', 302)],
    ['not found', (id) => Response.json(document(id), { status: 404 })],
    [
      'a web page',
      (id) =>
        new Response(JSON.stringify(document(id)), {
          headers: { 'content-type': 'text/html' },
        }),
    ],
    [
      'no JSON',
      () =>
        new Response('{', { headers: { 'content-type': 'application/json' } }),
    ],
    ['null', () => Response.json(null)],
    [
      'too much',
      (id) =>
        Response.json(document(id, { more: 'x'.repeat(MAX_DOCUMENT_BYTES) })),
    ],
    ['nothing', () => Promise.reject(new Error('10.0.0.1 refused'))],
  ])('is refused with %s, and asked for anew', async (_, bad) => {
    const id = fresh()
    answer = bad
    const error = await clientById(id, SELF).catch((e) => e)
    expect(error).toBeInstanceOf(BadClient)
    expect(error.message).not.toContain('10.0.0.1')
    answer = (url) => Response.json(document(url))
    expect((await clientById(id, SELF)).name).toBe('Example')
    expect(asked).toHaveLength(2)
  })

  it('may prefer a key, if it can do without', async () => {
    const id = fresh()
    answer = (url) =>
      Response.json(
        document(url, {
          token_endpoint_auth_method: 'private_key_jwt',
          token_endpoint_auth_methods_supported: ['none', 'private_key_jwt'],
        }),
      )
    expect((await clientById(id, SELF)).id).toBe(id)
  })

  it('is kept as long as it says, but an hour at most', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const keep = async (control: string | null, seconds: number) => {
      const id = fresh()
      asked = []
      answer = (url) =>
        Response.json(document(url), {
          headers: control ? { 'cache-control': control } : {},
        })
      await clientById(id, SELF)
      vi.setSystemTime(Date.now() + seconds * 1000)
      await clientById(id, SELF)
      return asked.length === 1
    }
    expect(await keep('public, max-age=600', 599)).toBe(true)
    expect(await keep('public, max-age=600', 601)).toBe(false)
    expect(await keep('max-age=999999999', 3599)).toBe(true)
    expect(await keep('max-age=999999999', 3601)).toBe(false)
    expect(await keep(null, 299)).toBe(true)
    expect(await keep(null, 301)).toBe(false)
    expect(await keep('no-store, max-age=600', 1)).toBe(false)
  })

  it('makes room for others once many are kept', async () => {
    const first = fresh()
    await clientById(first, SELF)
    for (let i = 0; i < 100; i++) {
      await clientById(fresh(), SELF)
    }
    asked = []
    await clientById(first, SELF)
    expect(asked).toHaveLength(1)
  })
})

describe('a client that registers', () => {
  it('gets an id that holds what it said, and nothing else is one', async () => {
    const made = registered('Café 🦊', [BACK, 'http://localhost:1234/cb'])
    expect(await clientById(made.id, SELF)).toEqual(made)
    expect(made.id).toMatch(/^app_[\w-]+$/)
    const forged = (said: unknown) =>
      `app_${btoa(JSON.stringify(said)).replaceAll('=', '')}`
    for (const id of [
      `${made.id}A`,
      made.id.slice(0, -2),
      'app_',
      'app_!!!',
      forged({}),
      forged(['Evil']),
      forged(['Evil', 'javascript:alert(1)']),
      forged(['Evil', 'http://app.example/']),
      // Spelled in another way than Repper would.
      forged(['  Evil', BACK]),
      forged(['x'.repeat(61), BACK]),
    ]) {
      await expect(clientById(id, SELF), id).rejects.toThrow(BadClient)
    }
    expect(asked).toEqual([])
  })

  it('can come back with a name that is cut at a space', async () => {
    const made = registered(`${'x'.repeat(59)} and more`, [BACK])
    expect(made.name).toBe('x'.repeat(59))
    expect(await clientById(made.id, SELF)).toEqual(made)
  })

  it('is shown under a name on one line, with nothing hidden in it', () => {
    const name = (said: unknown) => registered(said, [BACK]).name
    expect(name(' Claude\n\t\u202e\u200bevil\u0000 ')).toBe('Claude evil')
    expect([...name('🦊'.repeat(100))]).toHaveLength(60)
    expect(name('\u200b')).toBe('app.example')
    expect(name(undefined)).toBe('app.example')
    expect(registered(null, ['http://127.0.0.1/']).name).toBe('An app')
  })

  it.each([
    'http://app.example/',
    'http://10.0.0.1/',
    'javascript:alert(1)',
    'data:text/html,x',
    'cursor://callback',
    'https://app.example/#x',
    'https://a:b@app.example/',
    'https://app.example/\n',
    'https://a;frame-ancestors/',
    'http://localhost.evil.example/',
    '//app.example',
    '',
    7,
  ])('can’t have people sent to %s', (uri) => {
    expect(() => registered('x', [BACK, uri])).toThrow(BadClient)
  })

  it('names one address or more, and not too many', () => {
    expect(() => registered('x', [])).toThrow(BadClient)
    expect(() => registered('x', BACK)).toThrow(BadClient)
    const many = Array.from({ length: 21 }, (_, i) => `https://a.example/${i}`)
    expect(() => registered('x', many)).toThrow(BadClient)
    expect(() =>
      registered('x', [`https://a.example/${'x'.repeat(980)}`, BACK]),
    ).not.toThrow()
    expect(() =>
      registered(
        'x',
        [1, 2].map((i) => `https://a.example/${i}${'x'.repeat(900)}`),
      ),
    ).toThrow('too long')
  })
})

describe('where people are sent back to', () => {
  it('is an address the client named, to the letter', () => {
    const client = registered('x', ['https://app.example/cb?a=1'])
    expect(allows(client, 'https://app.example/cb?a=1')).toBe(true)
    for (const other of [
      'https://app.example/cb',
      'https://app.example/cb?a=1&b=2',
      'https://app.example/cb?a=1#x',
      'https://app.example/cb/?a=1',
      'https://app.example:8443/cb?a=1',
      'https://APP.example/cb?a=1',
      'https://app.example/x/../cb?a=1',
      'https://evil.example/cb?a=1',
      'http://app.example/cb?a=1',
      '',
    ]) {
      expect(allows(client, other), other).toBe(false)
    }
  })

  it('may have any port on the person’s own computer, and only there', () => {
    const client = registered('x', [
      'http://localhost/callback',
      'http://127.0.0.1:1/callback',
      'http://[::1]/callback',
    ])
    for (const good of [
      'http://localhost:51234/callback',
      'http://127.0.0.1:51234/callback',
      'http://[::1]:51234/callback',
    ]) {
      expect(allows(client, good), good).toBe(true)
    }
    for (const bad of [
      'http://localhost:51234/other',
      'http://localhost:51234/callback?x=1',
      'https://localhost:51234/callback',
      'http://127.0.0.2/callback',
      'http://localhost.evil.example/callback',
      'http://localhost@evil.example/callback',
    ]) {
      expect(allows(client, bad), bad).toBe(false)
    }
    const only = registered('x', ['http://localhost/callback'])
    expect(allows(only, 'http://127.0.0.1/callback')).toBe(false)
  })

  it('is told to people as a host, or as their own computer', () => {
    expect(redirectHost('https://app.example:8443/x')).toBe('app.example:8443')
    expect(redirectHost('https://xn--pple-43d.example/')).toBe(
      'xn--pple-43d.example',
    )
    expect(redirectHost('http://127.0.0.1:999/x')).toBeNull()
  })
})
