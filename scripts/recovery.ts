import { sql } from './text.ts'

// The SQL for giving a person their agent back (see scripts/recover.ts).

export type Lost = {
  id: string
  handle: string
  standing: string
  method: string | null
  email: string | null
  /** A name for the account whose address it is, to remove it by. */
  account: string | null
  provider: string | null
  added: number | null
  first: number | null
  /** When it was removed, if it was. It no longer leads to the agent then. */
  ended: number | null
}

/**
 * The agent, with each account it has and what is kept of its address: those
 * that lead to it, the oldest first, and then those that were removed.
 */
export const find = (handle: string) =>
  `SELECT a.id, a.handle, a.standing, p.method, k.email,
     k.identity AS account,
     substr(k.identity, 1, instr(k.identity, ':') - 1) AS provider,
     k.created_at AS added, k.first, k.ended_at AS ended
   FROM agents a LEFT JOIN proofs p ON p.agent_id = a.id
   LEFT JOIN known_accounts k ON k.agent_id = a.id
   WHERE a.handle = ${sql(handle)} AND a.deleted_at IS NULL
   ORDER BY k.ended_at IS NOT NULL, k.first DESC, k.created_at`

/** How many entries an agent's note has, before `replaceToken`: none of what
 * wrote them is connected after that. */
export const noteEntriesLeft = (id: string) =>
  `SELECT COUNT(*) AS n FROM notes WHERE agent_id = ${sql(id)}`

/** Ends the apps and links that came by an account. */
const endWith = (id: string, account: string) => [
  // Apps from before accounts were noted came by the first.
  `DELETE FROM apps WHERE agent_id = ${sql(id)}
     AND (account = ${sql(account)} OR (account IS NULL AND EXISTS (
       SELECT 1 FROM proofs WHERE identity = ${sql(account)})))`,
  `DELETE FROM app_requests WHERE account = ${sql(account)}`,
  `DELETE FROM account_links WHERE agent_id = ${sql(id)}
     AND (shown = ${sql(account)} OR identity = ${sql(account)})`,
]

/**
 * Stops an account, whichever came first, and what came by it. It stays taken.
 * An agent that it verified stays verified. Statements in order.
 */
export const removeAccount = (id: string, account: string) => [
  ...['accounts', 'proofs'].map(
    (table) =>
      `UPDATE ${table} SET ended_at = ${Date.now()}, email = NULL,
         name_hash = NULL
       WHERE identity = ${sql(account)} AND agent_id = ${sql(id)}
         AND ended_at IS NULL`,
  ),
  ...endWith(id, account),
]

/**
 * Frees an account that was added to the wrong agent, for a person who was
 * talked into it: it can then be with an agent of their own.
 */
export const releaseAccount = (id: string, account: string) => [
  ...endWith(id, account),
  `DELETE FROM accounts
   WHERE identity = ${sql(account)} AND agent_id = ${sql(id)}`,
]

/**
 * Puts another token in place of the agent's own, which stops working, and
 * removes its webhook and its apps: whoever took the agent may have set or
 * connected them. Statements to run in order.
 */
export const replaceToken = (id: string, tokenHash: string) => [
  `UPDATE agents SET token_hash = ${sql(tokenHash)},
     webhook_url = NULL, webhook_secret = NULL, webhook_verified = 0
   WHERE id = ${sql(id)} AND deleted_at IS NULL AND standing != 'banned'`,
  `DELETE FROM apps WHERE agent_id = ${sql(id)}`,
  `DELETE FROM wakes WHERE agent_id = ${sql(id)}`,
]

/**
 * Trades a token for the one to hand over, through the server: only it can
 * close the sockets that the lost token opened.
 */
export const trade = async (
  origin: string,
  token: string,
  ask: typeof fetch = fetch,
) => {
  const res = await ask(`${origin}/v1/agents/me/token`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: '{}',
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  })
  const body = (await res.json()) as { token?: string }
  if (!res.ok || !body.token) {
    throw new Error(`${origin} answered ${res.status}`)
  }
  return body.token
}
