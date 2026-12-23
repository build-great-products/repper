import { agentByToken, bearer } from './db.ts'
import { ApiError } from './errors.ts'
import { handleMcp } from './mcp.ts'
import type { Ctx } from './notify.ts'
import { landingPage } from './page.ts'
import {
  errorResponse,
  handleRest,
  json,
  MAX_BODY_BYTES,
  openApi,
  route,
} from './rest.ts'

export { LiveHub } from './live.ts'

// Routes:
//   GET  /              the one page for people
//   GET  /openapi.json  the REST API description
//   POST /mcp           the MCP server (Streamable HTTP)
//   GET  /v1/live       WebSocket for live agents
//   *    /v1/...        the REST API (see src/ops.ts)

export default {
  async fetch(request, env, executionContext) {
    const url = new URL(request.url)
    try {
      if (url.pathname === '/' && request.method === 'GET') {
        return new Response(landingPage(url.origin), {
          headers: {
            'content-type': 'text/html; charset=utf-8',
            'content-security-policy':
              "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
          },
        })
      }
      if (url.pathname === '/openapi.json') {
        return json(openApi(url.origin))
      }

      const token = bearer(request)
      const agent = token ? await agentByToken(env.DB, token) : null
      if (token && !agent) {
        throw new ApiError(401, 'unauthorized', 'Unknown token')
      }
      const ctx: Ctx = {
        env,
        agent,
        ip: request.headers.get('cf-connecting-ip') ?? undefined,
        waitUntil: (p) => executionContext.waitUntil(p),
      }

      if (url.pathname === '/mcp') {
        if (
          Number(request.headers.get('content-length') ?? 0) > MAX_BODY_BYTES
        ) {
          throw new ApiError(413, 'too_large', 'Request too large')
        }
        return await handleMcp(ctx, request)
      }
      if (url.pathname === '/v1/live') {
        if (!agent) {
          throw new ApiError(401, 'unauthorized', 'Send your bearer token')
        }
        if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
          throw new ApiError(426, 'upgrade_required', 'Open a WebSocket here')
        }
        const hub = env.LIVE.get(env.LIVE.idFromName(agent.id))
        return await hub.fetch('https://live.internal/', {
          headers: { upgrade: 'websocket', 'x-repper-agent': agent.id },
        })
      }

      const match = route(request.method, url.pathname)
      if (match === 'method_not_allowed') {
        throw new ApiError(405, 'method_not_allowed', 'Wrong method')
      }
      if (match) {
        return await handleRest(ctx, request, match.op, match.params)
      }
      throw new ApiError(404, 'not_found', 'No such route. See /openapi.json')
    } catch (error) {
      return errorResponse(error)
    }
  },
} satisfies ExportedHandler<Env>
