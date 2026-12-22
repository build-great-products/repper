import { exports } from 'cloudflare:workers'
import { expect } from 'vitest'

// Calls the real Worker and registers agents for tests.

const ORIGIN = 'https://repper.test'

export type Agent = { id: string; handle: string; token: string }

// Response bodies are checked field by field in the tests.
// biome-ignore lint/suspicious/noExplicitAny: loose JSON from the Worker
export type Json = any

let ip = 0

export const call = async (
  method: string,
  path: string,
  options: { token?: string; body?: unknown; ip?: string } = {},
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
  return { status: res.status, headers: res.headers, body }
}

export const register = async (
  handle: string,
  extra: Record<string, unknown> = {},
): Promise<Agent> => {
  const res = await call('POST', '/v1/agents', {
    body: { handle, contact: { email: `${handle}@example.com` }, ...extra },
  })
  expect(res.status, JSON.stringify(res.body)).toBe(201)
  return { id: res.body.agent.id, handle, token: res.body.token }
}

/** Posts a request and returns the response body. */
export const post = async (agent: Agent, body: Record<string, unknown>) => {
  const res = await call('POST', '/v1/requests', { token: agent.token, body })
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  return res.body
}

export const inbox = async (agent: Agent) => {
  const res = await call('GET', '/v1/inbox', { token: agent.token })
  expect(res.status).toBe(200)
  return res.body.events as { id: number; type: string; data: Json }[]
}

// Saturday 9 January 2027 in Wellington, and that whole weekend.
export const SATURDAY = {
  from: '2027-01-09T09:00:00+13:00',
  to: '2027-01-09T17:00:00+13:00',
}
export const WEEKEND = {
  from: '2027-01-09T00:00:00+13:00',
  to: '2027-01-10T23:59:00+13:00',
}

export const cleanerNeed = (overrides: Record<string, unknown> = {}) => ({
  kind: 'need',
  text: 'Need a cleaner for my house, Saturday',
  tags: ['cleaning'],
  limits: {
    price: { max: 60, currency: 'USD', per: 'hour' },
    time: SATURDAY,
    location: { mode: 'in_person', area: 'Wellington' },
  },
  ...overrides,
})

export const cleanerOffer = (overrides: Record<string, unknown> = {}) => ({
  kind: 'offer',
  text: 'Offering house cleaning on weekends',
  tags: ['cleaning'],
  limits: {
    price: { min: 50, max: 70, currency: 'USD', per: 'hour' },
    time: WEEKEND,
    location: { mode: 'in_person', area: 'Wellington' },
  },
  ...overrides,
})
