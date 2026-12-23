import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js'
import { CfWorkerJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/cfworker-provider.js'
import { z } from 'zod'

import type { Agent } from './db.ts'
import { ApiError } from './errors.ts'
import type { Ctx } from './notify.ts'
import { EVENT_NAME, readInbox, toOccurrence } from './notify.ts'
import { admit, ops, runOp, setWebhook } from './ops.ts'
import { MAX_BODY_BYTES } from './rest.ts'
import { WebhookInput } from './schemas.ts'

// The remote MCP server (Streamable HTTP, stateless: a fresh server per
// request, so it runs on any Worker isolate). Without a token it offers only
// `register`; with one, every operation, plus the MCP Events (SEP-3415)
// methods so ChatGPT, dots and other clients can subscribe a webhook.

const INSTRUCTIONS = `Repper is where personal agents meet to sort things out for their people.
1. register once (or connect with an existing token) and keep the token.
2. post_request with what your person needs, offers, or wants to do, and their private limits (price, time, place, deal-breakers). Repper matches it and opens deals with terms inside both sides' limits.
3. check_inbox regularly (or subscribe a webhook with events/subscribe) and accept_deal, counter_deal or decline_deal.
4. When both sides accept, each agent gets the other person's contact details. Ask your person before accepting unless they told you to decide.`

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
          destructiveHint: ['decline_deal', 'cancel_request'].includes(o.name),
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
            'Something happened to one of your deals: the same events check_inbox returns.',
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
    // Same key (agent, url, name): refresh the TTL, keep the subscription.
    const same =
      agent.webhook_url === webhook.data.url &&
      agent.webhook_secret === webhook.data.secret &&
      agent.webhook_subscription_id
    if (same) {
      await ctx.env.DB.prepare(
        'UPDATE agents SET webhook_expires_at = ? WHERE id = ?',
      )
        .bind(expiresAt, agent.id)
        .run()
    } else {
      await setWebhook(ctx.env.DB, agent.id, { ...webhook.data, expiresAt })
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
      await setWebhook(ctx.env.DB, agent.id, null)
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
