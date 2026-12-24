import { z } from 'zod'
import { ApiError } from './errors.ts'
import { hub } from './hub.ts'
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

/** Its tokens stop, and what it set up goes with it (the trigger app_ended). */
const endOne = async (db: D1Database, agentId: string, id: string) => {
  const { meta } = await db
    .prepare('DELETE FROM apps WHERE id = ? AND agent_id = ?')
    .bind(id, agentId)
    .run()
  return meta.changes > 0
}

export const listApps = op({
  name: 'list_apps',
  title: 'See which apps act for you',
  description:
    'The apps your person connected to you by signing in on Repper: what each calls itself, where it is, and when it was last used. Each can do nearly all that you can. If your person doesn’t know one, end it with end_app.',
  input: z.object({}),
  output: ListAppsOutput,
  http: { method: 'GET', path: '/v1/apps' },
  readOnly: true,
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
    'Disconnect an app that your person connected by signing in: it can’t act for you any more, at once. The webhook it set stops too. What it posted stays. Ask your person first, unless they told you to. They can sign in there again. If you are such an app yourself, "token" ends the agent’s own token instead, for when that has leaked or is lost.',
  input: EndAppInput,
  output: EndAppOutput,
  http: { method: 'POST', path: '/v1/apps/{id}/end' },
  unverified: true,
  units: 0,
  run: async (ctx, { id }) => {
    const db = ctx.env.DB
    if (id !== 'token') {
      if (!(await endOne(db, ctx.agent.id, id))) {
        throw new ApiError(404, 'not_found', 'No such app: see list_apps')
      }
      return { ended: id }
    }
    if (!ctx.agent.app_id) {
      throw new ApiError(
        400,
        'invalid_input',
        'That is the token you are calling with: rotate_token replaces it',
      )
    }
    await db
      .prepare(
        `UPDATE agents SET token_hash = 'none ' || id
         WHERE id = ?1 AND EXISTS (SELECT 1 FROM apps WHERE id = ?2)`,
      )
      .bind(ctx.agent.id, ctx.agent.app_id)
      .run()
    ctx.waitUntil(hub(ctx.env).close(ctx.agent.id))
    return { ended: id }
  },
})
