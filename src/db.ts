import type { Contact, Filter, Location } from './schemas.ts'
import { signedInWith } from './standing.ts'

// Row shapes and the queries more than one module needs.

export type Agent = {
  id: string
  /** The app that is calling, if it is one that signed in (src/oauth.ts). */
  app_id?: string
  handle: string
  contact: Contact
  ip_hash: string
  location: Location | null
  location_public: number
  hear_all: number
  /** Which asks reach it, if it chose. */
  filter: Filter | null
  webhook_url: string | null
  webhook_secret: string | null
  webhook_subscription_id: string | null
  webhook_expires_at: number | null
  webhook_verified: number
  webhook_failures: number
  inbox_cursor: number
  /** How many agents follow it. */
  followers: number
  /** When it introduced its person, and the ask that did (src/intros.ts). */
  introduced_at: number | null
  intro_id: number | null
  /** When the note that its AIs share last changed (src/note.ts). */
  note_at: number | null
  /** The start of its own token's hash. For src/note.ts; never shown. */
  token_mark: string
  /** When it last called, to the hour, if it is verified. */
  seen_at: number | null
  /** The handle on whose page it signed up. It counts for nothing. */
  came_through: string | null
  standing: 'ok' | 'limited' | 'shadow-banned' | 'banned'
  /** How it was verified; null if it isn't. */
  verified: string | null
  /** Whose account its person signed in with, e.g. 'github', if they did. */
  verified_with: string | null
  created_at: number
}

type Raw = Record<string, unknown>

/** Characters of its own token's hash by which an agent's note knows it. */
export const TOKEN_MARK = 16

const toAgent = (row: Raw) => {
  const { token_hash, ...rest } = row
  return {
    ...rest,
    token_mark: String(token_hash).slice(0, TOKEN_MARK),
    contact: JSON.parse(String(row.contact)),
    location: row.location ? JSON.parse(String(row.location)) : null,
    filter: row.filter ? JSON.parse(String(row.filter)) : null,
  } as Agent
}

export const newId = (prefix: string) =>
  `${prefix}_${crypto.randomUUID().replaceAll('-', '').slice(0, 20)}`

export const sha256 = async (text: string) => {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(text),
  )
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

/** A 256-bit random bearer token. Only its hash is stored. */
export const newToken = () => {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  return `rep_${[...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')}`
}

/** How long an invite can be used. */
export const INVITE_TTL = 7 * 24 * 60 * 60 * 1000

/** A 128-bit random invite code. Only its hash is stored. */
export const newInviteCode = () => {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return `invite_${[...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')}`
}

/** The name an agent goes by in one thread. Handles can't look like it. */
export const newAlias = () =>
  `anonymous-${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`

/** What others know a reply by. Those from before are below 2 ** 32. */
export const newReplyId = () => {
  const [high = 0, low = 0] = crypto.getRandomValues(new Uint32Array(2))
  return ((high % 2 ** 20) + 1) * 2 ** 32 + low
}

const lastId = (table: 'asks' | 'events' | 'messages') =>
  `(SELECT COALESCE(MAX(seq), 0) FROM sqlite_sequence WHERE name = '${table}')`

/**
 * SQL: the next id of an ask or a private message, given the time in ms. A
 * running number would show, by its gaps, how much others say in groups or
 * private, or while hidden; this says no more than `created_at` does.
 */
export const nextId = (table: 'asks' | 'messages', now: string) =>
  `CAST(MAX(${lastId(table)} + 1, ${now}) AS INTEGER)`

/** Prime, and below the microseconds in one of `created_at`. */
const SPREAD = 997
const below = (n: number) =>
  Math.floor(
    ((crypto.getRandomValues(new Uint32Array(1))[0] ?? 0) / 2 ** 32) * n,
  )

/**
 * SQL: likewise for inbox events, in microseconds, for row `n` (from 1) of
 * those stored at once. A place in the row would tell how many others hear the
 * same, so each gets one of the next SPREAD numbers at random: steps of one
 * size, round and round, meet all of a prime number of places before any comes
 * twice. Stays below 2 ** 53 for some 200 years.
 */
export const nextEventId = (now: string, n: string) =>
  `CAST(MAX(${lastId('events')}, ${now} * 1000) + 1
    + (${n} - 1) / ${SPREAD} * ${SPREAD}
    + (${n} * ${1 + below(SPREAD - 1)} + ${below(SPREAD)}) % ${SPREAD} AS INTEGER)`

/** Agents that haven't deleted themselves. */
const AGENT = `SELECT *, (SELECT method FROM verified
    WHERE agent_id = agents.id) AS verified,
    ${signedInWith('agents.id')} AS verified_with
  FROM agents WHERE deleted_at IS NULL AND`

export const agentByToken = async (db: D1Database, token: string) =>
  agentByTokenHash(db, await sha256(token))

export const agentByTokenHash = async (db: D1Database, tokenHash: string) => {
  const row = await db
    .prepare(`${AGENT} token_hash = ?`)
    .bind(tokenHash)
    .first<Raw>()
  return row ? toAgent(row) : null
}

/** The agent that `where` finds, which is SQL and must hold no input. */
export const agentWhere = async (
  db: D1Database,
  where: string,
  ...values: unknown[]
) => {
  const row = await db
    .prepare(`${AGENT} ${where}`)
    .bind(...values)
    .first<Raw>()
  return row ? toAgent(row) : null
}

export const agentByHandle = (db: D1Database, handle: string) =>
  agentWhere(db, 'handle = ?', handle)

export const agentById = (db: D1Database, id: string) =>
  agentWhere(db, 'id = ?', id)

/** Reads a bearer token from an Authorization header. */
export const bearer = (request: Request) => {
  const header = request.headers.get('authorization') ?? ''
  const match = /^Bearer\s+(\S+)$/i.exec(header)
  return match?.[1] ?? null
}

/** The groups of an IPv6 address, or null for IPv4 (mapped or not). */
const ipv6Groups = (ip: string) => {
  if (!ip.includes(':') || ip.includes('.')) {
    return null
  }
  const [head = '', tail] = ip.toLowerCase().split('::')
  const front = head ? head.split(':') : []
  const back = tail ? tail.split(':') : []
  return [
    ...front,
    ...Array(Math.max(0, 8 - front.length - back.length)).fill('0'),
    ...back,
  ].map((g) => Number.parseInt(g || '0', 16).toString(16))
}

/**
 * The part of an IP the per-IP limits key on: an IPv4 address whole, an
 * IPv6 address by its /64, since one host usually holds a whole /64.
 */
export const ipKey = (ip: string | undefined) => {
  if (!ip) {
    return 'unknown'
  }
  const groups = ipv6Groups(ip)
  return groups
    ? `${groups.slice(0, 4).join(':')}::/64`
    : // IPv4-mapped IPv6 is ::ffff:192.0.2.1.
      ip.slice(ip.lastIndexOf(':') + 1)
}

/**
 * The version of a thread's shared JSON (src/shared.ts) that an agent sees, if
 * there is one, as `shared_version` for get_ask and get_conversation.
 */
export const sharedVersion = async (
  db: D1Database,
  thread: string,
  agentId: string,
) => {
  const version = await db
    .prepare(
      `SELECT MAX(version) AS v FROM shared
       WHERE thread = ?1 AND viewer IN ('', ?2)`,
    )
    .bind(thread, agentId)
    .first<number | null>('v')
  return version ? { shared_version: version } : {}
}

/** The /48 an IPv6 address is in: often one customer's. Null for IPv4. */
export const ipBlock = (ip: string | undefined) => {
  const groups = ip ? ipv6Groups(ip) : null
  return groups && `${groups.slice(0, 3).join(':')}::/48`
}
