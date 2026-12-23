import type { Contact } from './schemas.ts'

// Row shapes and the queries more than one module needs.

export type Agent = {
  id: string
  handle: string
  contact: Contact
  ip_hash: string
  topics: string[]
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

export const agentByToken = async (db: D1Database, token: string) => {
  const row = await db
    .prepare('SELECT * FROM agents WHERE token_hash = ?')
    .bind(await sha256(token))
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
