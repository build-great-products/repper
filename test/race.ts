import { createExecutionContext, env } from 'cloudflare:test'
import worker from '../src/index.ts'
import type { Agent, Json } from './helpers.ts'

/** Calls the Worker with some of its bindings replaced. */
export const callWith = async (
  bindings: Partial<Env>,
  agent: Agent | null,
  method: string,
  path: string,
  body?: Json,
) => {
  const res = await worker.fetch(
    new Request(`https://repper.test${path}`, {
      method,
      headers: agent ? { authorization: `Bearer ${agent.token}` } : {},
      body: body && JSON.stringify(body),
      redirect: 'manual',
    }) as Request<unknown, IncomingRequestCfProperties>,
    { ...env, ...bindings },
    createExecutionContext(),
  )
  const text = await res.text()
  return {
    status: res.status,
    to: res.headers.get('location'),
    body: text.startsWith('{') ? (JSON.parse(text) as Json) : text,
  }
}

/**
 * Calls the Worker, and has `meanwhile` happen right after the first query
 * that matches `check`: between what a call checks and what it then writes.
 */
export const interrupted = async (
  check: RegExp,
  meanwhile: () => Promise<unknown>,
  ...args: [agent: Agent, method: string, path: string, body?: Json]
) => {
  let due = true
  const real = new WeakMap<object, D1PreparedStatement>()
  const after = async <T>(sql: string, result: Promise<T>) => {
    const value = await result
    if (due && check.test(sql)) {
      due = false
      await meanwhile()
    }
    return value
  }
  const wrap = (sql: string, s: D1PreparedStatement): D1PreparedStatement => {
    const wrapped = {
      bind: (...values: unknown[]) => wrap(sql, s.bind(...values)),
      run: () => after(sql, s.run()),
      all: () => after(sql, s.all()),
      first: (column?: string) =>
        after(sql, column ? s.first(column) : s.first()),
    } as unknown as D1PreparedStatement
    real.set(wrapped, s)
    return wrapped
  }
  const DB = {
    prepare: (sql: string) => wrap(sql, env.DB.prepare(sql)),
    batch: (all: D1PreparedStatement[]) =>
      env.DB.batch(all.map((s) => real.get(s) ?? s)),
  } as unknown as D1Database
  const res = await callWith({ DB }, ...args)
  if (due) {
    throw new Error(`Nothing matched ${check}`)
  }
  return res
}
