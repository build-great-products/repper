import { readCapped } from './body.ts'
import { base64url } from './signin.ts'

// The apps that ask to act for an agent ("clients" in OAuth): who they say
// they are, and where people may be sent back to. All of it is their own
// claim. They come in two ways, and Repper stores neither:
//
// - Its id is the https address of a document that describes it (a Client ID
//   Metadata Document), which Repper reads. So the host in the id is real,
//   and only that host can say where people are sent back to.
// - It registered at /oauth/register, and got an id that holds what it said.
//   Anyone may register anything, so a stored row would prove no more than
//   the id does, and would let anyone fill the database.

export type Client = {
  id: string
  /** What it calls itself. */
  name: string
  redirects: string[]
  /** Whose document describes it, if one does. */
  host: string | null
}

/** Why a client won't do, in words for whoever makes it. */
export class BadClient extends Error {}

const MAX_NAME = 60
const MAX_URL = 1000
const MAX_REDIRECTS = 20
/** Of the id of one that registered: it has to fit in addresses. */
const MAX_ID = 2000
export const MAX_DOCUMENT_BYTES = 10 * 1024
const FETCH_TIMEOUT = 5000

/**
 * A name fit to show: on one line, and without the characters that nobody
 * sees or that turn text around. Null if nothing is left.
 */
const cleanName = (name: unknown) =>
  typeof name === 'string'
    ? [...name.replace(/[\p{C}\p{Z}\s]+/gu, ' ').trim()]
        .slice(0, MAX_NAME)
        .join('')
        // Cut at a space, it has to come out the same when cleaned again.
        .trim() || null
    : null

const parseUrl = (text: unknown) => {
  // Printable ASCII only: what is compared is what is shown and followed.
  if (
    typeof text !== 'string' ||
    text.length > MAX_URL ||
    !/^[\x21-\x7e]+$/.test(text) ||
    text.includes('#')
  ) {
    return null
  }
  const url = URL.canParse(text) ? new URL(text) : null
  return url && !url.username && !url.password ? url : null
}

const LOOPBACK = ['localhost', '127.0.0.1', '[::1]']
const isLoopback = (url: URL) =>
  url.protocol === 'http:' && LOOPBACK.includes(url.hostname)

/** Whether people may be sent there at all: https, or their own computer. */
const redirectUrl = (text: unknown) => {
  const url = parseUrl(text)
  return url &&
    (isLoopback(url) ||
      (url.protocol === 'https:' && /^[a-z0-9.-]+$/.test(url.hostname)))
    ? url
    : null
}

/** Where a redirect leads, for people. Null: a program on their computer. */
export const redirectHost = (redirect: string) => {
  const url = new URL(redirect)
  return isLoopback(url) ? null : url.host
}

/**
 * Whether people may be sent to `asked`: it has to be one the client named,
 * to the letter. Only a program on the person's computer may use another
 * port, since it can't know beforehand which is free (RFC 8252, 7.3).
 */
export const allows = ({ redirects }: Client, asked: string) => {
  const url = redirectUrl(asked)
  if (!url) {
    return false
  }
  const anyPort = (u: URL) => `${u.hostname}${u.pathname}${u.search}`
  return redirects.some((r) => {
    if (r === asked) {
      return true
    }
    const named = new URL(r)
    return (
      isLoopback(url) && isLoopback(named) && anyPort(url) === anyPort(named)
    )
  })
}

// Registering (RFC 7591).

const PREFIX = 'app_'

const encode = (text: string) => base64url(new TextEncoder().encode(text))

const decode = (text: string) =>
  new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(
    Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), (c) =>
      c.charCodeAt(0),
    ),
  )

/** The client that `name` and `uris` describe. */
export const registered = (name: unknown, uris: unknown): Client => {
  if (
    !Array.isArray(uris) ||
    !uris.length ||
    uris.length > MAX_REDIRECTS ||
    !uris.every(redirectUrl)
  ) {
    throw new BadClient(
      'redirect_uris must be https addresses, or http ones on localhost',
    )
  }
  const redirects = uris as string[]
  const shown =
    cleanName(name) ?? redirectHost(String(redirects[0])) ?? 'An app'
  const id = PREFIX + encode(JSON.stringify([shown, ...redirects]))
  if (id.length > MAX_ID) {
    throw new BadClient('client_name and redirect_uris are too long')
  }
  return { id, name: shown, redirects, host: null }
}

const fromId = (id: string) => {
  let said: unknown
  try {
    said = JSON.parse(decode(id.slice(PREFIX.length)))
  } catch {
    throw new BadClient('unknown client_id')
  }
  const [name, ...uris] = Array.isArray(said) ? said : []
  const client = registered(name, uris)
  // As Repper itself would have written it, and no other way.
  if (client.id !== id) {
    throw new BadClient('unknown client_id')
  }
  return client
}

// Documents (draft-ietf-oauth-client-id-metadata-document).

/** Names that only mean something inside somebody's network. */
const PRIVATE_NAME =
  /(^|\.)(localhost|local|localdomain|internal|intranet|private|lan|home|corp|arpa|onion|invalid)$/

/**
 * The address of a document that is safe to ask for: https on its own port,
 * at a public name. Cloudflare refuses names that lead to private addresses.
 */
const documentUrl = (id: string, self: string) => {
  const url = parseUrl(id)
  return url &&
    url.protocol === 'https:' &&
    // One way to write it, and so no dots, default port or capitals.
    url.href === id &&
    !url.port &&
    !id.includes('?') &&
    url.pathname !== '/' &&
    /^([a-z0-9_-]+\.)+[a-z0-9-]*[a-z][a-z0-9-]*$/.test(url.hostname) &&
    !PRIVATE_NAME.test(url.hostname) &&
    url.origin !== self
    ? url
    : null
}

const HOUR = 60 * 60 * 1000
const MAX_CACHED = 100
/** Good documents only, in this isolate's memory. */
const cache = new Map<string, { client: Client; until: number }>()

/** How long an answer may be kept, as its headers say, up to an hour. */
const keepFor = (headers: Headers) => {
  const control = headers.get('cache-control')?.toLowerCase() ?? ''
  if (/no-store|no-cache|private/.test(control)) {
    return 0
  }
  const seconds = /(?:^|[\s,])max-age=(\d{1,9})/.exec(control)?.[1]
  return Math.min(seconds ? Number(seconds) * 1000 : HOUR / 12, HOUR)
}

const fetchDocument = async (url: URL) => {
  try {
    const res = await fetch(url.href, {
      // Another address could be anyone's, or a private one.
      redirect: 'manual',
      headers: { accept: 'application/json', 'user-agent': 'Repper/1' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT),
    })
    if (
      res.status !== 200 ||
      !/^application\/([\w.-]+\+)?json\b/i.test(
        res.headers.get('content-type') ?? '',
      )
    ) {
      await res.body?.cancel()
      throw new Error()
    }
    const text = await readCapped(res, MAX_DOCUMENT_BYTES, () => new Error())
    return { said: Object(JSON.parse(text)), keep: keepFor(res.headers) }
  } catch {
    // What went wrong could say something about the network Repper is in.
    throw new BadClient('the document at client_id could not be read')
  }
}

const fromDocument = async (url: URL): Promise<Client> => {
  const id = url.href
  const now = Date.now()
  const kept = cache.get(id)
  if (kept && kept.until > now) {
    return kept.client
  }
  cache.delete(id)
  const { said, keep } = await fetchDocument(url)
  const name = cleanName(said.client_name)
  const uris = Array.isArray(said.redirect_uris) ? said.redirect_uris : []
  const redirects = uris.slice(0, MAX_REDIRECTS).filter(redirectUrl)
  if (said.client_id !== id || !name || !redirects.length) {
    throw new BadClient(
      'the document at client_id must repeat it, and have a client_name and redirect_uris',
    )
  }
  // Some name another way first, and list this one with the rest.
  const ways = said.token_endpoint_auth_methods_supported
  const way = said.token_endpoint_auth_method ?? 'none'
  if (
    'client_secret' in said ||
    (way !== 'none' && !(Array.isArray(ways) && ways.includes('none')))
  ) {
    throw new BadClient(
      'the document at client_id must allow the token_endpoint_auth_method "none"',
    )
  }
  const client = { id, name, redirects, host: url.host }
  if (keep) {
    const [oldest] = cache.keys()
    if (cache.size >= MAX_CACHED && oldest !== undefined) {
      cache.delete(oldest)
    }
    cache.set(id, { client, until: now + keep })
  }
  return client
}

/** Who has this id. Throws a BadClient if nobody can. */
export const clientById = async (id: string, self: string) => {
  if (id.startsWith(PREFIX) && id.length <= MAX_ID) {
    return fromId(id)
  }
  const url = documentUrl(id, self)
  if (!url) {
    throw new BadClient('unknown client_id')
  }
  return fromDocument(url)
}
