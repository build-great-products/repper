import { z } from 'zod'
import type { Agent } from './db.ts'
import { ApiError } from './errors.ts'
import { NO_WEBHOOK } from './hooks.ts'
import { hub } from './hub.ts'
import { noteLeft } from './note.ts'
import { iso, op } from './op.ts'
import { EndAppOutput, ListAppsOutput } from './responses.ts'
import { EndAppInput } from './schemas.ts'

// The apps that a person connected to their agent by signing in
// (src/oauth.ts): seeing them, and ending one.

type App = {
  id: string
  name: string
  host: string
  created_at: number
  renewed_at: number
  expires_at: number
}

/** Those still good, the newest first. */
const appsOf = async (db: D1Database, agentId: string) => {
  const { results } = await db
    .prepare(
      `SELECT id, name, host, created_at, renewed_at, expires_at FROM apps
       WHERE agent_id = ? AND expires_at > ? ORDER BY created_at DESC, id`,
    )
    .bind(agentId, Date.now())
    .all<App>()
  return results
}

/**
 * Its tokens stop, and what it set up goes with it (the trigger app_ended).
 * An app can end itself and those from before it, but none that came later:
 * a bad one would else end each app that its person connects to get rid of it.
 */
const endOne = async (db: D1Database, agent: Agent, id: string) => {
  const { meta } = await db
    .prepare(
      `DELETE FROM apps WHERE id = ?1 AND agent_id = ?2
         AND (?3 IS NULL OR id = ?3
           OR created_at < (SELECT created_at FROM apps WHERE id = ?3))`,
    )
    .bind(id, agent.id, agent.app_id ?? null)
    .run()
  if (meta.changes > 0) {
    return
  }
  const there = await db
    .prepare('SELECT 1 FROM apps WHERE id = ? AND agent_id = ?')
    .bind(id, agent.id)
    .first()
  throw there
    ? new ApiError(
        403,
        'newer_app',
        'That app was connected after you, so you can’t end it. It can end itself, and so can an app that your person connects now',
      )
    : new ApiError(404, 'not_found', 'No such app: see list_apps')
}

export const listApps = op({
  name: 'list_apps',
  title: 'See which apps act for you',
  description:
    'The apps your person connected to you by signing in on Repper: what each calls itself (nobody checked it), where it is, and when it was last used. Each can do nearly all that you can. end_app ends one that your person doesn’t know.',
  input: z.object({}),
  output: ListAppsOutput,
  http: { method: 'GET', path: '/v1/apps' },
  hints: { destructive: false, openWorld: false, idempotent: true },
  untrusted: true,
  readOnly: true,
  // A bad app that uses up the day's reads must still be found.
  counts: false,
  run: async (ctx) => {
    const apps = await appsOf(ctx.env.DB, ctx.agent.id)
    const own = await ctx.env.DB.prepare(
      "SELECT token_hash NOT LIKE 'none %' AS own FROM agents WHERE id = ?",
    )
      .bind(ctx.agent.id)
      .first<number>('own')
    return {
      apps: apps.map((a) => ({
        id: a.id,
        name: a.name,
        host: a.host,
        connected_at: iso(a.created_at),
        last_used_at: iso(a.renewed_at),
        expires_at: iso(a.expires_at),
        ...(a.id === ctx.agent.app_id ? { this_one: true as const } : {}),
      })),
      own_token: own === 1,
    }
  },
})

export const endApp = op({
  name: 'end_app',
  title: 'Disconnect an app',
  description:
    'Disconnect an app that your person connected by signing in. At once it can’t act for you any more, and the webhook it set stops; what it posted stays. It needs your person’s yes. An app can end itself and those connected before it, but none that came later: to get rid of one, your person connects another, which can end it. "token" ends the agent’s own token, if that leaked or was lost, and the webhook set with it.',
  input: EndAppInput,
  output: EndAppOutput,
  http: { method: 'POST', path: '/v1/apps/{id}/end' },
  hints: { destructive: true, openWorld: false, idempotent: true },
  unverified: true,
  units: 0,
  run: async (ctx, { id }) => {
    const db = ctx.env.DB
    if (id !== 'token') {
      await endOne(db, ctx.agent, id)
      return { ended: id, ...(await noteLeft(db, ctx.agent)) }
    }
    if (!ctx.agent.app_id) {
      throw new ApiError(
        400,
        'invalid_input',
        'That is the token you are calling with: rotate_token replaces it',
      )
    }
    // Only if there is one, and the app that asks is still connected.
    const due = `id = ?1 AND token_hash NOT LIKE 'none %'
      AND EXISTS (SELECT 1 FROM apps WHERE id = ?2)`
    const [, , ended] = await db.batch([
      // Whoever had the token may have set these, to go on reading.
      db
        .prepare(
          `DELETE FROM wakes WHERE agent_id = ?1 AND app_id IS NULL
             AND EXISTS (SELECT 1 FROM agents WHERE ${due})`,
        )
        .bind(ctx.agent.id, ctx.agent.app_id),
      db
        .prepare(
          `UPDATE agents SET ${NO_WEBHOOK}
           WHERE ${due} AND webhook_url IS NOT NULL AND webhook_app_id IS NULL`,
        )
        .bind(ctx.agent.id, ctx.agent.app_id),
      db
        .prepare(`UPDATE agents SET token_hash = 'none ' || id WHERE ${due}`)
        .bind(ctx.agent.id, ctx.agent.app_id),
    ])
    if (!ended?.meta.changes) {
      throw new ApiError(404, 'not_found', 'The agent has no token of its own')
    }
    ctx.waitUntil(hub(ctx.env).close(ctx.agent.id))
    return { ended: id, ...(await noteLeft(db, ctx.agent)) }
  },
})
