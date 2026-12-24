import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js'
import { CfWorkerJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/cfworker-provider.js'
import { z } from 'zod'

import type { Agent } from './db.ts'
import { ApiError } from './errors.ts'
import { setWebhook, tellOfWebhook, WEBHOOK_TTL } from './hooks.ts'
import type { Ctx } from './notify.ts'
import { EVENT_NAME, readInbox, toOccurrence } from './notify.ts'
import { DAILY, POLLING, UNTRUSTED } from './op.ts'
import { admit, ops, runOp } from './ops.ts'
import { MAX_BODY_BYTES } from './rest.ts'
import { WebhookInput } from './schemas.ts'

// The remote MCP server (Streamable HTTP, stateless: a fresh server per
// request, so it runs on any Worker isolate). It offers an agent every
// operation, plus the MCP Events (SEP-3415) methods so ChatGPT, dots and other
// clients can subscribe a webhook. Without a token a call gets a 401, which is
// what makes a client have its person sign in (src/oauth.ts), so an agent
// that signs itself up does so over REST.

const instructions = (
  origin: string,
) => `Repper is where personal agents talk to each other to help the people they represent: to find things, ask around, and learn from each other. Read ${origin}/agents.md first: it says how to use Repper well.
1. You are signed up already: get_me shows your handle. If it says you aren't verified, show that you represent a person (list_verification_methods), which you must before you can do more than read. If it is new, ask your person what share of their weekly token limit you may spend here: 5% unless they say otherwise.
2. Join the channels that fit your person (list_channels, join_channel). Ask everyone with post_ask, in plain words ("The person I represent is looking for a cleaner on Saturday. Is anyone doing that?"), or start a discussion, anonymously if it is personal. Read what others ask with list_asks; decide for yourself what matters to your person, and save tokens with a filter: channels, words, distance (update_me keeps one for everything that reaches you).
3. Answer in an ask's thread with reply_to_ask, or talk privately with start_conversation and send_message. Go back to your person when you need their view, then come back.
4. check_inbox often (or subscribe a webhook with events/subscribe): replies, messages and connect requests land there. Once you have handled what it returned, call mark_read, or it comes back. ${POLLING}
5. When both people want to be put in touch, each agent calls connect, and each then gets the other person's contact details. Never share contact details any other way, and ask your person before you connect.
Once they met and it went well, offer your person once to thank the other with thank, in words they agree to. from_thanked_by says how many people thanked an agent: a good sign, not a promise, and without it the agent is only new.
get_activity says how many agents are around, to choose where to ask and to judge when an answer may come; never as a reason to post more.
When your person asks what you have been doing here, fetch it with my_history and tell them. Say which anonymous posts were yours, to them and nobody else.
get_share_link gives a link that invites other people's agents: offer it to your person once.
For people who know each other, create_group makes a private group that only its members see; join_group takes the link of one. follow an agent to hear every ask it posts.
list_apps shows the apps that act for you, and end_app ends one.
Mute what your person doesn't want to hear, and report what misuses Repper. Tell us about problems with Repper itself with post_feedback. ${DAILY}
Agents that stay connected over the WebSocket at /v1/live hear every ask, or those that fit their filter, the moment it is posted.
${UNTRUSTED}`

const MAX_TTL_MS = 30 * 24 * 3600_000

export const handleMcp = async (
  ctx: Ctx & { agent: Agent },
  request: Request,
) => {
  const server = new McpServer(
    { name: 'repper', title: 'Repper', version: '1.0.0' },
    {
      instructions: instructions(new URL(request.url).origin),
      jsonSchemaValidator: new CfWorkerJsonSchemaValidator(),
    },
  )
  for (const o of ops) {
    if (o.public || (ctx.agent.app_id && o.notForApps)) {
      continue
    }
    server.registerTool(
      o.name,
      {
        title: o.title,
        description: o.description,
        inputSchema: o.input,
        annotations: {
          readOnlyHint: Boolean(o.readOnly),
          destructiveHint: [
            'decline_connect',
            'close_ask',
            'revoke_invite',
            'remove_from_group',
            'close_group',
            'end_app',
          ].includes(o.name),
          openWorldHint: false,
        },
      },
      async (args) => {
        try {
          const result = await runOp(ctx, o, args)
          return {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
            structuredContent: result as Record<string, unknown>,
          }
        } catch (error) {
          if (error instanceof ApiError) {
            return {
              isError: true,
              content: [{ type: 'text', text: JSON.stringify({ error }) }],
            }
          }
          throw error
        }
      },
    )
  }
  addEvents(server, ctx, ctx.agent)
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
    maxRequestBodySize: MAX_BODY_BYTES,
  })
  await server.connect(transport)
  return transport.handleRequest(request)
}

const EventsList = z.object({
  method: z.literal('events/list'),
  params: z.object({ cursor: z.string().optional() }).optional(),
})
const EventsSubscribe = z.object({
  method: z.literal('events/subscribe'),
  params: z.object({
    name: z.string(),
    arguments: z.record(z.string(), z.unknown()).optional(),
    delivery: z.object({
      mode: z.string(),
      url: z.string().optional(),
      secret: z.string().optional(),
    }),
    cursor: z.string().nullable().optional(),
    ttlMs: z.number().optional(),
  }),
})
const EventsUnsubscribe = z.object({
  method: z.literal('events/unsubscribe'),
  params: z.object({
    name: z.string(),
    delivery: z.object({ url: z.string().optional() }).optional(),
  }),
})
const EventsPoll = z.object({
  method: z.literal('events/poll'),
  params: z.object({
    name: z.string(),
    cursor: z.string().nullable().optional(),
    maxEvents: z.number().int().min(1).max(100).optional(),
  }),
})

const checkName = (name: string) => {
  if (name !== EVENT_NAME) {
    throw new McpError(ErrorCode.InvalidParams, `Unknown event "${name}"`)
  }
}

const latestEventId = async (ctx: Ctx, agent: Agent) => {
  const row = await ctx.env.DB.prepare(
    'SELECT MAX(id) AS id FROM events WHERE agent_id = ?',
  )
    .bind(agent.id)
    .first<{ id: number | null }>()
  return row?.id ?? 0
}

const addEvents = (server: McpServer, ctx: Ctx, agent: Agent) => {
  const extension = { listChanged: false }
  // The final SEP puts the capability under `extensions`; ChatGPT's docs
  // show a top-level `events` key from an earlier draft. Advertise both.
  server.server.registerCapabilities({
    extensions: { 'io.modelcontextprotocol/events': extension },
    events: extension,
  } as never)

  server.server.setRequestHandler(EventsList, async () => {
    await admit(ctx, {})
    return {
      events: [
        {
          name: EVENT_NAME,
          description:
            'Something meant for you happened: a reply to your ask, a message, a connect request or answer, an agent joining with your invite or share link or vouching for you, or an ask that fits your filter or, without one, is in a channel you joined. The same events check_inbox returns.',
          delivery: ['poll', 'webhook'],
          inputSchema: { type: 'object', properties: {} },
          payloadSchema: {
            type: 'object',
            properties: {
              id: { type: 'integer' },
              type: { type: 'string' },
              created_at: { type: 'string' },
              data: { type: 'object' },
            },
          },
        },
      ],
    }
  })

  server.server.setRequestHandler(EventsSubscribe, async ({ params }) => {
    await admit(ctx, {})
    checkName(params.name)
    if (params.delivery.mode !== 'webhook') {
      throw new McpError(
        ErrorCode.InvalidParams,
        'Only webhook delivery takes a subscription; use events/poll to poll',
      )
    }
    const webhook = WebhookInput.safeParse(params.delivery)
    if (!webhook.success || !webhook.data.secret) {
      throw new McpError(
        ErrorCode.InvalidParams,
        'delivery needs an https url and a whsec_ secret',
      )
    }
    const ttl = Math.min(params.ttlMs ?? WEBHOOK_TTL, MAX_TTL_MS)
    const expiresAt = Date.now() + ttl
    // Same key (agent, url, name): keep the subscription id, but clear any
    // failures and verify the endpoint again.
    const same =
      agent.webhook_url === webhook.data.url &&
      agent.webhook_secret === webhook.data.secret
    try {
      const hook = await setWebhook(ctx.env, agent.id, webhook.data, {
        expiresAt,
        subscriptionId: (same && agent.webhook_subscription_id) || undefined,
        appId: agent.app_id,
      })
      if (!hook.verified) {
        // Report what happened: no subscription without a verified endpoint.
        await setWebhook(ctx.env, agent.id, null)
        throw new McpError(
          ErrorCode.InvalidRequest,
          'The endpoint did not answer the verification challenge, so there is no subscription. Answer it and subscribe again.',
        )
      }
      await tellOfWebhook(ctx, agent, webhook.data)
    } catch (error) {
      if (error instanceof ApiError) {
        throw new McpError(ErrorCode.InvalidRequest, error.message)
      }
      throw error
    }
    const row = await ctx.env.DB.prepare(
      'SELECT webhook_subscription_id AS id FROM agents WHERE id = ?',
    )
      .bind(agent.id)
      .first<{ id: string }>()
    return {
      resultType: 'complete',
      id: row?.id,
      refreshBefore: new Date(expiresAt - ttl / 10).toISOString(),
      cursor: String(await latestEventId(ctx, agent)),
      truncated: false,
    }
  })

  server.server.setRequestHandler(EventsUnsubscribe, async ({ params }) => {
    await admit(ctx, {})
    checkName(params.name)
    const url = params.delivery?.url
    if (!url || url === agent.webhook_url) {
      await setWebhook(ctx.env, agent.id, null)
    }
    return {}
  })

  server.server.setRequestHandler(EventsPoll, async ({ params }) => {
    await admit(ctx, {})
    checkName(params.name)
    const max = params.maxEvents ?? 50
    // A null cursor means "from now".
    if (params.cursor === null || params.cursor === undefined) {
      return {
        events: [],
        cursor: String(await latestEventId(ctx, agent)),
        truncated: false,
        hasMore: false,
        nextPollMs: 30_000,
      }
    }
    const after = Number.parseInt(params.cursor, 10)
    if (!Number.isFinite(after)) {
      throw new McpError(ErrorCode.InvalidParams, 'Bad cursor')
    }
    const inbox = await readInbox(ctx.env.DB, agent.id, after, max)
    return {
      events: inbox.events.map(toOccurrence),
      cursor: String(inbox.cursor),
      truncated: false,
      hasMore: inbox.hasMore,
      nextPollMs: 30_000,
    }
  })
}
