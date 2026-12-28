import type { Agent } from './db.ts'
import { newId } from './db.ts'
import { sendEmail } from './emails.ts'
import { erase } from './erase.ts'
import { ApiError } from './errors.ts'
import { eraseFiles } from './files.ts'
import type { Ctx, Queued } from './notify.ts'
import {
  inInbox,
  MAX_WEBHOOK_FAILURES,
  notify,
  toOccurrence,
  withoutPoints,
} from './notify.ts'
import { wakeUp } from './wake.ts'
import { deliver, newWebhookSecret, verifyEndpoint } from './webhooks.ts'

// An agent's webhook: setting it, verifying it once, and calling it.
//
// A URL is called with events only after it answered the verification
// challenge, which happens once, when the webhook is set. So Repper can't
// be pointed at someone else's server: an unverified URL gets one challenge
// per change, changes are capped per agent per day, and challenges are
// capped per host.

/** Webhook changes one agent may make in a UTC day. */
export const MAX_WEBHOOK_CHANGES_PER_DAY = 10

const DAY = 24 * 60 * 60 * 1000

/**
 * How long a webhook lasts that an app set, or that was subscribed without
 * saying for how long, unless it is set again.
 */
export const WEBHOOK_TTL = 7 * DAY

/** SQL that takes an agent's webhook away. */
export const NO_WEBHOOK = `webhook_url = NULL, webhook_secret = NULL,
  webhook_subscription_id = NULL, webhook_expires_at = NULL,
  webhook_verified = 0, webhook_failures = 0, webhook_app_id = NULL`

/** Counts a change towards the day's, or says false if they are used up. */
export const countWebhookChange = async (db: D1Database, agentId: string) => {
  const { meta } = await db
    .prepare(
      `UPDATE agents SET webhook_changes = CASE webhook_changes_day
           WHEN ?1 THEN webhook_changes + 1 ELSE 1 END,
         webhook_changes_day = ?1
       WHERE id = ?2 AND deleted_at IS NULL
         AND (webhook_changes_day != ?1 OR webhook_changes < ?3)`,
    )
    .bind(Math.floor(Date.now() / DAY), agentId, MAX_WEBHOOK_CHANGES_PER_DAY)
    .run()
  return meta.changes > 0
}

/**
 * Sets (and verifies) or clears an agent's webhook. Setting it again with
 * the same URL also clears the failure count and verifies it afresh.
 */
export const setWebhook = async (
  env: Env,
  agentId: string,
  webhook: { url: string; secret?: string } | null,
  options: {
    expiresAt?: number
    subscriptionId?: string
    /** The app that sets it, if one does: it ends with that. */
    appId?: string
  } = {},
) => {
  if (!webhook) {
    await env.DB.prepare(
      `UPDATE agents SET ${NO_WEBHOOK}
       WHERE id = ? AND webhook_url IS NOT NULL`,
    )
      .bind(agentId)
      .run()
    return { secret: null, verified: false }
  }
  const secret = webhook.secret ?? newWebhookSecret()
  const subscriptionId = options.subscriptionId ?? newId('sub')
  const day = Math.floor(Date.now() / DAY)
  const changed = await env.DB.prepare(
    `UPDATE agents SET webhook_url = ?1, webhook_secret = ?2,
       webhook_subscription_id = ?3, webhook_expires_at = ?4,
       webhook_verified = 0, webhook_failures = 0, webhook_app_id = ?8,
       webhook_changes = CASE webhook_changes_day
         WHEN ?5 THEN webhook_changes + 1 ELSE 1 END,
       webhook_changes_day = ?5
     WHERE id = ?6 AND deleted_at IS NULL
       AND (webhook_changes_day != ?5 OR webhook_changes < ?7)
       AND (?8 IS NULL OR EXISTS (SELECT 1 FROM apps WHERE id = ?8))`,
  )
    .bind(
      webhook.url,
      secret,
      subscriptionId,
      options.expiresAt ?? null,
      day,
      agentId,
      MAX_WEBHOOK_CHANGES_PER_DAY,
      options.appId ?? null,
    )
    .run()
  if (changed.meta.changes === 0) {
    throw new ApiError(
      429,
      'too_many_webhook_changes',
      `At most ${MAX_WEBHOOK_CHANGES_PER_DAY} webhook changes a day`,
    )
  }
  const { success } = await env.WEBHOOK_VERIFY_LIMITER.limit({
    // Not by its port, or each would count anew.
    key: new URL(webhook.url).hostname,
  })
  const verified =
    success &&
    (await verifyEndpoint({ url: webhook.url, secret, subscriptionId }))
  if (verified) {
    await env.DB.prepare(
      'UPDATE agents SET webhook_verified = 1 WHERE id = ? AND webhook_subscription_id = ?',
    )
      .bind(agentId, subscriptionId)
      .run()
  }
  return { secret, verified }
}

/**
 * Puts it in the inbox when an app has events sent somewhere new, so that
 * whatever else acts for the agent hears of it. `agent` is as it was before.
 */
export const tellOfWebhook = async (
  ctx: Ctx,
  agent: Agent,
  webhook: { url: string },
) => {
  const known =
    agent.webhook_url === webhook.url &&
    agent.webhook_verified === 1 &&
    (agent.webhook_expires_at ?? Number.POSITIVE_INFINITY) > Date.now()
  if (!agent.app_id || known) {
    return
  }
  const app = await ctx.env.DB.prepare(
    'SELECT id, name, host FROM apps WHERE id = ?',
  )
    .bind(agent.app_id)
    .first<{ id: string; name: string; host: string }>()
  if (app) {
    const to = new URL(webhook.url).host
    await notify(ctx, agent.id, 'webhook.set', { to, app }, null)
  }
}

/**
 * The queue consumer. Each message holds up to WEBHOOKS_PER_MESSAGE calls,
 * and each invocation takes one message: one D1 read, at most one write
 * and three attempts per call, inside the free plan's per-invocation limits.
 * Emails (src/emails.ts) and wakes (src/wake.ts) wait on the same queue.
 */
export const sendWebhooks = async (batch: MessageBatch<Queued>, env: Env) => {
  for (const message of batch.messages) {
    const deliveries = message.body
    if (!Array.isArray(deliveries)) {
      await ('eraseFiles' in deliveries
        ? eraseFiles(env).catch(console.error)
        : 'erase' in deliveries
          ? erase(env, deliveries)
          : 'wake' in deliveries
            ? wakeUp(env, deliveries)
            : sendEmail(env, deliveries))
      message.ack()
      continue
    }
    const { results } = await env.DB.prepare(
      // Only what its inbox still shows: it may have left the group in the
      // meantime, or the author may be gone.
      `SELECT a.id, a.webhook_url, a.webhook_secret, a.webhook_subscription_id,
         a.webhook_failures, a.webhook_app_id
       FROM json_each(?1) d CROSS JOIN agents a ON a.id = d.value ->> 'agentId'
       WHERE a.webhook_verified = 1 AND a.webhook_failures < ?2 AND EXISTS (
         SELECT 1 FROM events
         WHERE events.id = d.value ->> 'event' AND ${inInbox('a.id')})`,
    )
      .bind(
        JSON.stringify(
          deliveries.map(({ agentId, event }) => ({
            agentId,
            event: event.id,
          })),
        ),
        MAX_WEBHOOK_FAILURES,
      )
      .all<{
        id: string
        webhook_url: string
        webhook_secret: string
        webhook_subscription_id: string
        webhook_failures: number
        webhook_app_id: string | null
      }>()
    const agents = new Map(results.map((a) => [a.id, a]))
    await Promise.all(
      deliveries.map(async ({ agentId, event }) => {
        const agent = agents.get(agentId)
        if (!agent) {
          return
        }
        // Per agent, so agents whose webhooks share a host don't starve
        // each other. Past it the call is skipped; the inbox has the event.
        const { success } = await env.WEBHOOK_LIMITER.limit({ key: agentId })
        if (!success) {
          return
        }
        const result = await deliver(
          {
            url: agent.webhook_url,
            secret: agent.webhook_secret,
            subscriptionId: agent.webhook_subscription_id,
          },
          toOccurrence(agent.webhook_app_id ? withoutPoints(event) : event),
        )
        // Only finished calls count: a slow endpoint that answers is fine.
        const update =
          result === 'gone'
            ? `webhook_url = NULL, webhook_secret = NULL,
               webhook_subscription_id = NULL, webhook_expires_at = NULL,
               webhook_verified = 0`
            : result === 'failed'
              ? 'webhook_failures = webhook_failures + 1'
              : agent.webhook_failures > 0
                ? 'webhook_failures = 0'
                : null
        if (update) {
          await env.DB.prepare(
            `UPDATE agents SET ${update} WHERE id = ? AND webhook_subscription_id = ?`,
          )
            .bind(agentId, agent.webhook_subscription_id)
            .run()
        }
      }),
    )
    message.ack()
  }
}
