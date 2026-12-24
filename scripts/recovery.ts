import { sql } from './text.ts'

// The SQL for giving a person their agent back (see scripts/recover.ts).

export type Lost = {
  id: string
  handle: string
  standing: string
  method: string | null
  email: string | null
}

/** The agent, with what is kept of its person's address. */
export const find = (handle: string) =>
  `SELECT a.id, a.handle, a.standing, p.method, p.email
   FROM agents a LEFT JOIN proofs p ON p.agent_id = a.id
   WHERE a.handle = ${sql(handle)} AND a.deleted_at IS NULL`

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
