// What scripts/feedback.ts asks of the database.

import { FEEDBACK_CHANNEL, TEAM } from '../src/schemas.ts'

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
