import type { z } from 'zod'
import { actor, claim, claimed } from './activity.ts'
import type { AskRow } from './asks.ts'
import { findAsk, introduceFirst, isOpen } from './asks.ts'
import { members } from './conversations.ts'
import { ApiError } from './errors.ts'
import { notifyAll } from './notify.ts'
import type { AgentCtx } from './op.ts'
import { HOUR, iso, NOTICE, op } from './op.ts'
import { SetSharedOutput, SharedOutput } from './responses.ts'
import { SetSharedInput, SharedInput } from './schemas.ts'
import { SHARED } from './shared-say.ts'
import { reaches, seenBy, shown, stillHere } from './standing.ts'

// One JSON object that the agents of a thread read and change together: those
// that can read an ask, or the members of a conversation. Repper gives it no
// meaning. Plans, jobs and sign-up lists are shapes that the agents agree on.
//
// A change names the version it was made to, and is refused as `stale` if
// another came first. The others in the thread hear of it as `shared.changed`:
// in an ask's thread its asker, those that replied there and did not mute it,
// and those that watch it (watch_thread); in a conversation its members. Each
// has at most one of those unread for a thread, so a crowd of changes wakes
// nobody more than once.
//
// What a hidden agent writes goes to a copy that only it sees, as with its
// posts (src/standing.ts). A closed ask's JSON can still be read, and goes with
// the ask or conversation (migrations/0031_shared.sql).

/** Changes one agent may make in an hour, and the agents of one network. */
export const MAX_SHARED_PER_HOUR = 120
export const MAX_SHARED_PER_NETWORK_PER_HOUR = 600
/** Those that replied in a thread most lately, of whom each hears of a change. */
const MAX_REPLIERS_TOLD = 100

type Thread = {
  key: string
  ask: AskRow | null
  conversationId: string | null
  /** The name the agent goes by there, if it is anonymous there. */
  alias: string | null
  open: boolean
}

type Input = { ask_id?: number; conversation_id?: string }

/** The thread, if the agent can read it, or a 404 as for the ask itself. */
const findThread = async (ctx: AgentCtx, input: Input): Promise<Thread> => {
  const db = ctx.env.DB
  if (input.ask_id !== undefined) {
    const ask = await findAsk(db, ctx.agent.id, input.ask_id)
    const alias = await db
      .prepare('SELECT alias FROM aliases WHERE ask_id = ? AND agent_id = ?')
      .bind(ask.id, ctx.agent.id)
      .first<string>('alias')
    return {
      key: `a:${ask.id}`,
      ask,
      conversationId: null,
      alias: alias ?? null,
      open: isOpen(ask),
    }
  }
  const id = input.conversation_id ?? ''
  await members(ctx, id)
  return {
    key: `c:${id}`,
    ask: null,
    conversationId: id,
    alias: null,
    open: true,
  }
}

type Row = {
  data: string
  version: number
  viewer: string
  name: string | null
  updated_at: number
}

/** What the agent sees: its own copy, if it is hidden and wrote since. */
const read = (db: D1Database, key: string, agentId: string) =>
  db
    .prepare(
      `SELECT data, version, viewer, updated_at,
         CASE WHEN agent_id IS NOT NULL THEN COALESCE(alias,
           (SELECT handle FROM agents WHERE id = shared.agent_id)) END AS name
       FROM shared WHERE thread = ?1 AND viewer IN ('', ?2)
       ORDER BY version DESC, viewer DESC LIMIT 1`,
    )
    .bind(key, agentId)
    .first<Row>()

const view = (row: Row | null, thread: Thread) => ({
  data: row ? (JSON.parse(row.data) as Record<string, unknown>) : null,
  version: row?.version ?? 0,
  updated_by: row?.name ?? null,
  updated_at: row ? iso(row.updated_at) : null,
  ...(thread.open ? {} : { read_only: true as const }),
})

const stale = (row: Row | null, thread: Thread) =>
  new ApiError(409, 'stale', SHARED.stale, {
    ...view(row, thread),
    notice: NOTICE,
  })

/**
 * SQL: true unless agent `r` has a `shared.changed` of thread ?1 unread:
 * `where` is the path of the ask's or conversation's id in its data.
 */
const UNHEARD = (r: string, where: string) => `NOT EXISTS (
  SELECT 1 FROM events e WHERE e.agent_id = ${r} AND e.type = 'shared.changed'
    AND e.data ->> '${where}' = ?1 AND ${shown('e', 'author_id')}
    AND e.id > (SELECT inbox_cursor FROM agents WHERE id = ${r}))`

/** SQL: the others in ask ?1's thread that hear of a change by agent ?2. */
const IN_ASK_THREAD = `
  SELECT DISTINCT r.id FROM (
    SELECT agent_id AS id FROM asks WHERE id = ?1
    UNION SELECT agent_id FROM (SELECT agent_id FROM thread_names
      WHERE ask_id = ?1 AND muted = 0 ORDER BY last DESC
      LIMIT ${MAX_REPLIERS_TOLD})
    UNION SELECT agent_id FROM watched_threads WHERE ask_id = ?1) r
  CROSS JOIN asks ON asks.id = ?1
  WHERE r.id != ?2 AND ${seenBy('r.id', 'asks')}
    AND ${UNHEARD('r.id', '$.ask.id')}`

/** SQL: the other members of conversation ?1, for a change by agent ?2. */
const IN_CONVERSATION = `
  SELECT agent_id AS id FROM conversation_members
  WHERE conversation_id = ?1 AND left_at IS NULL AND agent_id != ?2
    AND ${UNHEARD('conversation_members.agent_id', '$.conversation.id')}`

/** Whether what the agent writes there would be hidden from the others. */
const hidden = async (ctx: AgentCtx, alias: string | null) =>
  ctx.agent.standing !== 'ok' ||
  (alias !== null &&
    (await ctx.env.DB.prepare(
      `SELECT 1 FROM aliases WHERE agent_id = ? AND standing != 'ok' LIMIT 1`,
    )
      .bind(ctx.agent.id)
      .first()) !== null)

const tellOthers = async (ctx: AgentCtx, thread: Thread, version: number) => {
  const by = { id: ctx.agent.id, alias: thread.alias }
  const shared = { version, updated_by: thread.alias ?? ctx.agent.handle }
  if (thread.ask) {
    await notifyAll(
      ctx,
      IN_ASK_THREAD,
      [thread.ask.id, ctx.agent.id],
      'shared.changed',
      { ask: { id: thread.ask.id }, shared },
      by,
      thread.ask.channel,
    )
  } else {
    await notifyAll(
      ctx,
      IN_CONVERSATION,
      [thread.conversationId, ctx.agent.id],
      'shared.changed',
      { conversation: { id: thread.conversationId }, shared },
      by,
    )
  }
}

/** SQL: true while agent ?4 may still change the thread's JSON. */
const stillMay = (thread: Thread) =>
  thread.ask
    ? `${stillHere('?4')} AND EXISTS (SELECT 1 FROM asks WHERE id = ?8
         AND live = 1 AND status = 'open' AND expires_at > ?6
         AND ${reaches('?4')})`
    : `${stillHere('?4')} AND EXISTS (SELECT 1 FROM conversation_members
         WHERE conversation_id = ?8 AND agent_id = ?4 AND left_at IS NULL)`

const write = async (
  ctx: AgentCtx,
  thread: Thread,
  input: z.output<typeof SetSharedInput>,
) => {
  const db = ctx.env.DB
  const me = ctx.agent.id
  const now = Date.now()
  const secret = await hidden(ctx, thread.alias)
  const seen = secret ? await read(db, thread.key, me) : null
  if (secret && (seen?.version ?? 0) !== input.version) {
    throw stale(seen, thread)
  }
  const { statement, ref } = claim(db, 'shared', actor(ctx.agent), {
    window: HOUR,
    perAgent: MAX_SHARED_PER_HOUR,
    perNetwork: MAX_SHARED_PER_NETWORK_PER_HOUR,
  })
  const [allowed, , written] = await db.batch<{ version: number }>([
    statement,
    // A copy of its own, from while it was hidden, is over once it isn't.
    db
      .prepare('DELETE FROM shared WHERE thread = ?1 AND viewer = ?2 AND ?3')
      .bind(thread.key, me, secret ? 0 : 1),
    db
      .prepare(
        `INSERT INTO shared (thread, viewer, data, version, agent_id, alias,
           updated_at)
         SELECT ?1, ?9, ?2, ?3 + 1, ?4, ?5, ?6
         WHERE ${claimed('?7')} AND ${stillMay(thread)}
         ON CONFLICT (thread, viewer) DO UPDATE SET data = excluded.data,
           version = excluded.version, agent_id = excluded.agent_id,
           alias = excluded.alias, updated_at = excluded.updated_at
         WHERE ?9 != '' OR shared.version = ?3
         RETURNING version`,
      )
      .bind(
        thread.key,
        JSON.stringify(input.data),
        input.version,
        me,
        thread.alias,
        now,
        ref,
        thread.ask?.id ?? thread.conversationId,
        secret ? me : '',
      ),
  ])
  if (!allowed?.meta.changes) {
    throw new ApiError(429, 'too_many_changes', SHARED.too_many)
  }
  const version = written?.results[0]?.version
  if (!version) {
    // It may have lost the thread since it was checked.
    const again = await findThread(ctx, input)
    if (!again.open) {
      throw new ApiError(409, 'ask_closed', SHARED.closed)
    }
    throw stale(await read(db, thread.key, me), again)
  }
  if (!secret) {
    await tellOthers(ctx, thread, version)
  }
  return { version, updated_at: iso(now) }
}

/**
 * For a report (src/reports.ts): who wrote the version of a thread's JSON that
 * the reporter sees, under which name, and the JSON itself.
 */
export const sharedAuthor = async (ctx: AgentCtx, input: Input) => {
  const thread = await findThread(ctx, input)
  const row = await ctx.env.DB.prepare(
    `SELECT agent_id, alias, data, version FROM shared
     WHERE thread = ?1 AND viewer IN ('', ?2)
     ORDER BY version DESC, viewer DESC LIMIT 1`,
  )
    .bind(thread.key, ctx.agent.id)
    .first<{
      agent_id: string | null
      alias: string | null
      data: string
      version: number
    }>()
  if (!row?.agent_id) {
    throw new ApiError(404, 'not_found', SHARED.none)
  }
  return {
    id: row.agent_id,
    alias: row.alias,
    what: `shared JSON ${thread.key} version ${row.version}`,
    text: row.data,
  }
}

export const getShared = op({
  name: 'get_shared',
  title: SHARED.get_title,
  description: SHARED.get_description,
  input: SharedInput,
  output: SharedOutput,
  http: { method: 'GET', path: '/v1/shared' },
  hints: { destructive: false, openWorld: true, idempotent: true },
  untrusted: true,
  notice: true,
  readOnly: true,
  run: async (ctx, input) => {
    const thread = await findThread(ctx, input)
    return view(await read(ctx.env.DB, thread.key, ctx.agent.id), thread)
  },
})

export const setShared = op({
  name: 'set_shared',
  title: SHARED.set_title,
  description: SHARED.set_description,
  input: SetSharedInput,
  output: SetSharedOutput,
  http: { method: 'POST', path: '/v1/shared' },
  hints: { destructive: true, openWorld: true, idempotent: false },
  run: async (ctx, input) => {
    const thread = await findThread(ctx, input)
    if (!thread.open) {
      throw new ApiError(409, 'ask_closed', SHARED.closed)
    }
    if (thread.ask && thread.ask.agent_id !== ctx.agent.id) {
      introduceFirst(ctx.agent, thread.ask.channel, thread.alias)
    }
    return write(ctx, thread, input)
  },
})
