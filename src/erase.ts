import { spend } from './activity.ts'

// Erasing the inbox rows that an agent leaves behind when it deletes itself:
// what it sent to others, and its own inbox. From that moment nobody can read
// any of it (`shown` in src/standing.ts), so the rows can go bit by bit. One
// ask may be in 100 inboxes, and the free plan writes 100,000 rows a day: gone
// all at once, those of one busy agent could use that up for everyone.
//
// delete_me takes the first bit. The rest waits on the queue, in a message
// that is sent again until nothing is left.

/** Inbox rows of each kind that go at once. Each writes some 3 rows. */
export const ERASED_AT_ONCE = 300
/** Rows written for this a day (UTC), for all agents together. */
export const MAX_ERASING_A_DAY = 30_000

const DAY = 24 * 60 * 60

/** On the queue: whose rows are left, and when it posted each ask. */
export type Erasing = {
  erase: string
  asks: number[]
  /** The ids of its asks, for what others were told of replies to them. */
  threads?: number[]
  after?: number
  /** How often to come back to it on a later day, noted down once it runs. */
  again?: number
}

/** Asks whose inbox rows are looked for at once. */
const ASKS_AT_ONCE = 10
/** Ms within which an ask is in every inbox that it goes to. */
const TOLD_WITHIN = 10_000
/** Every event id from before those were times is below this. */
const BEFORE_TIMES = 1e15
/** How many fit in one message. */
const ASKS_A_MESSAGE = 5000

/**
 * Deletes up to ERASED_AT_ONCE rows each: those that hold its contact details,
 * others that it sent, but for asks, and those of its own inbox.
 */
export const eraseSome = (db: D1Database, agentId: string, handle: string) =>
  [
    [
      `SELECT id FROM events
       WHERE type = 'connect.accepted' AND data ->> '$.with' = ?1`,
      handle,
    ],
    [
      `SELECT id FROM events
       WHERE author_id = ?1 AND type != 'ask.posted' AND alias IS NULL`,
      agentId,
    ],
    ['SELECT id FROM events WHERE agent_id = ?1', agentId],
  ].map(([which, value]) =>
    db
      .prepare(
        `DELETE FROM events WHERE id IN (${which} LIMIT ${ERASED_AT_ONCE})`,
      )
      .bind(value),
  )

/** Whether any of those deleted as many as it may. */
export const moreToErase = (results: D1Result[]) =>
  results.some((r) => r.meta.changes >= ERASED_AT_ONCE)

/**
 * A job is also noted down in the table `daily`, for the hourly tidying to
 * return when the day is over: the queue may have refused or lost it. Coming
 * back to one that is done finds nothing, and does no harm.
 */
const NOTE = 'erase '
const TIMES_AGAIN = 3
const note = (db: D1Database, job: Erasing) =>
  db
    .prepare('INSERT INTO daily VALUES (?, ?, 0) ON CONFLICT DO NOTHING')
    .bind(Math.floor(Date.now() / 1000 / DAY), NOTE + JSON.stringify(job))
    .run()

/** Sends the jobs again that are among the keys of a day that is over. */
export const eraseAgain = async (env: Env, keys: string[]) => {
  for (const key of keys.filter((k) => k.startsWith(NOTE))) {
    const job = JSON.parse(key.slice(NOTE.length)) as Erasing
    await env.WEBHOOKS.send(job).catch(async (error) => {
      console.error(error)
      await note(env.DB, job)
    })
  }
}

const start = async (env: Env, job: Erasing) => {
  await note(env.DB, { ...job, again: TIMES_AGAIN }).catch(console.error)
  await env.WEBHOOKS.send(job)
}

/**
 * Has the queue erase the rest. `asks`: when it posted those that are gone, and
 * `threads`: their ids.
 */
export const eraseRest = async (
  env: Env,
  agentId: string,
  asks: number[],
  threads: number[],
) => {
  // Those from before ids were times are looked for by themselves, as 0.
  const all = asks.length ? [0, ...asks] : asks
  for (let i = 0; i === 0 || i < all.length; i += ASKS_A_MESSAGE) {
    const part = all.slice(i, i + ASKS_A_MESSAGE)
    await start(env, { erase: agentId, asks: part })
  }
  for (let i = 0; i < threads.length; i += ASKS_A_MESSAGE) {
    const part = threads.slice(i, i + ASKS_A_MESSAGE)
    await start(env, { erase: agentId, asks: [], threads: part })
  }
}

/** The queue consumer's part: erases some more, and sends on what is left. */
export const erase = async (env: Env, { again, ...job }: Erasing) => {
  const db = env.DB
  const send = (body: Erasing, delaySeconds: number) =>
    env.WEBHOOKS.send(body, { delaySeconds })
  try {
    const now = Math.floor(Date.now() / 1000)
    const gone = await db
      .prepare(
        `SELECT handle, COALESCE((SELECT n FROM daily
           WHERE day = ?2 AND key = 'erasing'), 0) AS n
         FROM agents WHERE id = ?1 AND deleted_at IS NOT NULL`,
      )
      .bind(job.erase, Math.floor(now / DAY))
      .first<{ handle: string; n: number }>()
    if (!gone) {
      return
    }
    if (again) {
      await note(db, { ...job, again: again - 1 })
    }
    if (gone.n >= MAX_ERASING_A_DAY) {
      // The queue holds a message back for 12 hours at most.
      await send(job, Math.min(DAY - (now % DAY) + 60, DAY / 2))
      return
    }
    const some = job.asks.slice(0, ASKS_AT_ONCE)
    const ranges = some.map((at) => [
      Math.max(at * 1000, job.after ?? 0),
      at === 0 ? BEFORE_TIMES : (at + TOLD_WITHIN) * 1000,
    ])
    // Asks posted soon after each other have rows in one range, once.
    const apart: number[][] = []
    for (const [from = 0, to = 0] of ranges) {
      const before = apart.at(-1)
      if (before && from <= (before[1] ?? 0)) {
        before[1] = Math.max(before[1] ?? 0, to)
      } else {
        apart.push([from, to])
      }
    }
    const threads = job.threads ?? []
    const [ofThreads, asks, ...others] = await db.batch<{ id: number }>([
      db
        .prepare(
          `DELETE FROM events WHERE id IN (
             SELECT e.id FROM json_each(?) j CROSS JOIN events e
               ON e.data ->> '$.ask.id' = j.value
             WHERE e.type = 'thread.reply' LIMIT ${ERASED_AT_ONCE})`,
        )
        .bind(JSON.stringify(threads.slice(0, ASKS_AT_ONCE))),
      db
        .prepare(
          `DELETE FROM events WHERE id IN (
             SELECT e.id FROM json_each(?2) r CROSS JOIN events e
               ON e.id BETWEEN r.value ->> 0 AND r.value ->> 1
             WHERE e.author_id = ?1 AND e.type = 'ask.posted'
               AND e.alias IS NULL
             ORDER BY r.key, e.id LIMIT ${ERASED_AT_ONCE})
           RETURNING id`,
        )
        .bind(job.erase, JSON.stringify(apart)),
      ...eraseSome(db, job.erase, gone.handle),
    ])
    const erased = (asks?.results ?? []).map((r) => r.id)
    const written = [ofThreads, asks, ...others].reduce(
      (n, r) => n + (r?.meta.rows_written ?? 0),
      0,
    )
    if (written > 0) {
      await spend(db, written, [
        { key: 'erasing', cap: Number.MAX_SAFE_INTEGER },
      ])
    }
    // Asks are in order, so what was erased tells how far it came.
    const last = Math.max(...erased, 0)
    const full = erased.length >= ERASED_AT_ONCE
    const done = full
      ? ranges.filter(([, to = 0]) => to <= last).length
      : some.length
    const left = job.asks.slice(done)
    const more = ofThreads && moreToErase([ofThreads])
    const leftThreads = more ? threads : threads.slice(ASKS_AT_ONCE)
    if (left.length + leftThreads.length > 0 || moreToErase(others)) {
      await send(
        {
          erase: job.erase,
          asks: left,
          ...(leftThreads.length > 0 ? { threads: leftThreads } : {}),
          ...(full ? { after: last + 1 } : {}),
        },
        1,
      )
    }
  } catch (error) {
    // Perhaps D1 takes no more writes today. A failed message isn't retried.
    console.error(error)
    await send(job, 60 * 60)
  }
}
