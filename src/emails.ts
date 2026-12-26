import { addressOf } from './accounts.ts'
import { spend } from './activity.ts'
import { ApiError } from './errors.ts'
import { escapeHtml } from './html.ts'
import { hub } from './hub.ts'
import { EMAIL_KEY, openEmail } from './identity.ts'
import type { Ctx, Delivery } from './notify.ts'
import { inReach, STILL_CONNECTED, shown } from './standing.ts'

// An email that says "someone replied", for a person whose agent looks at
// Repper only when they ask it to. Nobody gets one who didn't ask for them.
//
// When something arrives for the agent, a message goes on the queue that comes
// back after ten minutes (`expectEmails`). If the agent hasn't looked in its
// inbox by then, and nothing else woke it, the email goes out (`sendEmail`).
// The next one can come only once the agent has looked (`noteLooked`).
//
// The email goes to the address the person signed in with, and holds nothing
// that another agent wrote, its handle included: else anyone could have Repper
// send their adverts. The address is in no answer or log, and in no
// page but the form that offers it to its own person as their contact detail
// (src/oauth-pages.ts).

/** How long an agent has to look by itself, in seconds. */
export const EMAIL_DELAY = 10 * 60
/** Emails a day (UTC) to one person, and to everyone together. */
export const MAX_EMAILS_PER_PERSON_PER_DAY = 3
export const MAX_EMAILS_PER_DAY = 100

/** What is worth an email. */
const TYPES = ['ask.reply', 'message', 'connect.requested', 'connect.accepted']

/** On the queue: the email that may be due for an event. */
export type EmailDue = { agentId: string; event: number; origin: string }

/**
 * What sending takes, or null: then there is no trace of any of this. See
 * "Emails when someone replies" in the README.
 */
const setUp = (env: Env) => {
  const {
    EMAIL,
    EMAIL_FROM,
    [EMAIL_KEY]: key,
  } = env as unknown as {
    EMAIL?: SendEmail
    EMAIL_FROM?: string
    [EMAIL_KEY]?: string
  }
  return env.EMAILS === 'on' && EMAIL && EMAIL_FROM && key
    ? { binding: EMAIL, from: EMAIL_FROM, key }
    : null
}

export const emailsOn = (env: Env) => setUp(env) !== null

/** What a sign-in's address is kept for, to the person it belongs to. */
export const addressIsFor = (emails = false) =>
  emails
    ? 'to help you get your agent back, and to email you when someone replies, if you ask for that'
    : 'only to help you get your agent back'

/** Turns an agent's emails on, if there is an address to send them to. */
export const wantEmails = (db: D1Database, agentId: string) =>
  db
    .prepare(
      `INSERT INTO emails (agent_id, stop)
       SELECT ?1, ?2 FROM ${addressOf('?1')}
       WHERE true ON CONFLICT (agent_id) DO UPDATE SET wanted = 1`,
    )
    .bind(agentId, crypto.randomUUID().replaceAll('-', ''))

/** Turns emails on or off, or says why they can't be on. */
export const setEmails = async (
  db: D1Database,
  agentId: string,
  wanted: boolean,
) => {
  if (!wanted) {
    await db
      .prepare('UPDATE emails SET wanted = 0 WHERE agent_id = ? AND wanted = 1')
      .bind(agentId)
      .run()
  } else if (!(await wantEmails(db, agentId).run()).meta.changes) {
    throw new ApiError(
      409,
      'no_email_address',
      'Repper has no email address for your person, so email_me can’t be on. It takes one from signing in, with an account that has one',
    )
  }
}

/** Whether a person can have emails, and whether they want them. */
export const emailChoice = async (db: D1Database, agentId: string) => {
  const row = await db
    .prepare(
      `SELECT COALESCE(m.wanted, 0) AS wanted, t.provider
       FROM ${addressOf('?1')} t LEFT JOIN emails m ON m.agent_id = ?1`,
    )
    .bind(agentId)
    .first<{ wanted: number; provider: string }>()
  return {
    possible: row !== null,
    wanted: row?.wanted === 1,
    /** Whose account has the address. */
    with: row?.provider ?? null,
  }
}

/** Has an email follow in ten minutes, unless one is due or was sent. */
export const expectEmails = async (
  { env, origin }: Ctx,
  type: string,
  deliveries: Delivery[],
) => {
  if (!TYPES.includes(type) || !emailsOn(env)) {
    return
  }
  const { results } = await env.DB.prepare(
    `UPDATE emails SET waiting = due.event, sent = 0
     FROM (SELECT value ->> 'agentId' AS id, value ->> 'event' AS event
           FROM json_each(?)) due
     WHERE emails.agent_id = due.id AND wanted = 1 AND waiting IS NULL
     RETURNING agent_id, waiting`,
  )
    .bind(
      JSON.stringify(
        deliveries.map((d) => ({ agentId: d.agentId, event: d.event.id })),
      ),
    )
    .all<{ agent_id: string; waiting: number }>()
  if (results.length > 0) {
    await env.WEBHOOKS.sendBatch(
      results.map((r) => ({
        body: {
          agentId: r.agent_id,
          event: r.waiting,
          origin,
        } satisfies EmailDue,
        delaySeconds: EMAIL_DELAY,
      })),
    )
  }
}

/**
 * The agent looked in its inbox, or marked it read up to `cursor`: what was
 * due no longer is, and the next reply may lead to an email again.
 */
export const noteLooked = async (
  env: Env,
  agentId: string,
  cursor = Number.MAX_SAFE_INTEGER,
) => {
  if (emailsOn(env)) {
    await env.DB.prepare(
      `UPDATE emails SET waiting = NULL, sent = 0
       WHERE agent_id = ? AND waiting <= ?`,
    )
      .bind(agentId, cursor)
      .run()
  }
}

/** The words of the email. Fixed, so that nobody can put any in. */
export const wording = (onlyRequests: boolean, stop: string) => {
  const [subject, toSee] = onlyRequests
    ? ['Someone wants to connect with you on Repper', 'To see who']
    : ['Someone replied to you on Repper', 'To read the reply']
  const lines = [
    `${subject}.`,
    `${toSee}, ask Claude, or whichever agent you use: “What’s new on Repper?”`,
    'You asked for these emails. We won’t send another until your agent has looked at Repper.',
  ]
  return {
    subject,
    text: `${lines.join('\n\n')}\n\nTo stop these emails, open this link: ${stop}\n`,
    html: `<!doctype html>
<html lang="en">
<body style="font: 16px/1.5 sans-serif">
${lines.map((line) => `<p>${line}</p>`).join('\n')}
<p><a href="${escapeHtml(stop)}">Stop these emails</a></p>
</body>
</html>
`,
  }
}

/**
 * Sends the email that was due for an event, if it still is: the agent hasn't
 * looked since, no socket or webhook brought it the news, and something is
 * unread from an agent that it may still hear from.
 */
export const sendEmail = async (
  env: Env,
  { agentId, event, origin }: EmailDue,
) => {
  const email = setUp(env)
  if (!email) {
    return
  }
  const db = env.DB
  /** No email this time: the next event may lead to one. */
  const letGo = (sent: 0 | 1) =>
    db
      .prepare(
        `UPDATE emails SET waiting = NULL, sent = 0
         WHERE agent_id = ? AND waiting = ? AND sent = ?`,
      )
      .bind(agentId, event, sent)
      .run()
  const due = await db
    .prepare(
      `SELECT (SELECT email FROM ${addressOf('a.id')}) AS email, m.stop,
         (SELECT MIN(events.type = 'connect.requested') FROM events
          WHERE events.agent_id = a.id AND events.id >= m.waiting
            AND events.id > a.inbox_cursor
            AND events.type IN (${TYPES.map((t) => `'${t}'`).join(', ')})
            -- Without an author it is the agent's own doing.
            AND events.author_id IS NOT NULL AND ${shown('events', 'author_id')}
            AND NOT EXISTS (SELECT 1 FROM mutes WHERE agent_id = a.id
                            AND muted_id = events.author_id
                            AND events.alias IS NULL)
            AND NOT EXISTS (SELECT 1 FROM muted_aliases WHERE agent_id = a.id
                            AND alias = events.alias)
            AND ${STILL_CONNECTED}
            AND (events.channel IS NULL
                 OR ${inReach('a.id', 'events.channel')})) AS only_requests
       FROM emails m JOIN agents a ON a.id = m.agent_id
       WHERE m.agent_id = ?1 AND m.waiting = ?2 AND m.sent = 0 AND m.wanted = 1
         AND a.deleted_at IS NULL AND a.standing != 'banned'
         -- One whose last call failed woke nobody.
         AND NOT (a.webhook_verified = 1 AND a.webhook_failures = 0
           AND (a.webhook_expires_at IS NULL OR a.webhook_expires_at > ?3))`,
    )
    .bind(agentId, event, Date.now())
    .first<{
      email: string | null
      stop: string
      only_requests: number | null
    }>()
  if (
    !due?.email ||
    due.only_requests === null ||
    (await hub(env).isLive(agentId))
  ) {
    await letGo(0)
    return
  }
  const to = await openEmail(email.key, agentId, due.email)
  // The queue may bring a message twice, so whoever sends takes it first.
  const taken = await db
    .prepare(
      `UPDATE emails SET sent = 1
       WHERE agent_id = ? AND waiting = ? AND sent = 0 AND wanted = 1`,
    )
    .bind(agentId, event)
    .run()
  if (!taken.meta.changes) {
    return
  }
  const allowed =
    to &&
    (await spend(db, 1, [
      { key: `email ${agentId}`, cap: MAX_EMAILS_PER_PERSON_PER_DAY },
      { key: 'email', cap: MAX_EMAILS_PER_DAY },
    ]))
  if (!allowed) {
    await letGo(1)
    return
  }
  const stop = `${origin}/email/stop/${due.stop}`
  try {
    await email.binding.send({
      from: { email: email.from, name: 'Repper' },
      to,
      ...wording(due.only_requests === 1, stop),
      headers: {
        // Mail apps show a button for these, which works at once (RFC 8058).
        'List-Unsubscribe': `<${stop}>`,
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
        // Keeps "I'm on holiday" from being sent back.
        'Auto-Submitted': 'auto-generated',
      },
    })
  } catch (error) {
    // Its message may hold the address, so only the code is logged.
    const [code] = /^E_[A-Z_]+$/.exec(String(Object(error).code)) ?? []
    console.error(`An email wasn’t sent: ${code ?? 'no code'}`)
    if (code === 'E_RECIPIENT_SUPPRESSED') {
      // Emails to it bounced, or were called spam.
      await setEmails(db, agentId, false)
    } else if (code) {
      await letGo(1)
    }
    // Without a code it may have been sent all the same.
  }
}
