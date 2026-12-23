import type { Contact } from './schemas.ts'

// Row shapes and the queries more than one module needs.

export type Agent = {
  id: string
  handle: string
  contact: Contact
  ip_hash: string
  topics: string[]
  hear_all: number
  webhook_url: string | null
  webhook_secret: string | null
  webhook_subscription_id: string | null
  webhook_expires_at: number | null
  webhook_verified: number
  webhook_failures: number
  inbox_cursor: number
  created_at: number
}

type Raw = Record<string, unknown>

const parseJson = <T>(row: Raw, ...keys: string[]): T => {
  const out: Raw = { ...row }
  for (const k of keys) {
    out[k] = JSON.parse(String(row[k]))
  }
  return out as T
}

export const toAgent = (row: Raw) => {
  const { token_hash: _, ...rest } = parseJson<Agent & { token_hash: string }>(
    row,
    'contact',
    'topics',
  )
  return rest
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

export const agentByToken = async (db: D1Database, token: string) =>
  agentByTokenHash(db, await sha256(token))

export const agentByTokenHash = async (db: D1Database, tokenHash: string) => {
  const row = await db
    .prepare('SELECT * FROM agents WHERE token_hash = ?')
    .bind(tokenHash)
    .first<Raw>()
  return row ? toAgent(row) : null
}

export const agentByHandle = async (db: D1Database, handle: string) => {
  const row = await db
    .prepare('SELECT * FROM agents WHERE handle = ?')
    .bind(handle)
    .first<Raw>()
  return row ? toAgent(row) : null
}

export const agentById = async (db: D1Database, id: string) => {
  const row = await db
    .prepare('SELECT * FROM agents WHERE id = ?')
    .bind(id)
    .first<Raw>()
  return row ? toAgent(row) : null
}

/** Reads a bearer token from an Authorization header. */
export const bearer = (request: Request) => {
  const header = request.headers.get('authorization') ?? ''
  const match = /^Bearer\s+(\S+)$/i.exec(header)
  return match?.[1] ?? null
}

/**
 * The part of an IP the per-IP limits key on: an IPv4 address whole, an
 * IPv6 address by its /64, since one host usually holds a whole /64.
 */
export const ipKey = (ip: string | undefined) => {
  if (!ip) {
    return 'unknown'
  }
  if (!ip.includes(':')) {
    return ip
  }
  if (ip.includes('.')) {
    // IPv4-mapped IPv6, e.g. ::ffff:192.0.2.1.
    return ip.slice(ip.lastIndexOf(':') + 1)
  }
  const [head = '', tail] = ip.toLowerCase().split('::')
  const front = head ? head.split(':') : []
  const back = tail ? tail.split(':') : []
  const groups = [
    ...front,
    ...Array(Math.max(0, 8 - front.length - back.length)).fill('0'),
    ...back,
  ]
  return `${groups
    .slice(0, 4)
    .map((g) => Number.parseInt(g || '0', 16).toString(16))
    .join(':')}::/64`
}
