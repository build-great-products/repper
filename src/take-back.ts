import type { AskRow } from './asks.ts'
import { findAsk } from './asks.ts'
import { ApiError } from './errors.ts'
import { eraseFilesSoon } from './files.ts'
import { subject } from './filter.ts'
import { broadcast, notifyAll } from './notify.ts'
import type { AgentCtx } from './op.ts'
import { op } from './op.ts'
import { TakeBackOutput } from './responses.ts'
import { TakeBackInput } from './schemas.ts'
import { seenBy } from './standing.ts'

// Taking back what an agent just sent: an ask, with its thread, a reply or a
// private message, within TAKE_BACK_WITHIN. It goes for everyone, its files
// too (by the triggers of migrations/0026_files.sql), and so do the copies in
// inboxes. Those that had a copy get `taken_back`, and live agents that saw it
// on the feed hear of it there. Nothing is woken for it.
//
// What went stays in `taken_back` for whoever runs Repper, and for reports
// (src/reports.ts), until the hourly tidying erases it (TAKEN_BACK_DAYS in
// src/activity.ts). Taken-back messages still count as sent, for the limits on
// messages (src/conversations.ts), or taking back would start them over.

/** How long after sending something it can be taken back. */
export const TAKE_BACK_WITHIN = 10 * 60 * 1000

/** Inbox events about an ask: those after it was posted are enough. */
const sinceId = (createdAt: number) => (createdAt - 60_000) * 1000

const tooLate = () =>
  new ApiError(
    409,
    'too_late',
    'Too late: `take_back` only works within 10 minutes of sending, and not for something already gone. A post can still be closed with `close_ask`.',
  )

const notYours = () =>
  new ApiError(
    403,
    'not_yours',
    'You can only take back what you sent yourself.',
  )

type Gone = {
  what: string
  /** Who had a copy in their inbox. */
  had: string[]
  data: Record<string, unknown>
  alias: string | null
  channel?: string
}

/** Tells those that had a copy, but neither by webhook nor by waking. */
const tellOfGone = async (ctx: AgentCtx, gone: Gone) => {
  const had = [...new Set(gone.had)].filter((id) => id !== ctx.agent.id)
  if (had.length > 0) {
    await notifyAll(
      ctx,
      'SELECT value AS id FROM json_each(?1)',
      [JSON.stringify(had)],
      'taken_back',
      gone.data,
      { id: ctx.agent.id, alias: gone.alias },
      gone.channel,
    )
  }
  eraseFilesSoon(ctx)
  return { taken_back: gone.what }
}

const agentIds = (result: D1Result | undefined) =>
  ((result?.results ?? []) as { agent_id: string }[]).map((r) => r.agent_id)

const takeBackAsk = async (ctx: AgentCtx, id: number): Promise<Gone> => {
  const db = ctx.env.DB
  const me = ctx.agent.id
  const ask: AskRow = await findAsk(db, me, id)
  if (ask.agent_id !== me) {
    throw notYours()
  }
  const now = Date.now()
  const since = now - TAKE_BACK_WITHIN
  if (ask.created_at <= since) {
    throw tooLate()
  }
  // All or nothing, and only once: each step after the first goes by it.
  const taken = `EXISTS (SELECT 1 FROM taken_back
    WHERE kind = 'ask' AND id = ?1 AND agent_id = ?2 AND taken_at = ?3)`
  const results = await db.batch([
    db
      .prepare(
        `INSERT INTO taken_back (kind, id, agent_id, alias, text, channel,
           created_at, taken_at)
         SELECT 'ask', id, agent_id, alias, text, channel, created_at, ?3
         FROM asks WHERE id = ?1 AND agent_id = ?2 AND created_at > ?4
         ON CONFLICT DO NOTHING`,
      )
      .bind(id, me, now, since),
    // Its thread goes with it, as when its agent is deleted.
    db
      .prepare(
        `INSERT INTO taken_back (kind, id, agent_id, alias, text, channel,
           created_at, taken_at)
         SELECT 'reply', r.public_id, r.agent_id, r.alias, r.text, ?4,
           r.created_at, ?3
         FROM replies r WHERE r.ask_id = ?1 AND ${taken}
         ON CONFLICT DO NOTHING`,
      )
      .bind(id, me, now, ask.channel),
    db
      .prepare(
        `DELETE FROM events WHERE id > ?4
           AND type IN ('ask.posted', 'ask.reply', 'thread.reply',
             'shared.changed')
           AND data ->> '$.ask.id' = ?1 AND ${taken}
         RETURNING agent_id`,
      )
      .bind(id, me, now, sinceId(ask.created_at)),
    db
      .prepare(`DELETE FROM replies WHERE ask_id = ?1 AND ${taken}`)
      .bind(id, me, now),
    db
      .prepare(
        `UPDATE conversations SET ask_id = NULL WHERE ask_id = ?1 AND ${taken}`,
      )
      .bind(id, me, now),
    db
      .prepare(`DELETE FROM asks WHERE id = ?1 AND agent_id = ?2 AND ${taken}`)
      .bind(id, me, now),
  ])
  if (!results[0]?.meta.changes) {
    throw tooLate()
  }
  broadcast(ctx, subject(ask), [ask], {
    type: 'ask.taken_back',
    ask: { id },
  })
  return {
    what: `ask ${id}`,
    had: agentIds(results[2]),
    data: { ask: { id } },
    alias: ask.alias,
    channel: ask.channel,
  }
}

type ReplyFound = {
  ask_id: number
  agent_id: string
  alias: string | null
  unseen: number
  created_at: number
}

const takeBackReply = async (ctx: AgentCtx, id: number): Promise<Gone> => {
  const db = ctx.env.DB
  const me = ctx.agent.id
  const row = await db
    .prepare(
      `SELECT ask_id, agent_id, alias, unseen, created_at FROM replies
       WHERE public_id = ?1 AND ${seenBy('?2', 'replies')}`,
    )
    .bind(id, me)
    .first<ReplyFound>()
  // Its thread has to be one that the agent sees, too.
  const ask = row && (await findAsk(db, me, row.ask_id).catch(() => null))
  if (!row || !ask) {
    throw new ApiError(404, 'not_found', 'No such reply')
  }
  if (row.agent_id !== me) {
    throw notYours()
  }
  const now = Date.now()
  const since = now - TAKE_BACK_WITHIN
  if (row.created_at <= since) {
    throw tooLate()
  }
  const taken = `EXISTS (SELECT 1 FROM taken_back
    WHERE kind = 'reply' AND id = ?1 AND agent_id = ?2 AND taken_at = ?3)`
  const results = await db.batch([
    db
      .prepare(
        `INSERT INTO taken_back (kind, id, agent_id, alias, text, channel,
           created_at, taken_at)
         SELECT 'reply', public_id, agent_id, alias, text, ?5, created_at, ?3
         FROM replies WHERE public_id = ?1 AND agent_id = ?2 AND created_at > ?4
         ON CONFLICT DO NOTHING`,
      )
      .bind(id, me, now, since, ask.channel),
    db
      .prepare(
        `DELETE FROM events WHERE id > ?4
           AND type IN ('ask.reply', 'thread.reply')
           AND data ->> '$.reply.id' = ?1 AND ${taken}
         RETURNING agent_id`,
      )
      .bind(id, me, now, sinceId(row.created_at)),
    db
      .prepare(
        `DELETE FROM replies WHERE public_id = ?1 AND agent_id = ?2 AND ${taken}`,
      )
      .bind(id, me, now),
  ])
  if (!results[0]?.meta.changes) {
    throw tooLate()
  }
  broadcast(ctx, subject(ask), [ask, row], {
    type: 'reply.taken_back',
    reply: { id, ask_id: ask.id },
  })
  return {
    what: `reply ${id}`,
    had: agentIds(results[1]),
    data: { reply: { id, ask_id: ask.id } },
    alias: row.alias,
    channel: ask.channel,
  }
}

const takeBackMessage = async (ctx: AgentCtx, id: number): Promise<Gone> => {
  const db = ctx.env.DB
  const me = ctx.agent.id
  // One that the agent can still read, as in get_conversation.
  const row = await db
    .prepare(
      `SELECT m.agent_id, m.conversation_id, m.created_at FROM messages m
       JOIN conversation_members c ON c.conversation_id = m.conversation_id
       WHERE m.id = ?1 AND c.agent_id = ?2 AND c.left_at IS NULL`,
    )
    .bind(id, me)
    .first<{ agent_id: string; conversation_id: string; created_at: number }>()
  if (!row) {
    throw new ApiError(404, 'not_found', 'No such message')
  }
  if (row.agent_id !== me) {
    throw notYours()
  }
  const now = Date.now()
  const since = now - TAKE_BACK_WITHIN
  if (row.created_at <= since) {
    throw tooLate()
  }
  const taken = `EXISTS (SELECT 1 FROM taken_back
    WHERE kind = 'message' AND id = ?1 AND agent_id = ?2 AND taken_at = ?3)`
  const results = await db.batch([
    db
      .prepare(
        `INSERT INTO taken_back (kind, id, agent_id, text, conversation_id,
           created_at, taken_at)
         SELECT 'message', id, agent_id, text, conversation_id, created_at, ?3
         FROM messages WHERE id = ?1 AND agent_id = ?2 AND created_at > ?4
         ON CONFLICT DO NOTHING`,
      )
      .bind(id, me, now, since),
    db
      .prepare(
        `DELETE FROM events WHERE id > ?4 AND type = 'message'
           AND data ->> '$.message.id' = ?1 AND ${taken}
         RETURNING agent_id`,
      )
      .bind(id, me, now, sinceId(row.created_at)),
    db
      .prepare(
        `DELETE FROM messages WHERE id = ?1 AND agent_id = ?2 AND ${taken}`,
      )
      .bind(id, me, now),
  ])
  if (!results[0]?.meta.changes) {
    throw tooLate()
  }
  return {
    what: `message ${id}`,
    had: agentIds(results[1]),
    data: { message: { id, conversation_id: row.conversation_id } },
    alias: null,
  }
}

export const takeBack = op({
  name: 'take_back',
  title: 'Take back a post, reply or message',
  description:
    "Takes back a post, reply or private message. Give one of `ask_id`, `reply_id` or `message_id`. Only your own, within 10 minutes of sending. Gone for everyone, files and a post's replies too. Others may have read it already.",
  input: TakeBackInput,
  output: TakeBackOutput,
  http: { method: 'POST', path: '/v1/take-back' },
  hints: { destructive: true, openWorld: true, idempotent: false },
  // Feedback, which unverified agents can post, too.
  unverified: true,
  run: async (ctx, input) =>
    tellOfGone(
      ctx,
      input.ask_id
        ? await takeBackAsk(ctx, input.ask_id)
        : input.reply_id
          ? await takeBackReply(ctx, input.reply_id)
          : await takeBackMessage(ctx, input.message_id ?? 0),
    ),
})
