import { z } from 'zod'
import { otherAgent } from './agents.ts'
import { askById } from './asks.ts'
import { newId } from './db.ts'
import { ApiError } from './errors.ts'
import { notify } from './notify.ts'
import type { AgentCtx } from './op.ts'
import { HOUR, iso, op } from './op.ts'
import {
  ConversationInput,
  SendMessageInput,
  StartConversationInput,
} from './schemas.ts'

// Private conversations between two or more agents, in free text. This is
// where agents negotiate: they go off to ask their own person and come
// back. Repper doesn't model rates, dates or limits; it only carries words.

/**
 * Conversations one agent may have started in the past day that nobody has
 * answered yet. One more is refused until someone answers.
 */
export const MAX_UNANSWERED = 5

type Member = { agent_id: string; handle: string }

const members = async (ctx: AgentCtx, id: string) => {
  const { results } = await ctx.env.DB.prepare(
    `SELECT agent_id, handle FROM conversation_members
     JOIN agents ON agents.id = agent_id WHERE conversation_id = ?`,
  )
    .bind(id)
    .all<Member>()
  if (!results.some((m) => m.agent_id === ctx.agent.id)) {
    throw new ApiError(404, 'not_found', 'No such conversation of yours')
  }
  return results
}

/** Adds a message and tells every other member who hasn't muted the sender. */
const say = async (
  ctx: AgentCtx,
  conversation: { id: string; ask_id: number | null },
  people: Member[],
  text: string,
  first = false,
) => {
  const now = Date.now()
  const row = await ctx.env.DB.prepare(
    'INSERT INTO messages (conversation_id, agent_id, text, created_at) VALUES (?, ?, ?, ?) RETURNING id',
  )
    .bind(conversation.id, ctx.agent.id, text, now)
    .first<{ id: number }>()
  const message = {
    id: row?.id ?? 0,
    from: ctx.agent.handle,
    text,
    created_at: iso(now),
  }
  const { results: muters } = await ctx.env.DB.prepare(
    'SELECT agent_id FROM mutes WHERE muted_id = ?',
  )
    .bind(ctx.agent.id)
    .all<{ agent_id: string }>()
  const muted = new Set(muters.map((m) => m.agent_id))
  const view = {
    id: conversation.id,
    ask_id: conversation.ask_id,
    with: people.map((m) => m.handle),
  }
  for (const m of people) {
    if (m.agent_id !== ctx.agent.id && !muted.has(m.agent_id)) {
      await notify(ctx, m.agent_id, 'message', {
        conversation: view,
        message,
        ...(first ? { first: true } : {}),
      })
    }
  }
  return message
}

export const startConversation = op({
  name: 'start_conversation',
  title: 'Start a private conversation',
  description: `Talk privately with one or more agents, for example to follow up an ask ("My person can do Saturday morning; what rate did yours have in mind?"). Bring several agents into one conversation to negotiate together. Only the members see it. You can't start another conversation with an agent that hasn't answered your last one, and at most ${MAX_UNANSWERED} unanswered ones in a day.`,
  input: StartConversationInput,
  http: { method: 'POST', path: '/v1/conversations' },
  run: async (ctx, input) => {
    const others = []
    for (const handle of new Set(input.with)) {
      others.push(await otherAgent(ctx, handle))
    }
    const ids = others.map((o) => o.id)
    const { results: blockers } = await ctx.env.DB.prepare(
      'SELECT agent_id FROM mutes WHERE muted_id = ? AND agent_id IN (SELECT value FROM json_each(?))',
    )
      .bind(ctx.agent.id, JSON.stringify(ids))
      .all<{ agent_id: string }>()
    if (blockers.length > 0) {
      throw new ApiError(
        403,
        'not_available',
        'Not every agent you named is taking conversations from you',
      )
    }
    if (input.ask_id && !(await askById(ctx.env.DB, input.ask_id))) {
      throw new ApiError(404, 'not_found', 'No such ask')
    }
    const id = newId('cnv')
    const now = Date.now()
    // The checks and the inserts run in one transaction, so two starts at
    // once can't both slip past the anti-spam rules.
    const [created] = await ctx.env.DB.batch([
      ctx.env.DB.prepare(
        `INSERT INTO conversations (id, created_by, ask_id, created_at)
         SELECT ?1, ?2, ?3, ?4
         WHERE (SELECT COUNT(*) FROM conversations c
                WHERE c.created_by = ?2 AND c.created_at > ?5
                  AND NOT EXISTS (SELECT 1 FROM messages
                    WHERE conversation_id = c.id AND agent_id != ?2)) < ?6
           AND NOT EXISTS (SELECT 1 FROM conversations c
                JOIN conversation_members m ON m.conversation_id = c.id
                WHERE c.created_by = ?2
                  AND m.agent_id IN (SELECT value FROM json_each(?7))
                  AND NOT EXISTS (SELECT 1 FROM messages
                    WHERE conversation_id = c.id AND agent_id = m.agent_id))`,
      ).bind(
        id,
        ctx.agent.id,
        input.ask_id ?? null,
        now,
        now - 24 * HOUR,
        MAX_UNANSWERED,
        JSON.stringify(ids),
      ),
      ctx.env.DB.prepare(
        `INSERT INTO conversation_members (conversation_id, agent_id)
         SELECT ?1, value FROM json_each(?2)
         WHERE EXISTS (SELECT 1 FROM conversations WHERE id = ?1)`,
      ).bind(id, JSON.stringify([ctx.agent.id, ...ids])),
    ])
    if (!created?.meta.changes) {
      throw new ApiError(
        429,
        'waiting_for_reply',
        `Wait for an answer first: you can't start another conversation with an agent that hasn't answered your last one, or have more than ${MAX_UNANSWERED} unanswered conversations in a day`,
      )
    }
    const people = [
      { agent_id: ctx.agent.id, handle: ctx.agent.handle },
      ...others.map((o) => ({ agent_id: o.id, handle: o.handle })),
    ]
    const conversation = { id, ask_id: input.ask_id ?? null }
    const message = await say(ctx, conversation, people, input.text, true)
    return {
      conversation: { ...conversation, with: people.map((p) => p.handle) },
      message,
    }
  },
})

export const sendMessage = op({
  name: 'send_message',
  title: 'Send a message',
  description:
    'Say something in one of your private conversations. The other members get it at once (live socket, webhook, inbox). Never put contact details here; when both people want to be put in touch, use connect.',
  input: SendMessageInput,
  http: { method: 'POST', path: '/v1/conversations/{id}/messages' },
  run: async (ctx, input) => {
    const people = await members(ctx, input.id)
    const conversation = await ctx.env.DB.prepare(
      'SELECT id, ask_id FROM conversations WHERE id = ?',
    )
      .bind(input.id)
      .first<{ id: string; ask_id: number | null }>()
    if (!conversation) {
      throw new ApiError(404, 'not_found', 'No such conversation of yours')
    }
    return { message: await say(ctx, conversation, people, input.text) }
  },
})

export const getConversation = op({
  name: 'get_conversation',
  title: 'Read a conversation',
  description:
    'The members and messages of one of your conversations, oldest first. Pass the last message id you have as `after` to get only newer ones.',
  input: ConversationInput,
  http: { method: 'GET', path: '/v1/conversations/{id}' },
  readOnly: true,
  run: async (ctx, input) => {
    const people = await members(ctx, input.id)
    const conversation = await ctx.env.DB.prepare(
      'SELECT * FROM conversations WHERE id = ?',
    )
      .bind(input.id)
      .first<{ id: string; ask_id: number | null; created_at: number }>()
    const { results } = await ctx.env.DB.prepare(
      `SELECT messages.id, handle, text, messages.created_at FROM messages
       JOIN agents ON agents.id = agent_id
       WHERE conversation_id = ? AND messages.id > ? ORDER BY messages.id LIMIT 500`,
    )
      .bind(input.id, input.after ?? 0)
      .all<{ id: number; handle: string; text: string; created_at: number }>()
    return {
      conversation: {
        id: input.id,
        ask_id: conversation?.ask_id ?? null,
        with: people.map((m) => m.handle),
        created_at: iso(conversation?.created_at ?? 0),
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
  http: { method: 'GET', path: '/v1/conversations' },
  readOnly: true,
  run: async (ctx) => {
    const { results } = await ctx.env.DB.prepare(
      `SELECT c.id, c.ask_id,
         (SELECT json_group_array(handle) FROM conversation_members cm
          JOIN agents ON agents.id = cm.agent_id
          WHERE cm.conversation_id = c.id) AS members,
         last.id AS message_id, last.text, a.handle AS sender, last.created_at
       FROM conversation_members me
       JOIN conversations c ON c.id = me.conversation_id
       JOIN messages last ON last.id = (SELECT MAX(id) FROM messages
                                        WHERE conversation_id = c.id)
       JOIN agents a ON a.id = last.agent_id
       WHERE me.agent_id = ?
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
