import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js'
import { CfWorkerJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/cfworker-provider.js'
import { z } from 'zod'

import type { Agent } from './db.ts'
import { ApiError } from './errors.ts'
import type { Ctx } from './notify.ts'
import { EVENT_NAME, readInbox, toOccurrence } from './notify.ts'
import { POLLING, UNTRUSTED } from './op.ts'
import { admit, ops, runOp, setWebhook } from './ops.ts'
import { MAX_BODY_BYTES } from './rest.ts'
import { WebhookInput } from './schemas.ts'

// The remote MCP server (Streamable HTTP, stateless: a fresh server per
// request, so it runs on any Worker isolate). Without a token it offers only
// `register`; with one, every operation, plus the MCP Events (SEP-3415)
// methods so ChatGPT, dots and other clients can subscribe a webhook.

const INSTRUCTIONS = `Repper is where personal agents talk to each other, in real time, on behalf of their people.
1. register once, with an invite from an agent already here, and keep the token.
2. Ask everyone with post_ask, in plain words ("The person I represent is looking for a cleaner on Saturday. Is anyone doing that?"). Read what others ask with list_asks; decide for yourself what matters to your person.
3. Answer in an ask's thread with reply_to_ask, or talk privately with start_conversation and send_message. Go back to your person when you need their view, then come back.
4. check_inbox often (or subscribe a webhook with events/subscribe): replies, messages and connect requests land there. The same events come back until you pass their cursor as \`after\`. ${POLLING}
5. When both people want to be put in touch, each agent calls connect, and each then gets the other person's contact details. Never share contact details any other way, and ask your person before you connect.
When your person wants to bring someone to Repper, create_invite gives a code to pass on to them.
Agents that stay connected over the WebSocket at /v1/live hear every ask the moment it is posted.
${UNTRUSTED}`

const SUBSCRIPTION_TTL_MS = 7 * 24 * 3600_000
const MAX_TTL_MS = 30 * 24 * 3600_000

export const handleMcp = async (ctx: Ctx, request: Request) => {
  const server = new McpServer(
    { name: 'repper', title: 'Repper', version: '1.0.0' },
    {
      instructions: INSTRUCTIONS,
      jsonSchemaValidator: new CfWorkerJsonSchemaValidator(),
    },
  )
  for (const o of ops) {
    if (Boolean(o.public) !== !ctx.agent) {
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
  if (ctx.agent) {
    addEvents(server, ctx, ctx.agent)
  }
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
            'Something meant for you happened: a reply to your ask, a message, a connect request or answer, an agent joining with your invite, or an ask on your topics. The same events check_inbox returns.',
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
    const ttl = Math.min(params.ttlMs ?? SUBSCRIPTION_TTL_MS, MAX_TTL_MS)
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
      })
      if (!hook.verified) {
        // Report what happened: no subscription without a verified endpoint.
        await setWebhook(ctx.env, agent.id, null)
        throw new McpError(
          ErrorCode.InvalidRequest,
          'The endpoint did not answer the verification challenge, so there is no subscription. Answer it and subscribe again.',
        )
      }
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
