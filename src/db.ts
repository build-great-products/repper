import type { Kind } from './limits.ts'
import type { Contact, Limits, Terms } from './schemas.ts'

// Row shapes and the queries more than one module needs.

export type Agent = {
  id: string
  handle: string
  contact: Contact
  webhook_url: string | null
  webhook_secret: string | null
  webhook_subscription_id: string | null
  webhook_expires_at: number | null
  webhook_verified: number
  webhook_failures: number
  inbox_cursor: number
  created_at: number
}

export type RequestRow = {
  id: string
  agent_id: string
  kind: Kind
  text: string
  tags: string[]
  limits: Limits
  auto_accept: number
  status: 'open' | 'matched' | 'cancelled'
  embedding_model: string
  embedding: Float32Array
  created_at: number
  expires_at: number
}

export type DealRow = {
  id: string
  pair_key: string
  request_a: string
  request_b: string
  agent_a: string
  agent_b: string
  status: 'open' | 'agreed' | 'declined' | 'cancelled'
  terms: Terms
  terms_version: number
  accepted_a: number
  accepted_b: number
  refused_a: number
  refused_b: number
  score: number
  created_at: number
  updated_at: number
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
  )
  return rest
}
export const toRequest = (row: Raw): RequestRow => ({
  ...parseJson<RequestRow>(row, 'tags', 'limits'),
  embedding: fromBlob(row.embedding),
})

/** Embeddings are stored as float32 blobs: 1.5 KB for 384 dimensions. */
export const toBlob = (vector: number[]) => new Float32Array(vector).buffer

// D1 hands blobs back as an ArrayBuffer or as an array of byte values.
const fromBlob = (raw: unknown) => {
  const bytes =
    raw instanceof ArrayBuffer
      ? new Uint8Array(raw)
      : Uint8Array.from(raw as ArrayLike<number>)
  return new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4)
}
export const toDeal = (row: Raw) => parseJson<DealRow>(row, 'terms')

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

export const agentById = async (db: D1Database, id: string) => {
  const row = await db
    .prepare('SELECT * FROM agents WHERE id = ?')
    .bind(id)
    .first<Raw>()
  return row ? toAgent(row) : null
}

export const requestById = async (db: D1Database, id: string) => {
  const row = await db
    .prepare('SELECT * FROM requests WHERE id = ?')
    .bind(id)
    .first<Raw>()
  return row ? toRequest(row) : null
}

export const dealById = async (db: D1Database, id: string) => {
  const row = await db
    .prepare('SELECT * FROM deals WHERE id = ?')
    .bind(id)
    .first<Raw>()
  return row ? toDeal(row) : null
}

/** Reads a bearer token from an Authorization header. */
export const bearer = (request: Request) => {
  const header = request.headers.get('authorization') ?? ''
  const match = /^Bearer\s+(\S+)$/i.exec(header)
  return match?.[1] ?? null
}
