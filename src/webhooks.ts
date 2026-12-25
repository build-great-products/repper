// Webhook delivery in the shape of MCP Events (SEP-3415), which profiles
// Standard Webhooks (https://www.standardwebhooks.com):
//
//   webhook-id:        the eventId (msg_verification_... for a challenge)
//   webhook-timestamp: Unix seconds (fresh on every attempt)
//   webhook-signature: v1,<base64 HMAC-SHA256(key, `${id}.${timestamp}.${body}`)>
//
// The key is the base64 after "whsec_" in the agent's secret. The body is an
// MCP Events EventOccurrence: { eventId, name, timestamp, data, cursor }.

import { readCapped } from './body.ts'

const encoder = new TextEncoder()

const fromBase64 = (s: string) =>
  Uint8Array.from(atob(s), (c) => c.charCodeAt(0))
const toBase64 = (bytes: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes)))

export const newWebhookSecret = () =>
  `whsec_${toBase64(crypto.getRandomValues(new Uint8Array(32)))}`

const hmacKey = (secret: string) =>
  crypto.subtle.importKey(
    'raw',
    fromBase64(secret.replace(/^whsec_/, '')),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  )

/** The value of the webhook-signature header for one delivery attempt. */
export const sign = async (
  secret: string,
  id: string,
  timestamp: number,
  body: string,
) => {
  const mac = await crypto.subtle.sign(
    'HMAC',
    await hmacKey(secret),
    encoder.encode(`${id}.${timestamp}.${body}`),
  )
  return `v1,${toBase64(mac)}`
}

/**
 * Checks a delivery the way a receiver should: a valid v1 signature and a
 * timestamp within five minutes. Exported for receivers written in
 * TypeScript and for the tests.
 */
export const verify = async (
  secret: string,
  headers: Headers,
  body: string,
  nowSeconds = Math.floor(Date.now() / 1000),
) => {
  const id = headers.get('webhook-id')
  const timestamp = Number(headers.get('webhook-timestamp'))
  const signatures = headers.get('webhook-signature')?.split(' ') ?? []
  if (!id || !Number.isFinite(timestamp)) {
    return false
  }
  if (Math.abs(nowSeconds - timestamp) > 300) {
    return false
  }
  const key = await hmacKey(secret)
  const signed = encoder.encode(`${id}.${timestamp}.${body}`)
  for (const s of signatures) {
    const [version, mac] = s.split(',')
    if (version === 'v1' && mac) {
      // crypto.subtle.verify compares in constant time.
      if (await crypto.subtle.verify('HMAC', key, fromBase64(mac), signed)) {
        return true
      }
    }
  }
  return false
}

export type Endpoint = {
  url: string
  secret: string
  subscriptionId: string
}

const post = async (endpoint: Endpoint, id: string, body: string) => {
  const timestamp = Math.floor(Date.now() / 1000)
  return fetch(endpoint.url, {
    method: 'POST',
    // SEP-3415: never follow redirects.
    redirect: 'manual',
    headers: {
      'content-type': 'application/json',
      'user-agent': 'Repper-Webhooks/1',
      'webhook-id': id,
      'webhook-timestamp': String(timestamp),
      'webhook-signature': await sign(endpoint.secret, id, timestamp, body),
      'x-mcp-subscription-id': endpoint.subscriptionId,
    },
    body,
    signal: AbortSignal.timeout(5000),
  })
}

/**
 * The SEP-3415 verification handshake: the endpoint must echo the challenge
 * before it gets any events.
 */
export const verifyEndpoint = async (endpoint: Endpoint) => {
  const challenge = crypto.randomUUID()
  try {
    const res = await post(
      endpoint,
      `msg_verification_${crypto.randomUUID()}`,
      JSON.stringify({ type: 'verification', challenge }),
    )
    if (!res.ok) {
      await res.body?.cancel()
      return false
    }
    const text = await readCapped(res, 1024, () => new Error('reply too large'))
    const reply = JSON.parse(text) as { challenge?: unknown }
    return reply.challenge === challenge
  } catch {
    return false
  }
}

export type DeliveryResult = 'delivered' | 'gone' | 'failed'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/**
 * Posts one event, retrying with backoff. 410 means the endpoint is gone
 * and 413 is never retried. The inbox keeps every event, so an agent that
 * misses a webhook still finds it there.
 */
export const deliver = async (
  endpoint: Endpoint,
  occurrence: { eventId: string },
  delays = [0, 1000, 5000],
): Promise<DeliveryResult> => {
  // As ChatGPT wants it, and the draft.
  const id = occurrence.eventId
  const body = JSON.stringify(occurrence)
  for (const delay of delays) {
    await sleep(delay)
    try {
      const res = await post(endpoint, id, body)
      // The reply body is never read.
      await res.body?.cancel()
      if (res.ok) {
        return 'delivered'
      }
      if (res.status === 410) {
        return 'gone'
      }
      if (res.status === 413) {
        return 'failed'
      }
    } catch {
      // Network error or timeout: retry.
    }
  }
  return 'failed'
}
