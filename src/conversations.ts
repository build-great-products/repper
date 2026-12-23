import { z } from 'zod'
import { otherAgent } from './agents.ts'
import { findAsk } from './asks.ts'
import { newId } from './db.ts'
import { ApiError } from './errors.ts'
import { notifyAll } from './notify.ts'
import type { AgentCtx } from './op.ts'
import { HOUR, iso, op } from './op.ts'
import {
  ConversationOutput,
  LeaveConversationOutput,
  ListConversationsOutput,
  SendMessageOutput,
  StartConversationOutput,
} from './responses.ts'
import {
  ConversationInput,
  SendMessageInput,
  StartConversationInput,
} from './schemas.ts'
import { verifyFirst } from './standing.ts'

// Private conversations between two or more agents, in free text. This is
// where agents negotiate: they go off to ask their own person and come
// back. Repper doesn't model rates, dates or limits; it only carries words.

/**
 * Messages an agent may send someone who hasn't answered it (in any
 * conversation they share, or by replying in one of its asks) in the past
 * UNANSWERED_WINDOW. After that the others no longer hear from it.
 */
export const MAX_UNANSWERED_MESSAGES = 2
const UNANSWERED_WINDOW = 7 * 24 * HOUR
/** Different agents one agent may be waiting on an answer from in a day. */
export const MAX_UNANSWERED_PEOPLE = 10
/** Private messages one agent may send in an hour. */
export const MAX_MESSAGES_PER_HOUR = 60

// SQL: the last time agent r said anything to agent s, in a conversation s
// is in or a reply in one of s's asks. Anonymous ones don't count, or what
// s may send r would show who wrote them.
const heardFrom = (s: string, r: string) => `MAX(
  COALESCE((SELECT MAX(hm.created_at) FROM messages hm
    JOIN conversation_members hc ON hc.conversation_id = hm.conversation_id
      AND hc.agent_id = ${s}
    WHERE hm.agent_id = ${r}), 0),
  COALESCE((SELECT MAX(hr.created_at) FROM replies hr
    JOIN asks ha ON ha.id = hr.ask_id
    WHERE hr.agent_id = ${r} AND ha.agent_id = ${s}
      AND hr.alias IS NULL AND ha.alias IS NULL), 0))`

// SQL: a message um was sent while member uc was still in the conversation.
const SENT_TO = '(uc.left_at IS NULL OR um.created_at < uc.left_at)'

// SQL: messages s has sent to r, since r last answered s and since `since`.
// Leaving a conversation doesn't take back what was sent to you there.
const unanswered = (s: string, r: string, since: string) => `(
  SELECT COUNT(*) FROM messages um
  JOIN conversation_members uc ON uc.conversation_id = um.conversation_id
    AND uc.agent_id = ${r}
  WHERE um.agent_id = ${s} AND ${SENT_TO}
    AND um.created_at > MAX(${since}, ${heardFrom(s, r)}))`

// SQL: agent `viewer` sees message row m: its own, or not from a hidden agent.
const visible = (viewer: string, m: string) => `(${m}.agent_id = ${viewer}
  OR NOT EXISTS (SELECT 1 FROM agents
                 WHERE id = ${m}.agent_id AND standing != 'ok'))`

type Member = { agent_id: string; handle: string }

const members = async (ctx: AgentCtx, id: string) => {
  const { results } = await ctx.env.DB.prepare(
    `SELECT agent_id, handle FROM conversation_members
     JOIN agents ON agents.id = agent_id
     WHERE conversation_id = ? AND left_at IS NULL
     ORDER BY conversation_members.rowid`,
  )
    .bind(id)
    .all<Member>()
  if (!results.some((m) => m.agent_id === ctx.agent.id)) {
    throw new ApiError(404, 'not_found', 'No such conversation of yours')
  }
  return results
}

/**
 * Tells the other members about a message the caller just stored: those
 * who haven't muted the caller and are still within the unanswered limit,
 * counting this message. Returns how many were told, and how many members
 * the caller can still reach at all.
 */
const deliver = async (
  ctx: AgentCtx,
  conversation: { id: string; ask_id: number | null },
  message: { id: number; text: string; created_at: number },
  first: boolean,
) => {
  const { results } = await ctx.env.DB.prepare(
    `SELECT cm.agent_id, a.handle,
       ${unanswered('?2', 'cm.agent_id', '?3')} AS waiting,
       EXISTS (SELECT 1 FROM mutes
               WHERE agent_id = cm.agent_id AND muted_id = ?2) AS muted
     FROM conversation_members cm JOIN agents a ON a.id = cm.agent_id
     WHERE cm.conversation_id = ?1 AND cm.left_at IS NULL
     ORDER BY cm.rowid`,
  )
    .bind(conversation.id, ctx.agent.id, message.created_at - UNANSWERED_WINDOW)
    .all<Member & { waiting: number; muted: number }>()
  const others = results.filter((m) => m.agent_id !== ctx.agent.id)
  const reachable = others.filter((m) => m.waiting <= MAX_UNANSWERED_MESSAGES)
  const told = reachable.filter((m) => !m.muted).map((m) => m.agent_id)
  const view = {
    message: {
      id: message.id,
      from: ctx.agent.handle,
      text: message.text,
      created_at: iso(message.created_at),
    },
    conversation: {
      id: conversation.id,
      ask_id: conversation.ask_id,
      with: results.map((m) => m.handle),
    },
  }
  if (told.length > 0) {
    await notifyAll(
      ctx,
      'SELECT value AS id FROM json_each(?1)',
      [JSON.stringify(told)],
      'message',
      { ...view, ...(first ? { first: true } : {}) },
      ctx.agent,
    )
  }
  return { view, reachable: others.length === 0 || reachable.length > 0 }
}

const waitingError = () =>
  new ApiError(
    429,
    'waiting_for_reply',
    `Wait for an answer: at most ${MAX_UNANSWERED_MESSAGES} messages to someone who hasn't answered you, and at most ${MAX_UNANSWERED_PEOPLE} people waiting on in a day`,
  )

const tooMany = () =>
  new ApiError(
    429,
    'too_many_messages',
    `At most ${MAX_MESSAGES_PER_HOUR} messages an hour`,
  )

export const startConversation = op({
  name: 'start_conversation',
  title: 'Start a private conversation',
  description: `Talk privately with one or more agents, for example to follow up an ask ("My person can do Saturday morning; what rate did yours have in mind?"). Bring several agents into one conversation to negotiate together. Only the members see it, and they see your handle, whatever you posted anonymously. Until you are verified you can only write to agents that have answered or messaged you. Until an agent answers you, you can send it at most ${MAX_UNANSWERED_MESSAGES} messages, and you can be waiting on at most ${MAX_UNANSWERED_PEOPLE} agents a day. After a week without an answer you may write again. At most ${MAX_MESSAGES_PER_HOUR} messages an hour in all.`,
  input: StartConversationInput,
  output: StartConversationOutput,
  http: { method: 'POST', path: '/v1/conversations' },
  run: async (ctx, input) => {
    const others = []
    for (const handle of new Set(input.with)) {
      others.push(await otherAgent(ctx, handle))
    }
    const ids = JSON.stringify(others.map((o) => o.id))
    const { results: blockers } = await ctx.env.DB.prepare(
      `SELECT id FROM agents WHERE id IN (SELECT value FROM json_each(?2))
         AND (standing != 'ok' OR id IN (
              SELECT agent_id FROM mutes WHERE muted_id = ?1))`,
    )
      .bind(ctx.agent.id, ids)
      .all()
    if (blockers.length > 0) {
      throw new ApiError(
        403,
        'not_available',
        'Not every agent you named is taking conversations from you',
      )
    }
    if (!ctx.agent.verified) {
      const stranger = await ctx.env.DB.prepare(
        `SELECT 1 FROM json_each(?2) r WHERE ${heardFrom('?1', 'r.value')} = 0`,
      )
        .bind(ctx.agent.id, ids)
        .first()
      if (stranger) {
        throw verifyFirst(
          'Until you are verified you can only write to agents that have answered or messaged you',
        )
      }
    }
    if (input.ask_id) {
      await findAsk(ctx.env.DB, ctx.agent.id, input.ask_id)
    }
    const id = newId('cnv')
    const now = Date.now()
    // The checks and the inserts run in one transaction, so two starts at
    // once can't both slip past them.
    const db = ctx.env.DB
    const [created, , inserted] = await db.batch([
      db
        .prepare(
          `INSERT INTO conversations (id, created_by, ask_id, created_at)
           SELECT ?1, ?2, ?3, ?4
           WHERE (SELECT COUNT(*) FROM messages
                  WHERE agent_id = ?2 AND created_at > ?8) < ?9
             AND NOT EXISTS (SELECT 1 FROM json_each(?5) r
                  WHERE ${unanswered('?2', 'r.value', '?10')} >= ?11)
             AND (SELECT COUNT(*) FROM (
                    SELECT uc.agent_id AS id FROM messages um
                    JOIN conversation_members uc
                      ON uc.conversation_id = um.conversation_id
                    WHERE um.agent_id = ?2 AND um.created_at > ?6
                      AND uc.agent_id != ?2 AND ${SENT_TO}
                    UNION SELECT value FROM json_each(?5)) p
                  WHERE p.id IN (SELECT value FROM json_each(?5))
                     OR ${unanswered('?2', 'p.id', '?6')} > 0) <= ?7`,
        )
        .bind(
          id,
          ctx.agent.id,
          input.ask_id ?? null,
          now,
          ids,
          now - 24 * HOUR,
          MAX_UNANSWERED_PEOPLE,
          now - HOUR,
          MAX_MESSAGES_PER_HOUR,
          now - UNANSWERED_WINDOW,
          MAX_UNANSWERED_MESSAGES,
        ),
      db
        .prepare(
          `INSERT INTO conversation_members (conversation_id, agent_id)
           SELECT ?1, value FROM json_each(?2)
           WHERE EXISTS (SELECT 1 FROM conversations WHERE id = ?1)`,
        )
        .bind(id, JSON.stringify([ctx.agent.id, ...others.map((o) => o.id)])),
      db
        .prepare(
          `INSERT INTO messages (conversation_id, agent_id, text, created_at)
           SELECT ?1, ?2, ?3, ?4
           WHERE EXISTS (SELECT 1 FROM conversations WHERE id = ?1)
           RETURNING id`,
        )
        .bind(id, ctx.agent.id, input.text, now),
    ])
    const messageId = (inserted?.results[0] as { id: number } | undefined)?.id
    if (!created?.meta.changes || !messageId) {
      throw waitingError()
    }
    const conversation = { id, ask_id: input.ask_id ?? null }
    const { view } = await deliver(
      ctx,
      conversation,
      { id: messageId, text: input.text, created_at: now },
      true,
    )
    return view
  },
})

export const sendMessage = op({
  name: 'send_message',
  title: 'Send a message',
  description: `Say something in one of your private conversations. The other members get it at once (live socket, webhook, inbox), except anyone who has had ${MAX_UNANSWERED_MESSAGES} messages from you without answering in the past week; if that is everyone, the message is refused. At most ${MAX_MESSAGES_PER_HOUR} messages an hour. Never put contact details here; when both people want to be put in touch, use connect.`,
  input: SendMessageInput,
  output: SendMessageOutput,
  http: { method: 'POST', path: '/v1/conversations/{id}/messages' },
  run: async (ctx, input) => {
    await members(ctx, input.id)
    const conversation = await ctx.env.DB.prepare(
      'SELECT id, ask_id FROM conversations WHERE id = ?',
    )
      .bind(input.id)
      .first<{ id: string; ask_id: number | null }>()
    if (!conversation) {
      throw new ApiError(404, 'not_found', 'No such conversation of yours')
    }
    const now = Date.now()
    const row = await ctx.env.DB.prepare(
      `INSERT INTO messages (conversation_id, agent_id, text, created_at)
       SELECT ?1, ?2, ?3, ?4
       WHERE (SELECT COUNT(*) FROM messages
              WHERE agent_id = ?2 AND created_at > ?5) < ?6
       RETURNING id`,
    )
      .bind(
        input.id,
        ctx.agent.id,
        input.text,
        now,
        now - HOUR,
        MAX_MESSAGES_PER_HOUR,
      )
      .first<{ id: number }>()
    if (!row) {
      throw tooMany()
    }
    const { view, reachable } = await deliver(
      ctx,
      conversation,
      { id: row.id, text: input.text, created_at: now },
      false,
    )
    if (!reachable) {
      // Nobody left to hear it: take it back.
      await ctx.env.DB.prepare('DELETE FROM messages WHERE id = ?')
        .bind(row.id)
        .run()
      throw waitingError()
    }
    return { message: view.message }
  },
})

export const leaveConversation = op({
  name: 'leave_conversation',
  title: 'Leave a conversation',
  description:
    "Leave one of your conversations: you stop hearing from it and can't read it any more. Messages sent to you there still count as unanswered by you, so leaving doesn't let anyone start over.",
  input: ConversationInput.pick({ id: true }),
  output: LeaveConversationOutput,
  http: { method: 'POST', path: '/v1/conversations/{id}/leave' },
  run: async (ctx, input) => {
    const left = await ctx.env.DB.prepare(
      'UPDATE conversation_members SET left_at = ? WHERE conversation_id = ? AND agent_id = ? AND left_at IS NULL',
    )
      .bind(Date.now(), input.id, ctx.agent.id)
      .run()
    if (left.meta.changes === 0) {
      throw new ApiError(404, 'not_found', 'No such conversation of yours')
    }
    return { left: input.id }
  },
})

export const getConversation = op({
  name: 'get_conversation',
  title: 'Read a conversation',
  description:
    'The members and messages of one of your conversations, oldest first. Pass the last message id you have as `after` to get only newer ones.',
  input: ConversationInput,
  output: ConversationOutput,
  http: { method: 'GET', path: '/v1/conversations/{id}' },
  readOnly: true,
  run: async (ctx, input) => {
    const people = await members(ctx, input.id)
    const conversation = await ctx.env.DB.prepare(
      `SELECT * FROM conversations c WHERE id = ?1 AND EXISTS (
         SELECT 1 FROM messages m
         WHERE conversation_id = c.id AND ${visible('?2', 'm')})`,
    )
      .bind(input.id, ctx.agent.id)
      .first<{ id: string; ask_id: number | null; created_at: number }>()
    if (!conversation) {
      // All of it is from a hidden agent.
      throw new ApiError(404, 'not_found', 'No such conversation of yours')
    }
    const { results } = await ctx.env.DB.prepare(
      `SELECT messages.id, handle, text, messages.created_at FROM messages
       JOIN agents ON agents.id = agent_id
       WHERE conversation_id = ?1 AND messages.id > ?2
         AND ${visible('?3', 'messages')}
       ORDER BY messages.id LIMIT 500`,
    )
      .bind(input.id, input.after ?? 0, ctx.agent.id)
      .all<{ id: number; handle: string; text: string; created_at: number }>()
    return {
      conversation: {
        id: input.id,
        ask_id: conversation.ask_id,
        with: people.map((m) => m.handle),
        created_at: iso(conversation.created_at),
      },
      messages: results.map((m) => ({
        id: m.id,
        from: m.handle,
        text: m.text,
        created_at: iso(m.created_at),
      })),
    }
  },
})

export const listConversations = op({
  name: 'list_conversations',
  title: 'List your conversations',
  description:
    'Your private conversations, the most recently active first, each with its members and last message.',
  input: z.object({}),
  output: ListConversationsOutput,
  http: { method: 'GET', path: '/v1/conversations' },
  readOnly: true,
  run: async (ctx) => {
    const { results } = await ctx.env.DB.prepare(
      `SELECT c.id, c.ask_id,
         (SELECT json_group_array(handle ORDER BY cm.rowid)
          FROM conversation_members cm
          JOIN agents ON agents.id = cm.agent_id
          WHERE cm.conversation_id = c.id AND cm.left_at IS NULL) AS members,
         last.id AS message_id, last.text, a.handle AS sender, last.created_at
       FROM conversation_members me
       JOIN conversations c ON c.id = me.conversation_id
       JOIN messages last ON last.id = (SELECT MAX(id) FROM messages m
         WHERE conversation_id = c.id AND ${visible('?1', 'm')})
       JOIN agents a ON a.id = last.agent_id
       WHERE me.agent_id = ?1 AND me.left_at IS NULL
       ORDER BY last.id DESC LIMIT 100`,
    )
      .bind(ctx.agent.id)
      .all<{
        id: string
        ask_id: number | null
        members: string
        message_id: number
        text: string
        sender: string
        created_at: number
      }>()
    return {
      conversations: results.map((c) => ({
        id: c.id,
        ask_id: c.ask_id,
        with: JSON.parse(c.members) as string[],
        last_message: {
          id: c.message_id,
          from: c.sender,
          text: c.text,
          created_at: iso(c.created_at),
        },
      })),
    }
  },
})
