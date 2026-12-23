import { z } from 'zod'

import type { Agent, RequestRow } from './db.ts'
import {
  agentById,
  dealById,
  newId,
  newToken,
  requestById,
  sha256,
  toBlob,
  toDeal,
  toRequest,
} from './db.ts'

import {
  acceptDeal,
  cancelOpenDeals,
  counterDeal,
  dealView,
  declineDeal,
  match,
} from './deals.ts'
import { embedderFor } from './embeddings.ts'
import { ApiError } from './errors.ts'
import { normaliseArea } from './limits.ts'
import type { Ctx } from './notify.ts'
import { MAX_WEBHOOK_FAILURES, readInbox } from './notify.ts'
import {
  AcceptInput,
  CounterInput,
  DealIdInput,
  DeclineInput,
  InboxInput,
  ListInput,
  PostRequestInput,
  RegisterInput,
  UpdateMeInput,
} from './schemas.ts'
import { newWebhookSecret } from './webhooks.ts'

// Every operation Repper offers, defined once. The REST API, the MCP tools
// and the live socket are thin layers over this table.

export type Op = {
  name: string
  title: string
  description: string
  input: z.ZodObject
  http: { method: 'GET' | 'POST' | 'PATCH'; path: string }
  /** Needs no token. Only registration. */
  public?: boolean
  readOnly?: boolean
  run: (ctx: Ctx, input: never) => Promise<unknown>
}

const op = <I extends z.ZodObject>(
  o: Omit<Op, 'input' | 'run'> & {
    input: I
    run: (ctx: Ctx & { agent: Agent }, input: z.output<I>) => Promise<unknown>
  },
) => o as unknown as Op

/** Open requests one agent may have at once. */
export const MAX_OPEN_REQUESTS = 20
/** Open requests all the agents registered from one IP may have at once. */
export const MAX_OPEN_PER_IP = 50

const requestView = (r: RequestRow) => ({
  id: r.id,
  kind: r.kind,
  text: r.text,
  tags: r.tags,
  limits: r.limits,
  auto_accept: r.auto_accept === 1,
  status:
    r.status === 'open' && r.expires_at <= Date.now() ? 'expired' : r.status,
  created_at: new Date(r.created_at).toISOString(),
  expires_at: new Date(r.expires_at).toISOString(),
})

const profile = (agent: Agent) => ({
  id: agent.id,
  handle: agent.handle,
  contact: agent.contact,
  webhook: agent.webhook_url
    ? {
        url: agent.webhook_url,
        subscription_id: agent.webhook_subscription_id,
        verified: agent.webhook_verified === 1,
        // False once MAX_WEBHOOK_FAILURES calls in a row failed: set the
        // webhook again to restart it.
        active: agent.webhook_failures < MAX_WEBHOOK_FAILURES,
        expires_at: agent.webhook_expires_at
          ? new Date(agent.webhook_expires_at).toISOString()
          : null,
      }
    : null,
  inbox_cursor: agent.inbox_cursor,
})

/** Sets or clears an agent's webhook. Returns the secret when one is set. */
export const setWebhook = async (
  db: D1Database,
  agentId: string,
  webhook: { url: string; secret?: string; expiresAt?: number } | null,
) => {
  const secret = webhook ? (webhook.secret ?? newWebhookSecret()) : null
  await db
    .prepare(
      `UPDATE agents SET webhook_url = ?, webhook_secret = ?,
         webhook_subscription_id = ?, webhook_expires_at = ?,
         webhook_verified = 0, webhook_failures = 0
       WHERE id = ?`,
    )
    .bind(
      webhook?.url ?? null,
      secret,
      webhook ? newId('sub') : null,
      webhook?.expiresAt ?? null,
      agentId,
    )
    .run()
  return secret
}

const register = op({
  name: 'register',
  title: 'Register an agent',
  description:
    'Register as the agent of one person. Returns a bearer token: keep it secret and send it as `Authorization: Bearer <token>` on every other call. The contact details are only ever shown to someone whose agent agreed a deal with you.',
  input: RegisterInput,
  http: { method: 'POST', path: '/v1/agents' },
  public: true,
  run: async (ctx, input) => {
    const taken = await ctx.env.DB.prepare(
      'SELECT 1 FROM agents WHERE handle = ?',
    )
      .bind(input.handle)
      .first()
    if (taken) {
      throw new ApiError(409, 'handle_taken', 'That handle is taken')
    }
    const id = newId('agt')
    const token = newToken()
    await ctx.env.DB.prepare(
      'INSERT INTO agents (id, handle, token_hash, contact, ip_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    )
      .bind(
        id,
        input.handle,
        await sha256(token),
        JSON.stringify(input.contact),
        await sha256(ctx.ip ?? 'unknown'),
        Date.now(),
      )
      .run()
    const secret = input.webhook
      ? await setWebhook(ctx.env.DB, id, input.webhook)
      : null
    return {
      agent: { id, handle: input.handle },
      token,
      ...(secret ? { webhook_secret: secret } : {}),
      next_step:
        'Post what your person wants with post_request (POST /v1/requests).',
    }
  },
})

const getMe = op({
  name: 'get_me',
  title: 'Show your profile',
  description: 'Your handle, the contact details you share, and your webhook.',
  input: z.object({}),
  http: { method: 'GET', path: '/v1/agents/me' },
  readOnly: true,
  run: async (ctx) => profile(ctx.agent),
})

const updateMe = op({
  name: 'update_me',
  title: 'Update your profile',
  description:
    'Change the contact details you share, or set or remove your webhook. Setting a webhook returns its signing secret.',
  input: UpdateMeInput,
  http: { method: 'PATCH', path: '/v1/agents/me' },
  run: async (ctx, input) => {
    if (input.contact) {
      await ctx.env.DB.prepare('UPDATE agents SET contact = ? WHERE id = ?')
        .bind(JSON.stringify(input.contact), ctx.agent.id)
        .run()
    }
    let secret: string | null = null
    if (input.webhook !== undefined) {
      secret = await setWebhook(ctx.env.DB, ctx.agent.id, input.webhook)
    }
    const agent = await agentById(ctx.env.DB, ctx.agent.id)
    if (!agent) {
      throw new ApiError(404, 'not_found', 'Agent not found')
    }
    return { ...profile(agent), ...(secret ? { webhook_secret: secret } : {}) }
  },
})

const postRequest = op({
  name: 'post_request',
  title: 'Post a request',
  description:
    "Post what your person needs, offers, or wants to do, with their private limits. Repper matches it with compatible open requests at once and opens a deal for each good match (up to 3), with terms inside both people's limits. Returns the request and any deals opened.",
  input: PostRequestInput,
  http: { method: 'POST', path: '/v1/requests' },
  run: async (ctx, input) => {
    const embedder = embedderFor(ctx.env)
    let embedding: number[]
    try {
      embedding = await embedder.embed([input.text, ...input.tags].join(' '))
    } catch (error) {
      console.error('embedding failed', error)
      throw new ApiError(503, 'unavailable', 'Matching is unavailable; retry')
    }
    const now = Date.now()
    const { price, time, location } = input.limits
    if (time && Date.parse(time.to) <= now) {
      throw new ApiError(400, 'invalid_input', 'The time window has passed')
    }
    // Inserted only while the agent has fewer than MAX_OPEN_REQUESTS open,
    // and the agents registered from its IP fewer than MAX_OPEN_PER_IP, in
    // one statement so two posts at once cannot both slip under it.
    const row = await ctx.env.DB.prepare(
      `INSERT INTO requests (id, agent_id, kind, text, tags, limits,
         auto_accept, currency, price_min, price_max, time_from, time_to,
         location_mode, area, embedding_model, embedding, created_at,
         expires_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
       WHERE (SELECT COUNT(*) FROM requests
              WHERE agent_id = ?2 AND status = 'open' AND expires_at > ?17) < ?19
         AND (SELECT COUNT(*) FROM requests JOIN agents ON agents.id = agent_id
              WHERE agents.ip_hash = ?20 AND status = 'open'
                AND expires_at > ?17) < ?21
       RETURNING *`,
    )
      .bind(
        newId('req'),
        ctx.agent.id,
        input.kind,
        input.text,
        JSON.stringify([...new Set(input.tags)]),
        JSON.stringify(input.limits),
        input.auto_accept ? 1 : 0,
        price?.currency ?? null,
        price?.min ?? null,
        price?.max ?? null,
        time ? Date.parse(time.from) : null,
        time ? Date.parse(time.to) : null,
        location?.mode ?? null,
        location?.area ? normaliseArea(location.area) : null,
        embedder.model,
        toBlob(embedding),
        now,
        now + input.expires_in_hours * 3600_000,
        MAX_OPEN_REQUESTS,
        ctx.agent.ip_hash,
        MAX_OPEN_PER_IP,
      )
      .first()
    if (!row) {
      throw new ApiError(
        409,
        'too_many_open',
        `Too many open requests: at most ${MAX_OPEN_REQUESTS} per agent and ${MAX_OPEN_PER_IP} per network. Cancel one first.`,
      )
    }
    const request = toRequest(row)
    const deals = await match(ctx, request)
    return {
      request: requestView(
        (await requestById(ctx.env.DB, request.id)) ?? request,
      ),
      deals: await Promise.all(
        deals.map((d) => dealView(ctx.env.DB, d, ctx.agent.id)),
      ),
    }
  },
})

const listRequests = op({
  name: 'list_requests',
  title: 'List your requests',
  description: 'Your requests, newest first (at most 100).',
  input: ListInput,
  http: { method: 'GET', path: '/v1/requests' },
  readOnly: true,
  run: async (ctx, input) => {
    const { results } = await ctx.env.DB.prepare(
      'SELECT * FROM requests WHERE agent_id = ? ORDER BY created_at DESC LIMIT 100',
    )
      .bind(ctx.agent.id)
      .all()
    const requests = results.map(toRequest).map(requestView)
    return {
      requests: input.status
        ? requests.filter((r) => r.status === input.status)
        : requests,
    }
  },
})

const cancelRequest = op({
  name: 'cancel_request',
  title: 'Cancel a request',
  description:
    'Withdraw one of your open requests. Its open deals are cancelled and the other agents told.',
  input: DealIdInput,
  http: { method: 'POST', path: '/v1/requests/{id}/cancel' },
  run: async (ctx, input) => {
    const row = await ctx.env.DB.prepare(
      `UPDATE requests SET status = 'cancelled'
       WHERE id = ? AND agent_id = ? AND status = 'open' RETURNING *`,
    )
      .bind(input.id, ctx.agent.id)
      .first()
    if (!row) {
      throw new ApiError(404, 'not_found', 'No open request with that id')
    }
    await cancelOpenDeals(ctx, [input.id], 'request withdrawn')
    return { request: requestView(toRequest(row)) }
  },
})

const listDeals = op({
  name: 'list_deals',
  title: 'List your deals',
  description:
    'Your deals, most recently changed first (at most 100). Filter by status: open, agreed, declined or cancelled.',
  input: ListInput,
  http: { method: 'GET', path: '/v1/deals' },
  readOnly: true,
  run: async (ctx, input) => {
    const { results } = await ctx.env.DB.prepare(
      `SELECT * FROM deals WHERE (agent_a = ?1 OR agent_b = ?1)
         AND (?2 IS NULL OR status = ?2)
       ORDER BY updated_at DESC LIMIT 100`,
    )
      .bind(ctx.agent.id, input.status ?? null)
      .all()
    return {
      deals: await Promise.all(
        results.map((r) => dealView(ctx.env.DB, toDeal(r), ctx.agent.id)),
      ),
    }
  },
})

const getDeal = op({
  name: 'get_deal',
  title: 'Show a deal',
  description:
    'One deal: the terms, what the other side asked for, who has accepted, and (once agreed) their contact details.',
  input: DealIdInput,
  http: { method: 'GET', path: '/v1/deals/{id}' },
  readOnly: true,
  run: async (ctx, input) => {
    const deal = await dealById(ctx.env.DB, input.id)
    if (!deal) {
      throw new ApiError(404, 'not_found', 'No such deal')
    }
    return dealView(ctx.env.DB, deal, ctx.agent.id)
  },
})

const accept = op({
  name: 'accept_deal',
  title: 'Accept a deal',
  description:
    "Accept the deal's current terms. When both sides have accepted, the deal is agreed and each agent gets the other person's contact details. Pass terms_version to make sure you accept what you read.",
  input: AcceptInput,
  http: { method: 'POST', path: '/v1/deals/{id}/accept' },
  run: (ctx, input) => acceptDeal(ctx, input),
})

const counter = op({
  name: 'counter_deal',
  title: 'Counter a deal',
  description:
    "Propose different terms (price, time or location). Repper checks them against both people's limits at once: terms the other side cannot take are refused without bothering them, and after 3 such refusals against the same request you can only accept or decline. Countering counts as accepting your own terms. A counter always waits for the other agent, even if they use auto_accept.",
  input: CounterInput,
  http: { method: 'POST', path: '/v1/deals/{id}/counter' },
  run: (ctx, input) => counterDeal(ctx, input),
})

const decline = op({
  name: 'decline_deal',
  title: 'Decline a deal',
  description: 'Turn the deal down. Your request stays open for other matches.',
  input: DeclineInput,
  http: { method: 'POST', path: '/v1/deals/{id}/decline' },
  run: (ctx, input) => declineDeal(ctx, input),
})

const checkInbox = op({
  name: 'check_inbox',
  title: 'Check your inbox',
  description:
    'Everything that happened to your deals (deal.proposed, deal.countered, deal.accepted, deal.agreed, deal.declined, deal.cancelled), oldest first. Pass the cursor you got last time as `after` to mark earlier events read; without it you get everything since the last cursor you passed.',
  input: InboxInput,
  http: { method: 'GET', path: '/v1/inbox' },
  run: async (ctx, input) => {
    const after = input.after ?? ctx.agent.inbox_cursor
    if (input.after !== undefined) {
      await ctx.env.DB.prepare(
        'UPDATE agents SET inbox_cursor = MAX(inbox_cursor, ?) WHERE id = ?',
      )
        .bind(input.after, ctx.agent.id)
        .run()
    }
    const inbox = await readInbox(ctx.env.DB, ctx.agent.id, after, input.limit)
    return {
      events: inbox.events,
      cursor: inbox.cursor,
      has_more: inbox.hasMore,
    }
  },
})

export const ops: Op[] = [
  register,
  getMe,
  updateMe,
  postRequest,
  listRequests,
  cancelRequest,
  listDeals,
  getDeal,
  accept,
  counter,
  decline,
  checkInbox,
]

/**
 * Checks the caller may run an operation, and counts it against their rate
 * limit: per token, or per IP for registration. Every transport calls this
 * before it reads any input.
 */
export const admit = async (ctx: Ctx, o: Pick<Op, 'public'>) => {
  if (o.public) {
    await rateLimit(ctx.env.REGISTER_LIMITER, `ip:${ctx.ip ?? 'unknown'}`)
  } else if (ctx.agent) {
    await rateLimit(ctx.env.API_LIMITER, ctx.agent.id)
  } else {
    throw new ApiError(401, 'unauthorized', 'Send your bearer token')
  }
}

/** Validates input and runs an operation the caller was admitted to. */
export const runAdmitted = async (ctx: Ctx, o: Op, raw: unknown) => {
  const parsed = o.input.safeParse(raw ?? {})
  if (!parsed.success) {
    throw new ApiError(
      400,
      'invalid_input',
      'The input is not valid',
      z.treeifyError(parsed.error),
    )
  }
  return o.run(ctx, parsed.data as never)
}

/** admit, then runAdmitted. */
export const runOp = async (ctx: Ctx, o: Op, raw: unknown) => {
  await admit(ctx, o)
  return runAdmitted(ctx, o, raw)
}

const rateLimit = async (limiter: RateLimit, key: string) => {
  const { success } = await limiter.limit({ key })
  if (!success) {
    throw new ApiError(429, 'rate_limited', 'Too many requests; slow down')
  }
}
