import { z } from 'zod'
import { readCapped } from './body.ts'
import { BadClient, registered } from './clients.ts'
import { agentWhere, sha256 } from './db.ts'
import { ApiError } from './errors.ts'
import type { Ctx } from './notify.ts'
import { HOUR } from './op.ts'
import { json } from './rest.ts'
import { base64url, signIns } from './signin.ts'

// Connecting an app by signing in, as the MCP authorization spec has it
// (https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization):
// OAuth 2.1 with PKCE, for the MCP server only.
//
//   GET  /.well-known/oauth-protected-resource[/mcp]
//   GET  /.well-known/oauth-authorization-server
//   POST /oauth/register   for apps without a metadata document
//   GET  /oauth/authorize  the pages for the person (src/oauth-pages.ts)
//   POST /oauth/token      a code, or a refresh token, for new tokens
//   POST /oauth/revoke     ends the connection
//
// A connected app has one row, in `apps`, with the hashes of its two tokens.
// Both begin with the same random part, which leads to the row. A refresh
// token works once. Whoever comes with one that was used before has a copy,
// or lost out to somebody who does, so the connection ends for both.

export const SCOPE = 'agent'
export const ACCESS_TTL = HOUR
/** How long a connection that isn't used lasts. */
export const APP_TTL = 60 * 24 * HOUR
export const CODE_TTL = 60 * 1000
/** Renewals of one connection a day. Each writes a row. */
export const MAX_RENEWALS_PER_DAY = 100
/** Connections of one agent. The one unused for longest makes room. */
export const MAX_APPS = 20

const RESOURCE_PATH = '/.well-known/oauth-protected-resource'
const SERVER_PATH = '/.well-known/oauth-authorization-server'

/** What tokens are good for. */
export const resourceOf = (origin: string) => `${origin}/mcp`

/** Tells an app that calls /mcp without a good token where to get one. */
export const challenge = (env: Env, origin: string, invalid: boolean) =>
  `Bearer ${[
    ...(signIns(env).length
      ? [
          `resource_metadata="${origin}${RESOURCE_PATH}/mcp"`,
          `scope="${SCOPE}"`,
        ]
      : ['realm="Repper"']),
    ...(invalid ? ['error="invalid_token"'] : []),
  ].join(', ')}`

/** How a person connects their assistant, uses it and leaves. */
const FOR_PEOPLE =
  'https://github.com/build-great-products/repper#using-repper-from-your-assistant'

const resourceMetadata = (origin: string) => ({
  resource: resourceOf(origin),
  authorization_servers: [origin],
  scopes_supported: [SCOPE],
  bearer_methods_supported: ['header'],
  resource_name: 'Repper',
  resource_documentation: FOR_PEOPLE,
})

const serverMetadata = (origin: string) => ({
  issuer: origin,
  service_documentation: FOR_PEOPLE,
  authorization_endpoint: `${origin}/oauth/authorize`,
  token_endpoint: `${origin}/oauth/token`,
  registration_endpoint: `${origin}/oauth/register`,
  revocation_endpoint: `${origin}/oauth/revoke`,
  scopes_supported: [SCOPE],
  response_types_supported: ['code'],
  response_modes_supported: ['query'],
  grant_types_supported: ['authorization_code', 'refresh_token'],
  token_endpoint_auth_methods_supported: ['none'],
  revocation_endpoint_auth_methods_supported: ['none'],
  code_challenge_methods_supported: ['S256'],
  client_id_metadata_document_supported: true,
  authorization_response_iss_parameter_supported: true,
})

// Tokens: a prefix, 32 hex digits that lead to the row, and 64 of its own.

const hex = (bytes: number) =>
  [...crypto.getRandomValues(new Uint8Array(bytes))]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')

const ACCESS = 'rpa_'
const REFRESH = 'rpr_'

/** The app that a token leads to, whether or not the token is still good. */
const appIdOf = async (token: string, prefixes: string[]) => {
  const [, prefix = '', family = ''] =
    /^(rp[ar]_)([0-9a-f]{32})[0-9a-f]{64}$/.exec(token) ?? []
  return prefixes.includes(prefix) ? idOf(family) : null
}
const idOf = async (family: string) => (await sha256(family)).slice(0, 32)

const newTokens = async (family: string) => {
  const access = ACCESS + family + hex(32)
  const refresh = REFRESH + family + hex(32)
  return {
    access,
    refresh,
    accessHash: await sha256(access),
    refreshHash: await sha256(refresh),
  }
}

export const isAccessToken = (token: string) => token.startsWith(ACCESS)

/** Whose app calls with this token, if it is good at this server. */
export const agentByAccessToken = async (
  db: D1Database,
  token: string,
  origin: string,
) => {
  const id = await appIdOf(token, [ACCESS])
  const agent =
    id &&
    (await agentWhere(
      db,
      `id = (SELECT agent_id FROM apps WHERE id = ? AND access_hash = ?
             AND access_expires_at > ? AND resource = ?)`,
      id,
      await sha256(token),
      Date.now(),
      resourceOf(origin),
    ))
  return agent ? { ...agent, app_id: id } : null
}

/** A code for the app, and what is kept of it. */
export const newCode = async () => {
  const code = hex(32)
  return { code, hash: await sha256(code) }
}

/** An answer as OAuth has it, for a program. */
const answer = (body: object, status = 200) =>
  json(body, status, { 'cache-control': 'no-store', pragma: 'no-cache' })

class OAuthError extends Error {
  readonly code: string
  readonly status: number
  constructor(code: string, message: string, status = 400) {
    super(message)
    this.code = code
    this.status = status
  }
}

const invalidGrant = () =>
  new OAuthError(
    'invalid_grant',
    'It is unknown, used, expired or not for this client. Have the person connect again',
  )

const MAX_FORM_BYTES = 16 * 1024
const tooLarge = () => new OAuthError('invalid_request', 'Too large', 413)

/** The fields of a form. Each may be there once (OAuth 2.1, 3.2). */
const readForm = async (request: Request) => {
  const type = request.headers.get('content-type') ?? ''
  if (!/^application\/x-www-form-urlencoded\b/i.test(type)) {
    throw new OAuthError(
      'invalid_request',
      'Send application/x-www-form-urlencoded',
    )
  }
  const form = new URLSearchParams(
    await readCapped(request, MAX_FORM_BYTES, tooLarge),
  )
  if (new Set(form.keys()).size !== [...form.keys()].length) {
    throw new OAuthError('invalid_request', 'A parameter is there twice')
  }
  return form
}

/** Whether `asked` is the MCP server here, however its host is written. */
export const isResource = (asked: string, origin: string) =>
  URL.canParse(asked) && new URL(asked).href === resourceOf(origin)

const checkResource = (form: URLSearchParams, origin: string) => {
  const asked = form.get('resource')
  if (asked !== null && !isResource(asked, origin)) {
    throw new OAuthError(
      'invalid_target',
      `The resource here is ${resourceOf(origin)}`,
    )
  }
}

const given = ({ access, refresh }: { access: string; refresh: string }) =>
  answer({
    access_token: access,
    token_type: 'Bearer',
    expires_in: ACCESS_TTL / 1000,
    refresh_token: refresh,
    scope: SCOPE,
  })

const s256 = async (verifier: string) =>
  base64url(
    new Uint8Array(
      await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)),
    ),
  )

/**
 * SQL: true while the agent of a row of `apps` may be acted for. A trigger
 * deletes the row with it too; this doesn't lean on that.
 */
const AGENT_HERE = `EXISTS (SELECT 1 FROM agents a WHERE a.id = apps.agent_id
  AND a.deleted_at IS NULL AND a.standing != 'banned')`

const endApp = (db: D1Database, id: string) =>
  db.prepare('DELETE FROM apps WHERE id = ?').bind(id).run()

type Traded = {
  client_id: string
  redirect_uri: string
  challenge: string
  resource: string
  app_id: string | null
  expires_at: number
}

const tradeCode = async (
  db: D1Database,
  form: URLSearchParams,
  origin: string,
) => {
  const code = await sha256(form.get('code') ?? '')
  const row = await db
    .prepare(
      `SELECT client_id, redirect_uri, challenge, resource, app_id, expires_at
       FROM app_requests WHERE code_hash = ?`,
    )
    .bind(code)
    .first<Traded>()
  if (row?.app_id) {
    // Two came with one code, and nobody can say which was the right one.
    await endApp(db, row.app_id)
    throw invalidGrant()
  }
  const verifier = form.get('code_verifier') ?? ''
  const now = Date.now()
  const redirect = form.get('redirect_uri')
  if (
    !row ||
    row.expires_at <= now ||
    row.client_id !== form.get('client_id') ||
    // OAuth 2.1 no longer has it here, but clients send it.
    (redirect !== null && redirect !== row.redirect_uri) ||
    row.resource !== resourceOf(origin) ||
    !/^[\w.~-]{43,128}$/.test(verifier) ||
    (await s256(verifier)) !== row.challenge
  ) {
    throw invalidGrant()
  }
  const family = hex(16)
  const id = await idOf(family)
  const tokens = await newTokens(family)
  const [, inserted] = await db.batch([
    // Kept a while longer, to notice whoever comes with the code again.
    db
      .prepare(
        `UPDATE app_requests SET app_id = ?2, expires_at = ?3
         WHERE code_hash = ?1 AND app_id IS NULL`,
      )
      .bind(code, id, now + HOUR),
    db
      .prepare(
        `INSERT INTO apps (id, agent_id, client_id, name, host, resource,
           access_hash, access_expires_at, refresh_hash, created_at,
           renewed_at, expires_at, account)
         SELECT ?2, a.id, r.client_id, r.name, r.host, r.resource,
           ?3, ?4, ?5, ?6, ?6, ?7, r.account
         FROM app_requests r JOIN agents a ON a.id = r.agent_id
         WHERE r.code_hash = ?1 AND r.app_id = ?2
           -- It may have been removed since the person agreed.
           AND (r.account IS NULL OR EXISTS (SELECT 1 FROM known_accounts k
             WHERE k.identity = r.account AND k.agent_id = a.id
               AND k.ended_at IS NULL))
           AND a.deleted_at IS NULL AND a.standing != 'banned'`,
      )
      .bind(
        code,
        id,
        tokens.accessHash,
        now + ACCESS_TTL,
        tokens.refreshHash,
        now,
        now + APP_TTL,
      ),
    db
      .prepare(
        `DELETE FROM apps WHERE id IN (
           SELECT id FROM apps
           WHERE agent_id = (SELECT agent_id FROM apps WHERE id = ?1)
             AND id != ?1
           ORDER BY renewed_at DESC LIMIT -1 OFFSET ${MAX_APPS - 1})`,
      )
      .bind(id),
  ])
  if (!inserted?.meta.changes) {
    // Lost to a call that came at the same moment with the same code.
    const other = await db
      .prepare('SELECT app_id FROM app_requests WHERE code_hash = ?')
      .bind(code)
      .first<string>('app_id')
    if (other) {
      await endApp(db, other)
    }
    throw invalidGrant()
  }
  return given(tokens)
}

const renew = async (db: D1Database, form: URLSearchParams, origin: string) => {
  const token = form.get('refresh_token') ?? ''
  const id = await appIdOf(token, [REFRESH])
  const now = Date.now()
  const row =
    id &&
    (await db
      .prepare(
        `SELECT client_id, resource, refresh_hash, expires_at, renewals,
           renewals_day FROM apps WHERE id = ? AND ${AGENT_HERE}`,
      )
      .bind(id)
      .first<{
        client_id: string
        resource: string
        refresh_hash: string
        expires_at: number
        renewals: number
        renewals_day: number
      }>())
  if (!id || !row) {
    throw invalidGrant()
  }
  const hash = await sha256(token)
  if (row.refresh_hash !== hash) {
    await endApp(db, id)
    throw invalidGrant()
  }
  if (
    row.client_id !== form.get('client_id') ||
    row.resource !== resourceOf(origin) ||
    row.expires_at <= now
  ) {
    throw invalidGrant()
  }
  const today = Math.floor(now / (24 * HOUR))
  if (row.renewals_day === today && row.renewals >= MAX_RENEWALS_PER_DAY) {
    throw new OAuthError(
      'temporarily_unavailable',
      `At most ${MAX_RENEWALS_PER_DAY} renewals a day. Use a token until it expires`,
      429,
    )
  }
  const family = token.slice(REFRESH.length, REFRESH.length + 32)
  const tokens = await newTokens(family)
  const { meta } = await db
    .prepare(
      `UPDATE apps SET access_hash = ?3, access_expires_at = ?4,
         refresh_hash = ?5, renewed_at = ?6, expires_at = ?7,
         renewals = CASE renewals_day WHEN ?8 THEN renewals + 1 ELSE 1 END,
         renewals_day = ?8
       WHERE id = ?1 AND refresh_hash = ?2 AND ${AGENT_HERE}`,
    )
    .bind(
      id,
      hash,
      tokens.accessHash,
      now + ACCESS_TTL,
      tokens.refreshHash,
      now,
      now + APP_TTL,
      today,
    )
    .run()
  if (!meta.changes) {
    // Used by another call in the meantime.
    await endApp(db, id)
    throw invalidGrant()
  }
  return given(tokens)
}

const trade = async (ctx: Ctx, request: Request) => {
  const form = await readForm(request)
  if (!form.get('client_id')) {
    throw new OAuthError('invalid_request', 'Send the client_id')
  }
  checkResource(form, ctx.origin)
  switch (form.get('grant_type')) {
    case 'authorization_code':
      return tradeCode(ctx.env.DB, form, ctx.origin)
    case 'refresh_token':
      return renew(ctx.env.DB, form, ctx.origin)
    default:
      throw new OAuthError(
        'unsupported_grant_type',
        'Use authorization_code or refresh_token',
      )
  }
}

/** RFC 7009. Either token ends all of it, and so does a former one. */
const revoke = async (ctx: Ctx, request: Request) => {
  const form = await readForm(request)
  const id = await appIdOf(form.get('token') ?? '', [ACCESS, REFRESH])
  if (id) {
    await ctx.env.DB.prepare(
      'DELETE FROM apps WHERE id = ? AND client_id = COALESCE(?, client_id)',
    )
      .bind(id, form.get('client_id'))
      .run()
  }
  // The same whatever it was, as the RFC says.
  return answer({})
}

const Registration = z.object({
  client_name: z.string().optional(),
  redirect_uris: z.array(z.string()),
})

/** RFC 7591. Writes nothing: see src/clients.ts. */
const registerClient = async (request: Request) => {
  let said: unknown
  try {
    said = JSON.parse(await readCapped(request, MAX_FORM_BYTES, tooLarge))
  } catch (error) {
    if (error instanceof OAuthError) {
      throw error
    }
    throw new OAuthError('invalid_client_metadata', 'Send JSON')
  }
  const parsed = Registration.safeParse(said)
  if (!parsed.success) {
    throw new OAuthError('invalid_client_metadata', 'Send redirect_uris')
  }
  const client = registered(parsed.data.client_name, parsed.data.redirect_uris)
  return answer(
    {
      client_id: client.id,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      client_name: client.name,
      redirect_uris: client.redirects,
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      scope: SCOPE,
    },
    201,
  )
}

const POSTS: Record<string, (ctx: Ctx, request: Request) => Promise<Response>> =
  {
    '/oauth/token': trade,
    '/oauth/revoke': revoke,
    '/oauth/register': (_, request) => registerClient(request),
  }

/** Answers what programs ask of the above; null if it is none of that. */
export const handleOAuth = async (ctx: Ctx, request: Request, url: URL) => {
  const { pathname } = url
  const documents: Record<string, (origin: string) => object> = {
    [RESOURCE_PATH]: resourceMetadata,
    [`${RESOURCE_PATH}/mcp`]: resourceMetadata,
    [SERVER_PATH]: serverMetadata,
  }
  const document = documents[pathname]
  const post = POSTS[pathname]
  // Without anyone to sign in with there is nothing to offer.
  if ((!document && !post) || !signIns(ctx.env).length) {
    return null
  }
  const allowed = document ? ['GET', 'HEAD'] : ['POST']
  if (!allowed.includes(request.method)) {
    throw new ApiError(405, 'method_not_allowed', 'Wrong method')
  }
  if (document) {
    return json(document(url.origin), 200, {
      'cache-control': 'public, max-age=300',
    })
  }
  try {
    return post ? await post(ctx, request) : null
  } catch (error) {
    if (error instanceof OAuthError) {
      return answer(
        { error: error.code, error_description: error.message },
        error.status,
      )
    }
    if (error instanceof BadClient) {
      return answer(
        {
          error: error.message.startsWith('redirect_uris')
            ? 'invalid_redirect_uri'
            : 'invalid_client_metadata',
          error_description: error.message,
        },
        400,
      )
    }
    throw error
  }
}
