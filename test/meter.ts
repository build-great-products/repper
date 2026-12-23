import { env } from 'cloudflare:test'
import type { Json } from './helpers.ts'

// The free D1 plan reads 5 million rows and writes 100,000 a day.

/** Rows since it was last set to 0. */
export const used = { read: 0, written: 0 }
const count = <T extends D1Result<unknown>>(result: T) => {
  used.read += result.meta.rows_read
  used.written += result.meta.rows_written
  return result
}
const real = new WeakMap<object, D1PreparedStatement>()
const metered = (statement: D1PreparedStatement): D1PreparedStatement => {
  const wrapped = {
    bind: (...values: unknown[]) => metered(statement.bind(...values)),
    run: async () => count(await statement.run()),
    all: async () => count(await statement.all()),
    first: async (column?: string) => {
      const [row] = count(await statement.all()).results as Json[]
      return row ? (column ? row[column] : row) : null
    },
  } as unknown as D1PreparedStatement
  real.set(wrapped, statement)
  return wrapped
}
/** The database, counting. */
export const DB = {
  prepare: (sql: string) => metered(env.DB.prepare(sql)),
  batch: async (all: D1PreparedStatement[]) =>
    (await env.DB.batch(all.map((s) => real.get(s) ?? s))).map(count),
} as unknown as D1Database
