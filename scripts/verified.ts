import { sql } from './text.ts'

/**
 * SQL that verifies an agent by the operator's word, unless it already
 * proved itself, then says how it is verified.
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
  ]
}
