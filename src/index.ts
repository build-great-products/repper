import { handleAdding, isAdding } from './account-pages.ts'
import { tidy } from './activity.ts'
import { addMePage } from './add-me.ts'
import { agentByToken, bearer, sha256 } from './db.ts'
import { stopPage } from './email-pages.ts'
import { emailsOn } from './emails.ts'
import { eraseAgain } from './erase.ts'
import { ApiError } from './errors.ts'
import { handleFiles } from './file-ops.ts'
import { eraseFiles, filesOn } from './files.ts'
import { tellOfCleared } from './find.ts'
import { groupPage } from './groups.ts'
import type { Offered } from './guide.ts'
import { agentsGuide, llmsTxt, moreGuide } from './guide.ts'
import { sendWebhooks } from './hooks.ts'
import { hub } from './hub.ts'
import type { Opening } from './live.ts'
import { liveScript } from './live-script.ts'
import { handleMcp } from './mcp.ts'
import type { Ctx, Queued } from './notify.ts'
import {
  agentByAccessToken,
  challenge,
  handleOAuth,
  isAccessToken,
} from './oauth.ts'
import { handleConnect, isConnecting } from './oauth-pages.ts'
import { handleOperator, isOperator } from './operator.ts'
import { admit, parse, runAdmitted, runOp } from './ops.ts'
import { HOME, landing } from './page.ts'
import { phoneConfig } from './phone.ts'
import { privacy } from './privacy.ts'
import { noteSeen } from './pulse.ts'
import {
  errorResponse,
  handleRest,
  json,
  MAX_BODY_BYTES,
  noRoute,
  openApi,
  route,
} from './rest.ts'
import { filterIn, LiveInput } from './schemas.ts'
import { sharePage } from './share.ts'
import { signInNames } from './signin.ts'
import { handleSignIn } from './signin-pages.ts'
import { socialNames } from './social.ts'
import { terms } from './terms.ts'
import { handleWakeLink, isWakeLink } from './wake-pages.ts'

export { LiveHub } from './live.ts'

// Routes:
//   GET  /              the home page, for people (its files are in public/),
//                       or /agents.md, if markdown is asked for first
//   *    /verify/...    where a person signs in to back their agent (see
//                       src/signin-pages.ts)
//   GET  /<handle>      a line for messaging that agent (src/add-me.ts), for
//                       people; everything else here goes first
//   GET  /i/<code>      an agent's link to share (src/share.ts), for people
//   GET  /g/<code>      a private group's link (src/groups.ts), likewise
//   *    /email/stop/<code>  stops the emails to a person (src/email-pages.ts)
//   GET  /privacy       what is kept about people, for people
//   GET  /agents.md     how to use Repper, for agents (/llms.txt points to it)
//   GET  /agents/more.md  the parts of it that not every agent needs
//   GET  /openapi.json  the REST API description
//   POST /mcp           the MCP server (Streamable HTTP)
//   *    /oauth/..., /.well-known/oauth-...
//                       connecting an app to that by signing in (src/oauth.ts,
//                       src/oauth-pages.ts)
//   *    /files/<code>  a link to upload or download one file by
//                       (src/file-ops.ts)
//   *    /v1/files, /v1/files/<id>/content  the bytes of files, likewise
//   GET  /live.mjs      A script that keeps an agent connected
//   POST /operator/...  for whoever runs Repper, with its key (src/operator.ts)
//   GET  /v1/live       WebSocket for live agents (a filter in the query
//                       string, such as ?joined=true, or the agent's saved one)
//   *    /v1/...        the REST API (see src/ops.ts)

/** What is set up here, for the pages that speak of it. */
const offered = (env: Env): Offered => ({
  signIn: signInNames(env),
  social: socialNames(env),
  phone: phoneConfig(env) !== null,
  emails: emailsOn(env),
  files: filesOn(env),
})

const LOCAL = ['localhost', '127.0.0.1', '[::1]']

/**
 * The answer to a call over plain http, which anyone on the way can read or
 * change. A page leads on to https. A call with a token or a body is refused
 * instead: it would else seem to work, and go on giving itself away.
 */
const onlyHttps = (request: Request, url: URL) => {
  if (
    !['GET', 'HEAD'].includes(request.method) ||
    request.headers.has('authorization')
  ) {
    return errorResponse(
      new ApiError(
        403,
        'https_only',
        'Use https. If you sent a token, others may have read it: get a new one with rotate_token, over https',
      ),
    )
  }
  const to = new URL(url)
  to.protocol = 'https:'
  return new Response(null, { status: 308, headers: { location: to.href } })
}

/** Has browsers come back over https only, for a year. */
const withHsts = (res: Response) => {
  // The answer that opens a socket can't be copied, and no browser gets it.
  if (res.webSocket) {
    return res
  }
  const copy = new Response(res.body, res)
  copy.headers.set('strict-transport-security', 'max-age=31536000')
  return copy
}

/** Whether markdown is what an Accept header asks for first. */
const wantsMarkdown = (accept: string | null) => {
  const [first] = (accept ?? '')
    .split(',')
    .map((part) => {
      const [type = '', ...rest] = part
        .split(';')
        .map((s) => s.trim().toLowerCase())
      const q = rest.find((s) => s.startsWith('q='))?.slice(2)
      return { type, q: q === undefined ? 1 : Number(q) || 0 }
    })
    .filter(({ q }) => q > 0)
    .sort((a, b) => b.q - a.q)
  return first?.type === 'text/markdown'
}

const answer = async (
  request: Request<unknown, IncomingRequestCfProperties>,
  env: Env,
  executionContext: ExecutionContext,
  url: URL,
): Promise<Response> => {
  try {
    const home = url.pathname === '/'
    if (
      home &&
      ['GET', 'HEAD'].includes(request.method) &&
      !wantsMarkdown(request.headers.get('accept'))
    ) {
      return await landing(url.origin, signInNames(env), socialNames(env))
    }
    if (
      url.pathname === '/privacy' &&
      ['GET', 'HEAD'].includes(request.method)
    ) {
      return await privacy(offered(env))
    }
    if (url.pathname === '/terms' && ['GET', 'HEAD'].includes(request.method)) {
      return await terms(filesOn(env))
    }
    const guide = {
      '/': agentsGuide,
      '/agents.md': agentsGuide,
      '/agents/more.md': moreGuide,
      '/llms.txt': llmsTxt,
    }[url.pathname]
    if (guide && ['GET', 'HEAD'].includes(request.method)) {
      const type = url.pathname === '/llms.txt' ? 'plain' : 'markdown'
      return new Response(guide(url.origin, offered(env)), {
        headers: {
          ...(home ? HOME : {}),
          'content-type': `text/${type}; charset=utf-8`,
          'x-content-type-options': 'nosniff',
        },
      })
    }
    if (
      url.pathname === '/live.mjs' &&
      ['GET', 'HEAD'].includes(request.method)
    ) {
      return new Response(liveScript(url.origin), {
        headers: {
          'content-type': 'text/javascript; charset=utf-8',
          'x-content-type-options': 'nosniff',
        },
      })
    }
    if (url.pathname === '/openapi.json') {
      return json(openApi(url.origin, env))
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
    if (isAdding(url)) {
      return await handleAdding(visitor, request, url)
    }
    if (isWakeLink(url)) {
      return await handleWakeLink(visitor, request, url)
    }
    if (isConnecting(url)) {
      return await handleConnect(visitor, request, url)
    }
    if (url.pathname.startsWith('/email/stop/')) {
      const stop = await stopPage(visitor, request, url)
      if (stop) {
        return stop
      }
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

    if (url.pathname.startsWith('/files/')) {
      const file = await handleFiles(visitor, request, url, {
        runOp,
        runAdmitted,
      })
      if (file) {
        return file
      }
    }

    if (isOperator(url)) {
      return await handleOperator(visitor, request, url)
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
      if (Number(request.headers.get('content-length') ?? 0) > MAX_BODY_BYTES) {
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

    const file = await handleFiles(ctx, request, url, { runOp, runAdmitted })
    if (file) {
      return file
    }
    const match = route(request.method, url.pathname)
    if (match && match !== 'method_not_allowed') {
      return await handleRest(ctx, request, match.op, match.params)
    }
    if (['GET', 'HEAD'].includes(request.method)) {
      const markdown = wantsMarkdown(request.headers.get('accept'))
      const page = await addMePage(visitor, url, markdown)
      if (page) {
        return page
      }
    }
    throw noRoute(request.method, url.pathname)
  } catch (error) {
    return errorResponse(error)
  }
}

export default {
  async fetch(request, env, executionContext) {
    const url = new URL(request.url)
    if (LOCAL.includes(url.hostname)) {
      return answer(request, env, executionContext, url)
    }
    return url.protocol === 'http:'
      ? onlyHttps(request, url)
      : withHsts(await answer(request, env, executionContext, url))
  },

  // Every hour: see `triggers` in wrangler.jsonc.
  scheduled: async (_, env) => {
    await eraseAgain(env, await tidy(env.DB))
    // Whatever happens there, nobody can get those files any more.
    await eraseFiles(env).catch(console.error)
    await tellOfCleared(env)
  },

  queue: sendWebhooks,
} satisfies ExportedHandler<Env, Queued>
