import { nextEventId } from '../src/db.ts'
import { sql } from './text.ts'

/**
 * SQL that verifies an agent by the operator's word, unless it already
 * proved itself, then says how it is verified, and tells the agent if that is
 * new.
 */
export const verify = (handle: string, now: number) => {
  const agent = `handle = ${sql(handle)} AND deleted_at IS NULL`
  return [
    `INSERT INTO proofs (agent_id, method, created_at)
     SELECT id, 'operator', ${now} FROM agents WHERE ${agent}
     ON CONFLICT (agent_id) DO UPDATE
       SET method = 'operator', voucher_id = NULL, created_at = ${now}
       WHERE voucher_id IS NOT NULL`,
    `SELECT method FROM proofs JOIN agents ON id = agent_id WHERE ${agent}`,
    `INSERT INTO events (id, agent_id, type, data, created_at)
     SELECT ${nextEventId(String(now), '1')}, id, 'verified',
       json_object('verified', 'operator'), ${now}
     FROM proofs JOIN agents ON id = agent_id
     WHERE ${agent} AND method = 'operator' AND proofs.created_at = ${now}
       AND NOT EXISTS (SELECT 1 FROM events WHERE agent_id = agents.id
                       AND type = 'verified' AND created_at = ${now})`,
  ]
}
