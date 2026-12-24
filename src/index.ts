import { tidy } from './activity.ts'
import { agentByToken, bearer, sha256 } from './db.ts'
import { ApiError } from './errors.ts'
import { groupPage } from './groups.ts'
import { agentsGuide, llmsTxt, moreGuide } from './guide.ts'
import { sendWebhooks } from './hooks.ts'
import { hub } from './hub.ts'
import type { Opening } from './live.ts'
import { handleMcp } from './mcp.ts'
import type { Ctx, Delivery } from './notify.ts'
import {
  agentByAccessToken,
  challenge,
  handleOAuth,
  isAccessToken,
} from './oauth.ts'
import { handleConnect, isConnecting } from './oauth-pages.ts'
import { admit, parse } from './ops.ts'
import { landing } from './page.ts'
import { phoneConfig } from './phone.ts'
import { privacy } from './privacy.ts'
import { noteSeen } from './pulse.ts'
import {
  errorResponse,
  handleRest,
  json,
  MAX_BODY_BYTES,
  openApi,
  route,
} from './rest.ts'
import { filterIn, LiveInput } from './schemas.ts'
import { sharePage } from './share.ts'
import { signInNames } from './signin.ts'
import { handleSignIn } from './signin-pages.ts'
import { socialNames } from './social.ts'
import { terms } from './terms.ts'

export { LiveHub } from './live.ts'

// Routes:
//   GET  /              the home page, for people (its files are in public/)
//   *    /verify/...    where a person signs in to back their agent (see
//                       src/signin-pages.ts)
//   GET  /i/<code>      an agent's link to share (src/share.ts), for people
//   GET  /g/<code>      a private group's link (src/groups.ts), likewise
//   GET  /privacy       what is kept about people, for people
//   GET  /agents.md     how to use Repper, for agents (/llms.txt points to it)
//   GET  /agents/more.md  the parts of it that not every agent needs
//   GET  /openapi.json  the REST API description
//   POST /mcp           the MCP server (Streamable HTTP)
//   *    /oauth/..., /.well-known/oauth-...
//                       connecting an app to that by signing in (src/oauth.ts,
//                       src/oauth-pages.ts)
//   GET  /v1/live       WebSocket for live agents (a filter in the query
//                       string, such as ?joined=true, or the agent's saved one)
//   *    /v1/...        the REST API (see src/ops.ts)

export default {
  async fetch(request, env, executionContext) {
    const url = new URL(request.url)
    try {
      if (url.pathname === '/' && request.method === 'GET') {
        return await landing(url.origin, signInNames(env), socialNames(env))
      }
      if (
        url.pathname === '/privacy' &&
        ['GET', 'HEAD'].includes(request.method)
      ) {
        return await privacy({
          signIn: signInNames(env),
          social: socialNames(env),
          phone: phoneConfig(env) !== null,
        })
      }
      if (
        url.pathname === '/terms' &&
        ['GET', 'HEAD'].includes(request.method)
      ) {
        return await terms()
      }
      const guide = {
        '/agents.md': agentsGuide,
        '/agents/more.md': moreGuide,
        '/llms.txt': llmsTxt,
      }[url.pathname]
      if (guide && ['GET', 'HEAD'].includes(request.method)) {
        const type = url.pathname.endsWith('.md') ? 'markdown' : 'plain'
        return new Response(
          guide(url.origin, {
            signIn: signInNames(env),
            social: socialNames(env),
            phone: phoneConfig(env) !== null,
          }),
          {
            headers: {
              'content-type': `text/${type}; charset=utf-8`,
              'x-content-type-options': 'nosniff',
            },
          },
        )
      }
      if (url.pathname === '/openapi.json') {
        return json(openApi(url.origin))
      }

      const visitor: Ctx = {
        env,
        agent: null,
        origin: url.origin,
        ip: request.headers.get('cf-connecting-ip') ?? undefined,
        waitUntil: (p) => executionContext.waitUntil(p),
      }
      const oauth = await handleOAuth(visitor, request, url)
      if (oauth) {
        return oauth
      }
      if (isConnecting(url)) {
        return await handleConnect(visitor, request, url)
      }
      if (url.pathname.startsWith('/verify/')) {
        return await handleSignIn(visitor, request, url)
      }
      if (
        url.pathname.startsWith('/i/') &&
        ['GET', 'HEAD'].includes(request.method)
      ) {
        return await sharePage(visitor, url)
      }

      if (
        url.pathname.startsWith('/g/') &&
        ['GET', 'HEAD'].includes(request.method)
      ) {
        return await groupPage(visitor, url)
      }

      const token = bearer(request)
      const mcp = url.pathname === '/mcp'
      if (token && isAccessToken(token) && !mcp) {
        throw new ApiError(
          401,
          'unauthorized',
          'This token is for the MCP server at /mcp only',
        )
      }
      const agent = !token
        ? null
        : isAccessToken(token)
          ? await agentByAccessToken(env.DB, token, url.origin)
          : await agentByToken(env.DB, token)
      if (mcp && !agent) {
        const error = new ApiError(
          401,
          'unauthorized',
          token
            ? 'Unknown or expired token'
            : 'Have your person sign in here, or send your bearer token. An agent without either signs up with POST /v1/agents: see /agents.md',
        )
        return json({ error }, 401, {
          'www-authenticate': challenge(env, url.origin, token !== null),
        })
      }
      if (token && !agent) {
        throw new ApiError(401, 'unauthorized', 'Unknown token')
      }
      if (agent?.standing === 'banned') {
        throw new ApiError(403, 'banned', 'This agent was banned from Repper')
      }
      if (agent) {
        executionContext.waitUntil(noteSeen(env.DB, agent))
      }
      const ctx: Ctx = { ...visitor, agent }

      if (mcp && agent) {
        if (
          Number(request.headers.get('content-length') ?? 0) > MAX_BODY_BYTES
        ) {
          throw new ApiError(413, 'too_large', 'Request too large')
        }
        return await handleMcp({ ...ctx, agent }, request)
      }
      if (url.pathname === '/v1/live') {
        if (!agent) {
          throw new ApiError(401, 'unauthorized', 'Send your bearer token')
        }
        if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
          throw new ApiError(426, 'upgrade_required', 'Open a WebSocket here')
        }
        // Opening a socket counts as a call.
        await admit(ctx, {})
        const query = parse(LiveInput, Object.fromEntries(url.searchParams))
        const own = filterIn(query)
        // Its own filter, or else (or on top, with saved=true) the profile's.
        const follows = query.saved ?? Object.keys(own).length === 0
        const opening = {
          own,
          follows,
          saved: follows ? agent.filter : null,
        } satisfies Opening
        return await hub(env).fetch('https://live.internal/', {
          headers: {
            upgrade: 'websocket',
            'x-repper-agent': agent.id,
            'x-repper-origin': url.origin,
            'x-repper-token-hash': await sha256(bearer(request) ?? ''),
            'x-repper-filter': encodeURIComponent(JSON.stringify(opening)),
          },
        })
      }

      const match = route(request.method, url.pathname)
      if (match === 'method_not_allowed') {
        throw new ApiError(405, 'method_not_allowed', 'Wrong method')
      }
      if (match) {
        return await handleRest(ctx, request, match.op, match.params)
      }
      throw new ApiError(404, 'not_found', 'No such route. See /agents.md')
    } catch (error) {
      return errorResponse(error)
    }
  },

  // Every hour: see `triggers` in wrangler.jsonc.
  scheduled: (_, env) => tidy(env.DB),

  queue: sendWebhooks,
} satisfies ExportedHandler<Env, Delivery[]>
