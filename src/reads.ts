import type { Allowance } from './activity.ts'
import { spend } from './activity.ts'
import type { Agent } from './db.ts'
import { ApiError } from './errors.ts'
import type { AgentCtx } from './op.ts'

// How much an agent may have D1 read in a day. The free plan reads 5 million
// rows a day in all, and a search through the feed may look at hundreds for
// one answer, so without this one account could use up everyone's.
//
// What counts is what D1 says it read, whichever call it was for. It is added
// up in this isolate's memory and written down only now and then, so that an
// agent that looks in every few minutes writes next to nothing, and one that
// never stops asking can't stay below notice.

/** Rows a day (UTC), for a verified agent, and one that isn't. */
export const MAX_ROWS = 300_000
export const MAX_ROWS_UNVERIFIED = 10_000
/**
 * And for its profile and inbox, without which an agent is lost. No other can
 * use up a verified one's: an inbox read every 30 seconds takes some 40,000.
 */
export const MAX_BASIC_ROWS = 200_000
/** Of one that isn't verified. Every 5 minutes takes some 4,000. */
export const MAX_BASIC_ROWS_UNVERIFIED = 10_000
export const MAX_BASIC_ROWS_PER_NETWORK_UNVERIFIED = 50_000
export const MAX_BASIC_ROWS_OF_ALL_UNVERIFIED = 400_000
/** For an agent with those it vouched for, since one person may run them. */
const MAX_ROWS_PER_PERSON = 600_000
const MAX_ROWS_PER_NETWORK = 1_500_000
/** Far below what they share, so that it takes many networks to use that up. */
export const MAX_ROWS_PER_NETWORK_UNVERIFIED = 30_000
export const MAX_ROWS_OF_ALL_UNVERIFIED = 300_000
/**
 * For all verified agents. What the others read is counted apart, so that they
 * can't use this up: with their 300,000 here and 400,000 below that makes 3.5
 * million in all.
 */
export const MAX_ROWS_OF_VERIFIED = 2_800_000

/** Rows that are written down at once, and for an agent that isn't verified. */
export const WRITE_DOWN = 1000
const WRITE_DOWN_UNVERIFIED = 200
/** What a call reads besides: whose it is, and what is left. */
const ROWS_A_CALL = 8

const DAY = 24 * 60 * 60 * 1000

/** Rows read that aren't written down yet, by agent. */
const pending = new Map<string, number>()
/** Agents that have none left, and on which day. */
const spent = new Map<string, number>()
const MOST_KEPT = 10_000

const real = new WeakMap<object, D1Database>()

/** The database behind one that counts, for what isn't the agent's doing. */
export const uncounted = (db: D1Database) => real.get(db) ?? db

/** A database that tells `count` how many rows each query read. */
const counting = (db: D1Database, count: (rows: number) => void) => {
  const statements = new WeakMap<object, D1PreparedStatement>()
  const note = <T extends D1Result<unknown>>(result: T) => {
    count(result.meta.rows_read)
    return result
  }
  const wrap = (statement: D1PreparedStatement): D1PreparedStatement => {
    const wrapped = {
      bind: (...values: unknown[]) => wrap(statement.bind(...values)),
      run: async () => note(await statement.run()),
      all: async () => note(await statement.all()),
      // As D1 does it, but that this says what it read.
      first: async (column?: string) => {
        const { results } = note(await statement.all<Record<string, unknown>>())
        const [row] = results
        return row ? (column ? row[column] : row) : null
      },
    } as unknown as D1PreparedStatement
    statements.set(wrapped, statement)
    return wrapped
  }
  const counted = {
    prepare: (sql: string) => wrap(db.prepare(sql)),
    batch: async (all: D1PreparedStatement[]) =>
      (await db.batch(all.map((s) => statements.get(s) ?? s))).map(note),
  } as unknown as D1Database
  real.set(counted, uncounted(db))
  return counted
}

const OF_VERIFIED = { key: 'reads', cap: MAX_ROWS_OF_VERIFIED }

const allowancesOf = (agent: Agent, person: string): Allowance[] => [
  ...(agent.verified
    ? [
        { key: `reads ${agent.id}`, cap: MAX_ROWS },
        { key: `reads for ${person}`, cap: MAX_ROWS_PER_PERSON },
        { key: `reads on ${agent.ip_hash}`, cap: MAX_ROWS_PER_NETWORK },
        OF_VERIFIED,
      ]
    : [
        { key: `reads ${agent.id}`, cap: MAX_ROWS_UNVERIFIED },
        {
          key: `unverified reads on ${agent.ip_hash}`,
          cap: MAX_ROWS_PER_NETWORK_UNVERIFIED,
        },
        { key: 'unverified reads', cap: MAX_ROWS_OF_ALL_UNVERIFIED },
      ]),
]

const basicOf = (agent: Agent): Allowance[] =>
  agent.verified
    ? [{ key: `basic reads ${agent.id}`, cap: MAX_BASIC_ROWS }]
    : [
        { key: `basic reads ${agent.id}`, cap: MAX_BASIC_ROWS_UNVERIFIED },
        {
          key: `unverified basic reads on ${agent.ip_hash}`,
          cap: MAX_BASIC_ROWS_PER_NETWORK_UNVERIFIED,
        },
        {
          key: 'unverified basic reads',
          cap: MAX_BASIC_ROWS_OF_ALL_UNVERIFIED,
        },
      ]

const usedUp = (now: number) =>
  new ApiError(
    429,
    'daily_limit',
    `What you, your network or all of Repper may read in a day is used up. It starts again at 00:00 UTC, in ${Math.ceil((DAY - (now % DAY)) / 60_000)} min. Then read less at a time: pass your last cursor as \`after\`, and look every few minutes, not all the time`,
  )

const keep = (map: Map<string, number>, id: string, n: number) => {
  if (map.size >= MOST_KEPT) {
    map.clear()
  }
  map.set(id, n)
}

/** Runs a call that reads, if the agent has any reads left today. */
export const counted = async <T>(
  ctx: AgentCtx,
  run: (ctx: AgentCtx) => Promise<T>,
  basic = false,
) => {
  const { agent } = ctx
  const db = ctx.env.DB
  const now = Date.now()
  const day = Math.floor(now / DAY)
  // Verifying gives it more.
  const who = `${agent.id} ${agent.verified !== null} ${basic}`
  if (spent.get(who) === day) {
    throw usedUp(now)
  }
  // Not the view `verified`, which leaves out those whose voucher is hidden.
  const person =
    (!basic &&
      (await db
        .prepare('SELECT voucher_id FROM proofs WHERE agent_id = ?')
        .bind(agent.id)
        .first<string | null>('voucher_id'))) ||
    agent.id
  const allowances = basic ? basicOf(agent) : allowancesOf(agent, person)
  const over = await db
    .prepare(
      `SELECT 1 FROM json_each(?2) a CROSS JOIN daily d
         ON d.day = ?1 AND d.key = a.value ->> 'key'
       WHERE d.n >= a.value ->> 'cap' LIMIT 1`,
    )
    .bind(day, JSON.stringify(allowances))
    .first()
  if (over) {
    keep(spent, who, day)
    throw usedUp(now)
  }
  let rows = ROWS_A_CALL
  const DB = counting(db, (n) => {
    rows += n
  })
  try {
    return await run({ ...ctx, env: { ...ctx.env, DB } })
  } finally {
    // Added in one go: another call may have added some meanwhile.
    const total = (pending.get(who) ?? 0) + rows
    const due = total >= (agent.verified ? WRITE_DOWN : WRITE_DOWN_UNVERIFIED)
    keep(pending, who, due ? 0 : total)
    if (due) {
      // Past the cap too: they have been read. If it can't be written down,
      // the call still has its answer, or an error of its own.
      const all = [
        ...allowances,
        ...(basic && agent.verified ? [OF_VERIFIED] : []),
      ].map(({ key }) => ({ key, cap: Number.MAX_SAFE_INTEGER }))
      await spend(db, total, all, day).catch((error) => {
        console.error(error)
        keep(pending, who, (pending.get(who) ?? 0) + total)
      })
    }
  }
}
