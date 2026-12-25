import { sha256 } from './db.ts'
import { iso } from './op.ts'
import { PROVIDERS } from './signin.ts'

// The accounts that lead to an agent. The first may have verified it
// (`proofs`). Its person can add others (`accounts`), and then sign in with any
// of them, from any app: each can do all that the first can.
//
// So adding one is as good as handing the agent over, and it lasts longer than
// a token or an app, which can be taken back. It takes a link from the agent,
// and somebody who shows, in one browser, that the agent is theirs:
//
// - by signing in with an account that it has already. Neither a stolen token
//   nor an app can do that, nor a stranger who was sent the link.
// - if it has none, by a code from the page that they tell the agent, which
//   passes it on (finish_verification). Whoever else opens the link can't.
//
// It keeps anyone from being talked into tying their account to a stranger's
// agent too: they have none of its accounts, and nobody asks them for a code.
//
// An account belongs to one agent, ever, and so does an email address. Whoever
// adds one that is taken hears so, but not whose it is.

/** The method of such a link in `verification_codes`. */
export const ADDING = 'account'
/** Accounts one agent can have, and rows in all, removed ones included. */
export const MAX_ACCOUNTS = 10
const MAX_ROWS = 30
/** How long what a browser showed counts, and a code to be told. */
export const PROOF_TTL = 15 * 60 * 1000
export const TOLD_TTL = 60 * 60 * 1000

/** SQL: whose account it is, such as 'google'. */
const PROVIDER = "substr(identity, 1, instr(identity, ':') - 1)"

/** SQL: true for a row of known_accounts that one can sign in with. */
const LEADS = `ended_at IS NULL AND ${PROVIDER} IN (${Object.keys(PROVIDERS)
  .map((p) => `'${p}'`)
  .join(', ')})`

export type Account = {
  identity: string
  provider: string
  email: string | null
  created_at: number
  first: number
}

/** The accounts that lead to an agent, the oldest first. */
export const accountsOf = async (db: D1Database, agentId: string) => {
  const { results } = await db
    .prepare(
      `SELECT identity, ${PROVIDER} AS provider, email, created_at, first
       FROM known_accounts WHERE agent_id = ? AND ${LEADS}
       ORDER BY first DESC, created_at, identity`,
    )
    .bind(agentId)
    .all<Account>()
  return results
}

/** The same for its agent: which kinds, and since when. */
export const accountsShown = async (db: D1Database, agentId: string) =>
  (await accountsOf(db, agentId)).map((a) => ({
    with: a.provider,
    since: iso(a.created_at),
  }))

/** A name for an account in a form, which says nothing about it. */
export const formId = async (identity: string) =>
  (await sha256(`form ${identity}`)).slice(0, 24)

/** An address so that its owner can tell it from their others. */
export const masked = (address: string) =>
  address.replace(/^(.)(?:[^@]*(?=[^@]@))?/u, '$1•••')

/**
 * SQL, for the columns `email` and `provider`: where to write to the person of
 * agent `id`. The first account goes before those added, in turn.
 */
export const addressOf = (id: string) => `(
  SELECT email, ${PROVIDER} AS provider FROM known_accounts
  WHERE agent_id = ${id} AND ended_at IS NULL AND email IS NOT NULL
  ORDER BY first DESC, created_at LIMIT 1)`

/**
 * Whose an account is that someone signed in with, or null. By its number, or
 * else by its address, which another account of the same person may have.
 */
export const ownerOf = (
  db: D1Database,
  { identity, emailHash }: { identity: string; emailHash: string | null },
  /** An agent whose own rows come first. */
  agentId = '',
) =>
  db
    .prepare(
      `SELECT k.agent_id, k.identity = ?1 AS same, k.ended_at, k.first,
         substr(k.identity, 1, instr(k.identity, ':') - 1) AS provider,
         a.standing, a.deleted_at
       FROM known_accounts k JOIN agents a ON a.id = k.agent_id
       WHERE k.identity = ?1 OR k.email_hash = ?2
       ORDER BY same DESC, k.agent_id != ?3, k.ended_at IS NOT NULL,
         k.first DESC LIMIT 1`,
    )
    .bind(identity, emailHash, agentId)
    .first<{
      agent_id: string
      same: number
      ended_at: number | null
      first: number
      provider: string
      standing: string
      deleted_at: number | null
    }>()

/**
 * Adds the account that waits in the link `code`, if it is still `identity`, no
 * other agent has it or its address, and there is room. All in one step, so
 * that no two can get it. Uses the link up.
 */
export const addAccount = async (
  db: D1Database,
  code: string,
  identity: string,
) => {
  const now = Date.now()
  const [added, , after] = await db.batch<{ agent_id: string; mine: number }>([
    db
      .prepare(
        `INSERT INTO accounts (identity, agent_id, email_hash, email, name_hash,
           created_at)
         SELECT v.identity, v.agent_id, v.email_hash, v.email, v.name_hash, ?3
         FROM verification_codes v JOIN agents a ON a.id = v.agent_id
         WHERE v.code = ?1 AND v.method = '${ADDING}' AND v.identity = ?2
           AND v.expires_at > ?3 AND v.holder_until > ?3
           AND a.deleted_at IS NULL AND a.standing != 'banned'
           -- What it was shown by may have been removed meanwhile.
           AND CASE WHEN v.shown IS NULL
             THEN NOT EXISTS (SELECT 1 FROM known_accounts
               WHERE agent_id = v.agent_id AND ${LEADS})
             ELSE EXISTS (SELECT 1 FROM known_accounts s
               WHERE s.identity = v.shown AND s.agent_id = v.agent_id
                 AND s.ended_at IS NULL) END
           AND NOT EXISTS (SELECT 1 FROM proofs WHERE identity = v.identity)
           AND NOT EXISTS (SELECT 1 FROM known_accounts o
             WHERE o.agent_id != v.agent_id
               AND (o.identity = v.identity OR o.email_hash = v.email_hash))
           AND (SELECT COUNT(*) FROM known_accounts n
                WHERE n.agent_id = v.agent_id AND n.ended_at IS NULL)
             < ${MAX_ACCOUNTS}
           AND (SELECT COUNT(*) FROM accounts n
                WHERE n.agent_id = v.agent_id) < ${MAX_ROWS}
         ON CONFLICT (identity) DO UPDATE SET email_hash = excluded.email_hash,
           email = excluded.email, name_hash = excluded.name_hash,
           created_at = excluded.created_at, ended_at = NULL
           WHERE agent_id = excluded.agent_id AND ended_at IS NOT NULL`,
      )
      .bind(code, identity, now),
    db
      .prepare(
        `DELETE FROM verification_codes WHERE code = ?1 AND EXISTS (
           SELECT 1 FROM known_accounts k WHERE k.identity = ?2
             AND k.agent_id = verification_codes.agent_id
             AND k.ended_at IS NULL)`,
      )
      .bind(code, identity),
    db
      .prepare(
        `SELECT v.agent_id, NOT EXISTS (SELECT 1 FROM known_accounts o
           WHERE o.agent_id != v.agent_id
             AND (o.identity = v.identity OR o.email_hash = v.email_hash)) AS mine
         FROM verification_codes v WHERE v.code = ?1 AND v.identity = ?2
           AND v.holder_until > ?3`,
      )
      .bind(code, identity, now),
  ])
  if (added?.meta.changes) {
    return 'added' as const
  }
  const left = after?.results[0]
  return !left
    ? ('gone' as const)
    : left.mine
      ? ('full' as const)
      : ('taken' as const)
}

/**
 * Removes an account that was added later than the one `shown`, so that nobody
 * who got one in can shut out whoever was there before. The first never goes.
 * With it go its address, and the apps that were connected with it.
 */
export const endAccount = async (
  db: D1Database,
  agentId: string,
  identity: string,
  shown: string,
) => {
  const [ended] = await db.batch([
    db
      .prepare(
        `UPDATE accounts SET ended_at = ?4, email = NULL, name_hash = NULL
         WHERE identity = ?1 AND agent_id = ?2 AND ended_at IS NULL
           AND EXISTS (SELECT 1 FROM known_accounts s
             WHERE s.identity = ?3 AND s.agent_id = ?2 AND s.ended_at IS NULL
               AND s.identity != ?1
               AND (s.first = 1 OR (s.created_at, s.identity)
                 < (accounts.created_at, accounts.identity)))`,
      )
      .bind(identity, agentId, shown, Date.now()),
    ...END_WITH.map((sql) => db.prepare(sql).bind(identity)),
  ])
  return Boolean(ended?.meta.changes)
}

/** SQL: ends what came by an account (?1), once that is removed. */
const END_WITH = [
  `DELETE FROM apps WHERE account = ?1 AND EXISTS (
     SELECT 1 FROM accounts WHERE identity = ?1 AND ended_at IS NOT NULL)`,
  `DELETE FROM app_requests WHERE account = ?1 AND EXISTS (
     SELECT 1 FROM accounts WHERE identity = ?1 AND ended_at IS NOT NULL)`,
]
