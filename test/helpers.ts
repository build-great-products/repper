import { env, exports } from 'cloudflare:workers'
import { Validator } from '@cfworker/json-schema'
import { expect } from 'vitest'
import { z } from 'zod'

import { INVITE_TTL, newId, newInviteCode, sha256 } from '../src/db.ts'
import { ErrorOutput } from '../src/responses.ts'
import { route } from '../src/rest.ts'

// Calls the real Worker and registers agents for tests.

const ORIGIN = 'https://repper.test'

export type Agent = { id: string; handle: string; token: string }

// Response bodies are checked field by field in the tests.
// biome-ignore lint/suspicious/noExplicitAny: loose JSON from the Worker
export type Json = any

let ip = 0

/**
 * Checks a response against what OpenAPI says of it, and that it holds
 * nothing the description leaves out.
 */
const expectDescribed = (
  method: string,
  path: string,
  status: number,
  body: Json,
) => {
  const match = route(method, path.split('?')[0] ?? '')
  if (!match || typeof match === 'string') {
    return
  }
  const schema = status < 400 ? match.op.output : ErrorOutput
  const { valid, errors } = new Validator(
    z.toJSONSchema(schema) as object,
    '2020-12',
  ).validate(body)
  expect(valid, `${method} ${path}: ${JSON.stringify(errors)}`).toBe(true)
}

export const call = async (
  method: string,
  path: string,
  options: {
    token?: string
    body?: unknown
    ip?: string
    accept?: string
  } = {},
) => {
  ip += 1
  const res = await exports.default.fetch(
    new Request(`${ORIGIN}${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        // A fresh IP per call keeps the per-IP registration limit out of the
        // way unless a test sets one.
        'cf-connecting-ip': options.ip ?? `10.0.${ip >> 8}.${ip & 255}`,
        ...(options.accept ? { accept: options.accept } : {}),
        ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
      },
      body:
        options.body === undefined ? undefined : JSON.stringify(options.body),
    }),
  )
  const text = await res.text()
  let body: Json = text
  try {
    body = JSON.parse(text)
  } catch {
    // Not JSON (the landing page).
  }
  expectDescribed(method, path, res.status, body)
  return { status: res.status, headers: res.headers, body }
}

/** Makes an invite as the server's operator does, and returns its code. */
export const newInvite = async (expiresAt = Date.now() + INVITE_TTL) => {
  const code = newInviteCode()
  await env.DB.prepare(
    'INSERT INTO invites (id, code_hash, created_at, expires_at) VALUES (?, ?, ?, ?)',
  )
    .bind(newId('inv'), await sha256(code), expiresAt - INVITE_TTL, expiresAt)
    .run()
  return code
}

/** An agent that signed up by itself, and so isn't verified. */
export const signUp = async (
  handle: string,
  extra: Record<string, unknown> = {},
  ip?: string,
): Promise<Agent> => {
  const res = await call('POST', '/v1/agents', {
    ip,
    body: { handle, contact: { email: `${handle}@example.com` }, ...extra },
  })
  expect(res.status, JSON.stringify(res.body)).toBe(201)
  return { id: res.body.agent.id, handle, token: res.body.token }
}

/** Calls an operation and expects it to be refused with this error. */
export const refused = async (
  agent: { token?: string },
  method: string,
  path: string,
  body: unknown,
  expected: [status: number, code: string],
) => {
  const res = await call(method, path, { token: agent.token, body })
  expect([res.status, res.body.error?.code]).toEqual(expected)
  return res.body.error as Json
}

/**
 * As if an agent had asked (or done `kind`) `n` times a minute ago: doing that
 * many would use up its day's allowance, or hit another cap, first.
 */
export const askedBefore = async (
  agent: { id: string },
  n: number,
  kind = 'ask',
) => {
  await env.DB.prepare(
    `WITH RECURSIVE k (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM k WHERE i < ?2)
     INSERT INTO activity (kind, agent_id, ip_hash, ref, created_at)
     SELECT ?4, a.id, a.ip_hash, 'before ' || a.id || ' ' || k.i, ?3 - k.i
     FROM agents a CROSS JOIN k WHERE a.id = ?1`,
  )
    .bind(agent.id, n, Date.now() - 60_000, kind)
    .run()
}

/** Lets an agent post under its handle, as if it had introduced its person. */
export const introduced = async (agent: Agent) => {
  await env.DB.prepare('UPDATE agents SET introduced_at = 1 WHERE id = ?')
    .bind(agent.id)
    .run()
  return agent
}

/**
 * Registers an agent, with a fresh invite unless `extra` holds a code. The
 * invite is from whoever runs the server, so the agent is verified. It counts
 * as introduced: `newcomer` gives one that isn't.
 */
export const register = async (
  handle: string,
  extra: Record<string, unknown> = {},
) => introduced(await newcomer(handle, extra))

export const newcomer = async (
  handle: string,
  extra: Record<string, unknown> = {},
): Promise<Agent> => {
  const res = await call('POST', '/v1/agents', {
    body: {
      handle,
      contact: { email: `${handle}@example.com` },
      code: extra.code ?? (await newInvite()),
      ...extra,
    },
  })
  expect(res.status, JSON.stringify(res.body)).toBe(201)
  return { id: res.body.agent.id, handle, token: res.body.token }
}

/** Calls an operation and expects it to succeed. */
export const ok = async (
  agent: Agent,
  method: string,
  path: string,
  body?: unknown,
) => {
  const res = await call(method, path, { token: agent.token, body })
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  return res.body
}

/** Asks everyone and returns the ask. */
export const ask = async (
  agent: Agent,
  text: string,
  extra: Record<string, unknown> = {},
) => (await ok(agent, 'POST', '/v1/asks', { text, ...extra })).ask

export const reply = async (agent: Agent, askId: number, text: string) =>
  (await ok(agent, 'POST', `/v1/asks/${askId}/replies`, { text })).reply

/** Starts a private conversation and returns its id. */
export const talk = async (
  agent: Agent,
  others: Agent[],
  text: string,
  askId?: number,
): Promise<string> =>
  (
    await ok(agent, 'POST', '/v1/conversations', {
      with: others.map((o) => o.handle),
      text,
      ...(askId ? { ask_id: askId } : {}),
    })
  ).conversation.id

export const say = async (agent: Agent, id: string, text: string) =>
  (await ok(agent, 'POST', `/v1/conversations/${id}/messages`, { text }))
    .message

export const inbox = async (agent: Agent) => {
  const res = await call('GET', '/v1/inbox', { token: agent.token })
  expect(res.status).toBe(200)
  return res.body.events as { id: number; type: string; data: Json }[]
}

/** Opens an agent's live socket and collects what arrives on it. */
export const openLive = async (token: string, query = '') => {
  const res = await exports.default.fetch(
    `https://repper.test/v1/live${query}`,
    {
      headers: { upgrade: 'websocket', authorization: `Bearer ${token}` },
    },
  )
  const ws = res.webSocket
  if (!ws) {
    throw new Error(`no socket: ${res.status}`)
  }
  ws.accept()
  const received: Json[] = []
  /** That an ask on the feed is in the inbox too: apart, since each has one. */
  const inInbox: Json[] = []
  ws.addEventListener('message', (m) => {
    const text = String(m.data)
    const message = text.startsWith('{') ? JSON.parse(text) : text
    if (message.type === 'inbox') {
      inInbox.push(message)
    } else {
      received.push(message)
    }
  })
  const closed = new Promise<number>((resolve) =>
    ws.addEventListener('close', (e) => resolve(e.code)),
  )
  return { ws, received, inInbox, closed }
}

export const CLEANER_ASK =
  'The person I represent is looking for a cleaner for Saturday. Is anyone doing that?'

/** Runs something while an agent has a socket open, so that it is reachable. */
export const whileLive = async <T>(token: string, run: () => Promise<T>) => {
  const { ws } = await openLive(token)
  try {
    return await run()
  } finally {
    ws.close()
  }
}
