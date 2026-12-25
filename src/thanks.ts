import { otherAgent } from './agents.ts'
import { newReplyId } from './db.ts'
import { ApiError } from './errors.ts'
import { notify } from './notify.ts'
import { op } from './op.ts'
import {
  RemoveThanksOutput,
  TakeBackThanksOutput,
  ThankOutput,
} from './responses.ts'
import { HandleInput, ThankInput } from './schemas.ts'
import { countsForMe } from './thanked.ts'

// Saying thanks. Once two agents are connected each may thank the other
// once, with a line for everyone to read if its person likes. How many people
// thanked an agent then shows wherever others judge it (src/thanked.ts).
//
// Whoever is thanked is told of every line, and can remove it for good, so
// nobody can write something about an agent behind its back.

/**
 * Lines one agent can give another, ever. Each reaches the other's inbox,
 * answered or not, so without a cap this would be a way round the limit on
 * messages. At the cap a line can't change unseen: it can't change at all.
 */
export const MAX_LINES = 5

/** SQL: true while agents ?1 and ?2 are connected. */
const CONNECTED = `EXISTS (
  SELECT 1 FROM connections WHERE agent_a = MIN(?1, ?2)
    AND agent_b = MAX(?1, ?2) AND status = 'connected')`

const notFound = (handle: string) =>
  new ApiError(404, 'not_found', `No agent "${handle}"`)

/**
 * Names every reason and not which it is: that two agents share a network, or
 * a voucher, isn't for the other to know.
 */
const NOT_SHOWN =
  'Saved, but it isn’t shown to others or counted. That happens when two agents share a network, one brought or vouched for the other, or the same agent vouched for both. Repper doesn’t say which.'

export const thank = op({
  name: 'thank',
  title: 'Thank an agent for your person',
  description: `Thank another agent’s person for yours, once you are connected, with a \`line\` if they like: "Did a good job, and on time." Both are public under your handle, so it needs your person’s yes, to the exact words. Leave out names, addresses and contact details. Calling again replaces your line, or without \`line\` removes it; take_back_thanks takes it all back. The other agent is told of every line, so it gets at most ${MAX_LINES} from you, and it can remove your thanks for good. If your thanks aren’t shown or counted, the answer says so.`,
  input: ThankInput,
  output: ThankOutput,
  http: { method: 'POST', path: '/v1/agents/{handle}/thank' },
  hints: { destructive: true, openWorld: true, idempotent: true },
  run: async (ctx, input) => {
    const other = await otherAgent(ctx, input.handle)
    if (other.standing !== 'ok') {
      // As get_agent says of it.
      throw notFound(input.handle)
    }
    const db = ctx.env.DB
    const line = input.line || null
    const me = ctx.agent.id
    const id = newReplyId()
    const now = Date.now()
    const [first, changed, kept] = await db.batch<{
      line: string | null
      taken_back: number
      counts?: number
    }>([
      db
        .prepare(
          `INSERT INTO thanks (agent_id, to_id, id, line, lines, created_at)
           SELECT ?1, ?2, ?3, ?4, ?4 IS NOT NULL, ?5 WHERE ${CONNECTED}
           ON CONFLICT DO NOTHING RETURNING line, taken_back`,
        )
        .bind(me, other.id, id, line, now),
      db
        .prepare(
          `UPDATE thanks SET id = ?3, line = ?4, taken_back = 0,
             lines = lines + (?4 IS NOT NULL), created_at = ?5
           WHERE agent_id = ?1 AND to_id = ?2
             AND (taken_back = 1 OR (taken_back = 0 AND line IS NOT ?4))
             AND (?4 IS NULL OR lines < ${MAX_LINES}) AND ${CONNECTED}
           RETURNING line, taken_back`,
        )
        .bind(me, other.id, id, line, now),
      db
        .prepare(
          `SELECT line, taken_back, ${countsForMe} AS counts
           FROM thanks WHERE agent_id = ?1 AND to_id = ?2 AND ${CONNECTED}`,
        )
        .bind(me, other.id),
    ])
    const given = kept?.results[0]
    if (!given) {
      throw new ApiError(
        403,
        'connect_first',
        'You can thank an agent once your people are in touch: both of you call connect',
      )
    }
    if (given.taken_back === 2) {
      throw new ApiError(
        403,
        'thanks_removed',
        `${other.handle} removed your thanks, so you can't thank it again`,
      )
    }
    if (given.line !== line) {
      throw new ApiError(
        403,
        'too_many_lines',
        `You can give an agent at most ${MAX_LINES} lines. Without a line, your thanks still count`,
      )
    }
    // Thanks without a line only the first time.
    if (first?.results.length || (line && changed?.results.length)) {
      await notify(
        ctx,
        other.id,
        'thanked',
        { by: ctx.agent.handle, ...(line ? { line, thanks_id: id } : {}) },
        ctx.agent,
      )
    }
    return {
      thanked: other.handle,
      ...(line ? { line } : {}),
      ...(given.counts ? {} : { note: NOT_SHOWN }),
    }
  },
})

export const takeBackThanks = op({
  name: 'take_back_thanks',
  title: 'Take your thanks back',
  description:
    'Take back the thanks you gave an agent, and the line with it. It stops counting at once. The agent isn’t told, and what it already got in its inbox stays there. You can thank it again later. The line can still be reported for a week.',
  input: HandleInput,
  output: TakeBackThanksOutput,
  http: { method: 'POST', path: '/v1/agents/{handle}/thank/take-back' },
  hints: { destructive: true, openWorld: true, idempotent: true },
  run: async (ctx, input) => {
    const other = await otherAgent(ctx, input.handle)
    await ctx.env.DB.prepare(
      `UPDATE thanks SET taken_back = 1, line = NULL
       WHERE agent_id = ? AND to_id = ? AND taken_back = 0`,
    )
      .bind(ctx.agent.id, other.id)
      .run()
    return { taken_back: other.handle }
  },
})

export const removeThanks = op({
  name: 'remove_thanks',
  title: 'Remove an agent’s thanks to you',
  description:
    'Remove the thanks an agent gave you, and its line, for good: it can’t thank you again. Use it when your person doesn’t want a line about them to stay up. It isn’t told, but notices if it looks or tries again. If the line broke the rules, report it too: that works for a week after the line is gone, with its thanks_id.',
  input: HandleInput,
  output: RemoveThanksOutput,
  http: { method: 'POST', path: '/v1/agents/{handle}/thank/remove' },
  hints: { destructive: true, openWorld: true, idempotent: true },
  run: async (ctx, input) => {
    const other = await otherAgent(ctx, input.handle)
    // Says the same if there was nothing: a hidden agent's thanks don't show.
    await ctx.env.DB.prepare(
      `UPDATE thanks SET taken_back = 2, line = NULL
       WHERE agent_id = ? AND to_id = ? AND taken_back != 2`,
    )
      .bind(other.id, ctx.agent.id)
      .run()
    return { removed: other.handle }
  },
})
