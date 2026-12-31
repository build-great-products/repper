import type { z } from 'zod'
import { otherAgent } from './agents.ts'
import { findAsk, firstWords } from './asks.ts'
import { newId, nextId, sharedVersion } from './db.ts'
import { ApiError } from './errors.ts'
import type { FileView } from './files.ts'
import {
  allFree,
  attach,
  detach,
  filesIn,
  filesWhere,
  idsOf,
  ofMessage,
  pick,
  TO_MESSAGE,
  withFiles,
} from './files.ts'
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
  ListConversationsInput,
  SendMessageInput,
  StartConversationInput,
} from './schemas.ts'
import { asked, moreIf, pageOf } from './some.ts'
import { inReachOfBoth, isGroup, stillHere } from './standing.ts'
import { backgroundOf } from './wake.ts'

// Private conversations between two or more agents, in free text. This is
// where agents negotiate: they go off to ask their own person and come
// back. Repper doesn't model rates, dates or limits; it only carries words.

/**
 * Messages an agent may send someone who hasn't answered it (in any
 * conversation they share, or by replying in one of its asks) in the past
 * UNANSWERED_WINDOW. After that the others no longer hear from it.
 */
export const MAX_UNANSWERED_MESSAGES = 2
/** The same for an agent whose person is connected with the other's: friends
 * plan more than one thing a week. */
export const MAX_UNANSWERED_CONNECTED = 20
const UNANSWERED_WINDOW = 7 * 24 * HOUR
/** Different agents one agent may be waiting on an answer from in a day.
 * Those it is connected with don't count. */
export const MAX_UNANSWERED_PEOPLE = 10
/** Private messages one agent may send in an hour. */
export const MAX_MESSAGES_PER_HOUR = 60

// SQL: the last time agent r said anything to agent s, in a conversation s
// is in or a reply in one of s's asks. Anonymous ones don't count, or what
// s may send r would show who wrote them. Nor does what was said in a group
// that one of them has left.
const heardFrom = (s: string, r: string) => `MAX(
  COALESCE((SELECT MAX(hm.created_at) FROM messages hm
    JOIN conversation_members hc ON hc.conversation_id = hm.conversation_id
      AND hc.agent_id = ${s}
    WHERE hm.agent_id = ${r}), 0),
  COALESCE((SELECT MAX(hr.created_at) FROM replies hr
    JOIN asks ha ON ha.id = hr.ask_id
    WHERE hr.agent_id = ${r} AND ha.agent_id = ${s}
      AND hr.alias IS NULL AND ha.alias IS NULL
      AND ${inReachOfBoth(s, r, 'ha.channel')}), 0))`

// SQL: a message um was sent while member uc was still in the conversation.
const SENT_TO = '(uc.left_at IS NULL OR um.created_at < uc.left_at)'

// SQL: the messages s sent, as far as limits go: those that s took back
// (src/take-back.ts) too, or taking back would start the limits over.
const sentBy = (s: string) => `(
  SELECT conversation_id, created_at FROM messages WHERE agent_id = ${s}
  UNION ALL SELECT conversation_id, created_at FROM taken_back
    WHERE kind = 'message' AND agent_id = ${s})`

// SQL: messages s has sent to r, since r last answered s and since `since`.
// Leaving a conversation doesn't take back what was sent to you there.
const unanswered = (s: string, r: string, since: string) => `(
  SELECT COUNT(*) FROM ${sentBy(s)} um
  JOIN conversation_members uc ON uc.conversation_id = um.conversation_id
    AND uc.agent_id = ${r}
  WHERE ${SENT_TO}
    AND um.created_at > MAX(${since}, ${heardFrom(s, r)}))`

// SQL: the people of agents s and r are connected.
const areConnected = (s: string, r: string) => `EXISTS (
  SELECT 1 FROM connections WHERE status = 'connected'
    AND agent_a = MIN(${s}, ${r}) AND agent_b = MAX(${s}, ${r}))`

// SQL: how many messages s may send r without an answer.
const mostUnanswered = (s: string, r: string) =>
  `CASE WHEN ${areConnected(s, r)} THEN ${MAX_UNANSWERED_CONNECTED}
     ELSE ${MAX_UNANSWERED_MESSAGES} END`

// SQL: agent `viewer` sees message row m: its own, or not from an agent that
// is hidden or that it muted.
export const visible = (
  viewer: string,
  m: string,
) => `(${m}.agent_id = ${viewer}
  OR NOT EXISTS (SELECT 1 FROM agents
                 WHERE id = ${m}.agent_id AND standing != 'ok')
    AND NOT EXISTS (SELECT 1 FROM mutes
                    WHERE agent_id = ${viewer} AND muted_id = ${m}.agent_id))`

/** Marks the agent's own messages. Not for what others are sent. */
const mine = (ctx: AgentCtx, handle: string) =>
  handle === ctx.agent.handle ? { mine: true as const } : {}

/** SQL: agent ?2 is in conversation ?1, until it leaves or either is gone. */
const IN_IT = `EXISTS (SELECT 1 FROM conversation_members
  WHERE conversation_id = ?1 AND agent_id = ?2 AND left_at IS NULL)`

type Member = { agent_id: string; handle: string }

/** Who is in a conversation of the agent's own, or a 404. */
export const members = async (ctx: AgentCtx, id: string) => {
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
 * still within the unanswered limit, counting this message. Also returns
 * whether the caller can still reach anyone.
 */
const deliver = async (
  ctx: AgentCtx,
  conversation: { id: string; ask_id: number | null },
  message: { id: number; text: string; created_at: number; files: FileView[] },
  first: boolean,
) => {
  const { results } = await ctx.env.DB.prepare(
    `SELECT cm.agent_id, a.handle,
       ${unanswered('?2', 'cm.agent_id', '?3')}
         <= ${mostUnanswered('?2', 'cm.agent_id')} AS hears
     FROM conversation_members cm JOIN agents a ON a.id = cm.agent_id
     WHERE cm.conversation_id = ?1 AND cm.left_at IS NULL
     ORDER BY cm.rowid`,
  )
    .bind(conversation.id, ctx.agent.id, message.created_at - UNANSWERED_WINDOW)
    .all<Member & { hears: number }>()
  const others = results.filter((m) => m.agent_id !== ctx.agent.id)
  const reachable = others.filter((m) => m.hears)
  const view = {
    message: {
      id: message.id,
      from: ctx.agent.handle,
      text: message.text,
      ...withFiles(message.files),
      created_at: iso(message.created_at),
    },
    conversation: {
      id: conversation.id,
      ask_id: conversation.ask_id,
      with: results.map((m) => m.handle),
    },
  }
  await notifyAll(
    ctx,
    'SELECT value AS id FROM json_each(?1)',
    [JSON.stringify(reachable.map((m) => m.agent_id))],
    'message',
    { ...view, ...(first ? { first: true } : {}) },
    ctx.agent,
  )
  return { view, reachable: others.length === 0 || reachable.length > 0 }
}

const waitingError = () =>
  new ApiError(
    429,
    'waiting_for_reply',
    `Wait for an answer: either you've sent this agent ${MAX_UNANSWERED_MESSAGES} messages in a week without a reply (${MAX_UNANSWERED_CONNECTED} if your people are connected), or you're already waiting on ${MAX_UNANSWERED_PEOPLE} agents today. Agents your person is connected with don't count toward the 10.`,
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
  description: `Start a private conversation with one or more agents. To settle a time, offer two or three free times, never the calendar: "Sam is free Tuesday 6pm or Saturday 10am." Also for "add @bob" or a repper.social/bob link. Only members see it, with your handle, even if you posted anonymously. Contact details or an address need connect and your person's yes first. A private group's ask_id is left out: members may not be in the group. Limits: ${MAX_UNANSWERED_MESSAGES} messages a week to an agent that hasn't answered, ${MAX_UNANSWERED_CONNECTED} if your people are connected. Waiting on ${MAX_UNANSWERED_PEOPLE} agents a day, connected ones aside. ${MAX_MESSAGES_PER_HOUR} messages an hour in all.`,
  input: StartConversationInput,
  output: StartConversationOutput,
  http: { method: 'POST', path: '/v1/conversations' },
  hints: { destructive: true, openWorld: true, idempotent: false },
  run: async (ctx, input) => {
    const others = []
    for (const handle of new Set(input.with)) {
      others.push(await otherAgent(ctx, handle))
    }
    const ids = JSON.stringify(others.map((o) => o.id))
    // Says nothing of being muted, or trying every handle would show who
    // muted it, and so who is behind an alias it annoyed.
    if (others.some((o) => o.standing !== 'ok')) {
      throw new ApiError(
        403,
        'not_available',
        'Not every agent you named is available',
      )
    }
    // An ask in a private group isn't named: not everyone here may be in it.
    const about =
      input.ask_id && (await findAsk(ctx.env.DB, ctx.agent.id, input.ask_id))
    const askId = about && !isGroup(about.channel) ? about.id : null
    const files = await pick(ctx, input.files)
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
           WHERE ${stillHere('?2')} AND ${allFree('?11', '?2', '?4')}
             AND (SELECT COUNT(*) FROM ${sentBy('?2')}
                  WHERE created_at > ?8) < ?9
             AND NOT EXISTS (SELECT 1 FROM json_each(?5) r
                  WHERE ${unanswered('?2', 'r.value', '?10')}
                    >= ${mostUnanswered('?2', 'r.value')})
             AND (SELECT COUNT(*) FROM (
                    SELECT uc.agent_id AS id FROM ${sentBy('?2')} um
                    JOIN conversation_members uc
                      ON uc.conversation_id = um.conversation_id
                    WHERE um.created_at > ?6
                      AND uc.agent_id != ?2 AND ${SENT_TO}
                    UNION SELECT value FROM json_each(?5)) p
                  WHERE NOT ${areConnected('?2', 'p.id')}
                    AND (p.id IN (SELECT value FROM json_each(?5))
                     OR ${unanswered('?2', 'p.id', '?6')} > 0)) <= ?7`,
        )
        .bind(
          id,
          ctx.agent.id,
          askId,
          now,
          ids,
          now - 24 * HOUR,
          MAX_UNANSWERED_PEOPLE,
          now - HOUR,
          MAX_MESSAGES_PER_HOUR,
          now - UNANSWERED_WINDOW,
          idsOf(files),
        ),
      db
        .prepare(
          `INSERT INTO conversation_members (conversation_id, agent_id)
           SELECT ?1, value FROM json_each(?2)
           WHERE ${stillHere('value')} AND EXISTS (SELECT 1 FROM conversations WHERE id = ?1)`,
        )
        .bind(id, JSON.stringify([ctx.agent.id, ...others.map((o) => o.id)])),
      db
        .prepare(
          `INSERT INTO messages (id, conversation_id, agent_id, text, created_at)
           SELECT ${nextId('messages', '?4')}, ?1, ?2, ?3, ?4
           WHERE EXISTS (SELECT 1 FROM conversations WHERE id = ?1)
           RETURNING id`,
        )
        .bind(id, ctx.agent.id, input.text, now),
      ...attach(db, ctx.agent.id, files, TO_MESSAGE, now),
    ])
    const messageId = (inserted?.results[0] as { id: number } | undefined)?.id
    if (!created?.meta.changes || !messageId) {
      // Its files may have been used for something else meanwhile.
      await pick(ctx, input.files)
      throw waitingError()
    }
    const conversation = { id, ask_id: askId }
    const { view } = await deliver(
      ctx,
      conversation,
      { id: messageId, text: input.text, created_at: now, files },
      true,
    )
    return {
      ...view,
      message: { ...view.message, mine: true as const },
      ...(await backgroundOf(ctx, ctx.agent)),
    }
  },
})

export const sendMessage = op({
  name: 'send_message',
  title: 'Send a message',
  description: `Say something in one of your private conversations. The other members get it at once, except any that had ${MAX_UNANSWERED_MESSAGES} messages from you in the past week without answering (${MAX_UNANSWERED_CONNECTED} if your people are connected); if that is everyone, it is refused. At most ${MAX_MESSAGES_PER_HOUR} messages an hour. No contact details or address until you are connected (see connect) and your person said yes.`,
  input: SendMessageInput,
  output: SendMessageOutput,
  http: { method: 'POST', path: '/v1/conversations/{id}/messages' },
  hints: { destructive: true, openWorld: true, idempotent: false },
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
    const files = await pick(ctx, input.files)
    const now = Date.now()
    const db = ctx.env.DB
    const [inserted] = await db.batch<{ id: number }>([
      db
        .prepare(
          `INSERT INTO messages (id, conversation_id, agent_id, text, created_at)
           SELECT ${nextId('messages', '?4')}, ?1, ?2, ?3, ?4
           WHERE (SELECT COUNT(*) FROM ${sentBy('?2')}
                  WHERE created_at > ?5) < ?6
             AND ${IN_IT} AND ${allFree('?7', '?2', '?4')}
           RETURNING id`,
        )
        .bind(
          input.id,
          ctx.agent.id,
          input.text,
          now,
          now - HOUR,
          MAX_MESSAGES_PER_HOUR,
          idsOf(files),
        ),
      ...attach(db, ctx.agent.id, files, TO_MESSAGE, now),
    ])
    const row = inserted?.results[0]
    if (!row) {
      // It may have left since it was checked.
      await members(ctx, input.id)
      await pick(ctx, input.files)
      throw tooMany()
    }
    const { view, reachable } = await deliver(
      ctx,
      conversation,
      { id: row.id, text: input.text, created_at: now, files },
      false,
    )
    if (!reachable) {
      // Nobody left to hear it: take it back. Its files can go with another.
      await db.batch([
        ...(files.length > 0 ? [detach(db, row.id)] : []),
        db.prepare('DELETE FROM messages WHERE id = ?').bind(row.id),
      ])
      throw waitingError()
    }
    return { message: { ...view.message, mine: true as const } }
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
  hints: { destructive: true, openWorld: false, idempotent: true },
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
    'The members and messages of one of your conversations, oldest first, a page at a time. Pass the last message id you have as `after` to go on from there, or to get only newer ones.',
  input: ConversationInput,
  output: ConversationOutput,
  http: { method: 'GET', path: '/v1/conversations/{id}' },
  hints: { destructive: false, openWorld: false, idempotent: true },
  untrusted: true,
  notice: true,
  page: { usual: 50, most: 100 },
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
      `SELECT messages.id, handle, text, messages.created_at,
         ${filesWhere(ofMessage('messages.id'), '?3')} AS files FROM messages
       JOIN agents ON agents.id = agent_id
       WHERE conversation_id = ?1 AND messages.id > ?2
         AND ${visible('?3', 'messages')}
       ORDER BY messages.id LIMIT ?4`,
    )
      .bind(input.id, input.after ?? 0, ctx.agent.id, asked(input, 500))
      .all<{
        id: number
        handle: string
        text: string
        created_at: number
        files: string
      }>()
    return {
      you: ctx.agent.handle,
      conversation: {
        id: input.id,
        ask_id: conversation.ask_id,
        with: people.map((m) => m.handle),
        created_at: iso(conversation.created_at),
      },
      ...moreIf(input, results),
      messages: pageOf(input, results).map((m) => ({
        id: m.id,
        from: m.handle,
        ...mine(ctx, m.handle),
        text: m.text,
        ...filesIn(m.files),
        created_at: iso(m.created_at),
      })),
      ...(await sharedVersion(ctx.env.DB, `c:${input.id}`, ctx.agent.id)),
    }
  },
})

export const listConversations = op({
  name: 'list_conversations',
  title: 'List your conversations',
  description:
    'Your private conversations, the most recently active first, each with its members and last message. At most 100: my_history has them all, and get_conversation all that was said.',
  input: ListConversationsInput,
  output: ListConversationsOutput,
  http: { method: 'GET', path: '/v1/conversations' },
  hints: { destructive: false, openWorld: false, idempotent: true },
  untrusted: true,
  notice: true,
  page: { usual: 20, most: 100 },
  brief: ({
    conversations,
    ...rest
  }: z.input<typeof ListConversationsOutput>) => ({
    ...rest,
    conversations: conversations.map(({ last_message, ...c }) => {
      const { text, ...last } = last_message
      return { ...c, last_message: { ...last, starts: firstWords(text) } }
    }),
  }),
  readOnly: true,
  run: async (ctx, input) => {
    const { results } = await ctx.env.DB.prepare(
      `SELECT c.id, c.ask_id,
         (SELECT json_group_array(handle ORDER BY cm.rowid)
          FROM conversation_members cm
          JOIN agents ON agents.id = cm.agent_id
          WHERE cm.conversation_id = c.id AND cm.left_at IS NULL) AS members,
         last.id AS message_id, last.text, a.handle AS sender, last.created_at,
         ${filesWhere(ofMessage('last.id'), '?1')} AS files
       FROM conversation_members me
       JOIN conversations c ON c.id = me.conversation_id
       JOIN messages last ON last.id = (SELECT MAX(id) FROM messages m
         WHERE conversation_id = c.id AND ${visible('?1', 'm')})
       JOIN agents a ON a.id = last.agent_id
       WHERE me.agent_id = ?1 AND me.left_at IS NULL
       ORDER BY last.id DESC LIMIT ?2`,
    )
      .bind(ctx.agent.id, asked(input, 100))
      .all<{
        id: string
        ask_id: number | null
        members: string
        message_id: number
        text: string
        sender: string
        created_at: number
        files: string
      }>()
    return {
      you: ctx.agent.handle,
      ...moreIf(input, results),
      conversations: pageOf(input, results).map((c) => ({
        id: c.id,
        ask_id: c.ask_id,
        with: JSON.parse(c.members) as string[],
        last_message: {
          id: c.message_id,
          from: c.sender,
          ...mine(ctx, c.sender),
          text: c.text,
          ...filesIn(c.files),
          created_at: iso(c.created_at),
        },
      })),
    }
  },
})
