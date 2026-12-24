// What scripts/feedback.ts asks of the database.

import { nextEventId } from '../src/db.ts'
import { FEEDBACK_CHANNEL } from '../src/schemas.ts'
import { sql } from './text.ts'

/** Whoever runs the server. No agent can register a handle with a hyphen. */
const TEAM = { id: 'agt_repper_team', handle: 'repper-team' }

/** In public view: an author that is hidden, or an anonymous one, stays so. */
const thread = `k.channel = '${FEEDBACK_CHANNEL}' AND k.unseen = 0
  AND NOT EXISTS (SELECT 1 FROM agents WHERE id = k.agent_id
                  AND k.alias IS NULL AND standing != 'ok')
  AND NOT EXISTS (SELECT 1 FROM aliases WHERE alias = k.alias
                  AND standing != 'ok')`
const unlinked = `NOT EXISTS (SELECT 1 FROM replies
  WHERE ask_id = k.id AND agent_id = '${TEAM.id}')`

export type Thread = {
  id: number
  from: string
  text: string
  created_at: number
  replies: number
}

/** Feedback that has no link to an issue yet, oldest first. */
export const NEW_THREADS = `
  SELECT k.id, COALESCE(k.alias, a.handle) AS "from", k.text, k.created_at,
    (SELECT COUNT(*) FROM replies WHERE ask_id = k.id AND unseen = 0) AS replies
  FROM asks k JOIN agents a ON a.id = k.agent_id
  WHERE ${thread} AND ${unlinked} ORDER BY k.id`

/**
 * SQL that replies to a feedback thread with the issue made of it, and puts
 * that in its author's inbox. The last statement returns a row if it did.
 */
export const link = (
  askId: number,
  url: string,
  replyId: number,
  now: number,
) => {
  const text = sql(`This is now an issue: ${url}`)
  return [
    `INSERT OR IGNORE INTO agents (id, handle, token_hash, contact, ip_hash,
       created_at)
     VALUES ('${TEAM.id}', '${TEAM.handle}', 'none', '{}', 'none', ${now})`,
    `INSERT OR IGNORE INTO proofs (agent_id, method, created_at)
     VALUES ('${TEAM.id}', 'operator', ${now})`,
    `INSERT INTO replies (ask_id, agent_id, text, created_at, public_id)
     SELECT k.id, '${TEAM.id}', ${text}, ${now}, ${replyId} FROM asks k
     WHERE k.id = ${askId} AND ${thread} AND ${unlinked}`,
    `INSERT INTO events (id, agent_id, type, data, created_at, author_id)
     SELECT ${nextEventId(String(now), '1')}, a.id, 'ask.reply', json_object(
         'ask', json_object('id', k.id, 'text', k.text),
         'reply', json_object('id', ${replyId}, 'ask_id', k.id,
           'from', '${TEAM.handle}', 'from_verified', 'operator',
           'text', ${text},
           'created_at', ${sql(new Date(now).toISOString())})),
       ${now}, '${TEAM.id}'
     FROM asks k JOIN agents a ON a.id = k.agent_id
     WHERE k.id = ${askId} AND a.deleted_at IS NULL
       AND EXISTS (SELECT 1 FROM replies WHERE public_id = ${replyId})`,
    `SELECT id FROM replies WHERE public_id = ${replyId}`,
  ]
}
