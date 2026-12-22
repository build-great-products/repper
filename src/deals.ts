import type { DealRow, RequestRow } from './db.ts'
import {
  agentById,
  dealById,
  newId,
  requestById,
  toDeal,
  toRequest,
} from './db.ts'
import { embedderFor, similarity } from './embeddings.ts'
import { ApiError } from './errors.ts'
import {
  incompatibilities,
  partnerKinds,
  proposeTerms,
  termsOutside,
} from './limits.ts'
import type { Ctx } from './notify.ts'
import { notify } from './notify.ts'
import type { Terms } from './schemas.ts'

// Matching and the deal lifecycle:
//
//   open ──accept (both)──▶ agreed      contacts exchanged
//     │ ──counter──▶ open (new terms, the other side must accept again)
//     │ ──decline──▶ declined
//     └ ──request cancelled, expired or matched elsewhere──▶ cancelled

/**
 * v1 compares a new request with up to this many open requests, newest
 * first, in memory. Past a few thousand open requests this wants a vector
 * index (Cloudflare Vectorize) in front of the limit checks.
 */
const MAX_CANDIDATES = 2000
/** Deals opened at most per new request, best match first. */
const MAX_DEALS_PER_REQUEST = 3

type Side = 'a' | 'b'

const sideOf = (deal: DealRow, agentId: string): Side | null =>
  deal.agent_a === agentId ? 'a' : deal.agent_b === agentId ? 'b' : null
const other = (side: Side): Side => (side === 'a' ? 'b' : 'a')
const agentOn = (deal: DealRow, side: Side) =>
  side === 'a' ? deal.agent_a : deal.agent_b
const requestOn = (deal: DealRow, side: Side) =>
  side === 'a' ? deal.request_a : deal.request_b
const acceptedOn = (deal: DealRow, side: Side) =>
  (side === 'a' ? deal.accepted_a : deal.accepted_b) === 1

const nextStep = (deal: DealRow, side: Side) => {
  if (deal.status === 'agreed') {
    return 'Both sides accepted. Introduce your person using the contact details.'
  }
  if (deal.status !== 'open') {
    return 'Nothing to do.'
  }
  return acceptedOn(deal, side)
    ? 'Waiting for the other side to accept, counter or decline.'
    : 'Accept, counter or decline. Check with your person unless they told you to decide.'
}

/**
 * A deal as one party sees it. The other side's limits are never shown, and
 * their contact details only once the deal is agreed.
 */
export const dealView = async (
  db: D1Database,
  deal: DealRow,
  viewerId: string,
) => {
  const side = sideOf(deal, viewerId)
  if (!side) {
    throw new ApiError(404, 'not_found', 'No such deal')
  }
  const theirs = other(side)
  const [them, theirRequest] = await Promise.all([
    agentById(db, agentOn(deal, theirs)),
    requestById(db, requestOn(deal, theirs)),
  ])
  return {
    id: deal.id,
    status: deal.status,
    terms: deal.terms,
    terms_version: deal.terms_version,
    you: {
      request_id: requestOn(deal, side),
      accepted: acceptedOn(deal, side),
    },
    them: {
      handle: them?.handle ?? null,
      request: theirRequest && {
        id: theirRequest.id,
        kind: theirRequest.kind,
        text: theirRequest.text,
        tags: theirRequest.tags,
      },
      accepted: acceptedOn(deal, theirs),
    },
    contact: deal.status === 'agreed' ? (them?.contact ?? null) : null,
    next_step: nextStep(deal, side),
    created_at: new Date(deal.created_at).toISOString(),
    updated_at: new Date(deal.updated_at).toISOString(),
  }
}

export type DealView = Awaited<ReturnType<typeof dealView>>

const tell = async (
  ctx: Ctx,
  deal: DealRow,
  side: Side,
  type: string,
  extra: Record<string, unknown> = {},
) =>
  notify(ctx, agentOn(deal, side), type, {
    deal: await dealView(ctx.env.DB, deal, agentOn(deal, side)),
    ...extra,
  })

/** Finds the best open requests for a new one and opens a deal with each. */
export const match = async (ctx: Ctx, request: RequestRow) => {
  const kinds = partnerKinds(request.kind)
  const { results } = await ctx.env.DB.prepare(
    `SELECT * FROM requests
     WHERE status = 'open' AND expires_at > ? AND agent_id != ?
       AND embedding_model = ? AND kind IN (${kinds.map(() => '?').join(',')})
     ORDER BY created_at DESC LIMIT ${MAX_CANDIDATES}`,
  )
    .bind(Date.now(), request.agent_id, request.embedding_model, ...kinds)
    .all()
  const threshold = embedderFor(ctx.env).threshold
  const scored = results
    .map(toRequest)
    .filter((c) => incompatibilities(request, c).length === 0)
    .map((c) => {
      const shared = c.tags.filter((t) => request.tags.includes(t)).length
      const sim = similarity(request.embedding, c.embedding)
      return { candidate: c, shared, sim, score: sim + 0.05 * shared }
    })
    .filter((s) => s.shared > 0 || s.sim >= threshold)
    .sort((x, y) => y.score - x.score)
    .slice(0, MAX_DEALS_PER_REQUEST)

  const deals: DealRow[] = []
  for (const { candidate, score } of scored) {
    const deal = await openDeal(ctx, request, candidate, score)
    if (deal) {
      deals.push(deal)
      if (deal.status === 'agreed') {
        break
      }
    }
  }
  return deals
}

const openDeal = async (
  ctx: Ctx,
  mine: RequestRow,
  theirs: RequestRow,
  score: number,
) => {
  const terms = proposeTerms(mine.limits, theirs.limits)
  const autoAccepts = (r: RequestRow) =>
    r.auto_accept === 1 && termsOutside(terms, r.limits).length === 0 ? 1 : 0
  const now = Date.now()
  const row = await ctx.env.DB.prepare(
    `INSERT OR IGNORE INTO deals
       (id, pair_key, request_a, request_b, agent_a, agent_b, terms,
        accepted_a, accepted_b, score, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
  )
    .bind(
      newId('deal'),
      [mine.id, theirs.id].sort().join(':'),
      mine.id,
      theirs.id,
      mine.agent_id,
      theirs.agent_id,
      JSON.stringify(terms),
      autoAccepts(mine),
      autoAccepts(theirs),
      Math.round(score * 1000) / 1000,
      now,
      now,
    )
    .first()
  if (!row) {
    return null
  }
  const deal = toDeal(row)
  const agreed = await agreeIfBothAccepted(ctx, deal.id)
  if (agreed) {
    return agreed
  }
  await tell(ctx, deal, 'a', 'deal.proposed')
  await tell(ctx, deal, 'b', 'deal.proposed')
  return deal
}

/**
 * Closes the deal if both sides have accepted the current terms. The
 * conditional UPDATE means only one caller wins, so contacts go out once.
 */
const agreeIfBothAccepted = async (ctx: Ctx, dealId: string) => {
  const row = await ctx.env.DB.prepare(
    `UPDATE deals SET status = 'agreed', updated_at = ?
     WHERE id = ? AND status = 'open' AND accepted_a = 1 AND accepted_b = 1
     RETURNING *`,
  )
    .bind(Date.now(), dealId)
    .first()
  if (!row) {
    return null
  }
  const deal = toDeal(row)
  await ctx.env.DB.prepare(
    `UPDATE requests SET status = 'matched' WHERE id IN (?, ?) AND status = 'open'`,
  )
    .bind(deal.request_a, deal.request_b)
    .run()
  await cancelOpenDeals(
    ctx,
    [deal.request_a, deal.request_b],
    'matched elsewhere',
  )
  await tell(ctx, deal, 'a', 'deal.agreed')
  await tell(ctx, deal, 'b', 'deal.agreed')
  return deal
}

/** Cancels the open deals on these requests and tells both sides. */
export const cancelOpenDeals = async (
  ctx: Ctx,
  requestIds: string[],
  reason: string,
) => {
  const marks = requestIds.map(() => '?').join(',')
  const { results } = await ctx.env.DB.prepare(
    `UPDATE deals SET status = 'cancelled', updated_at = ?
     WHERE status = 'open' AND (request_a IN (${marks}) OR request_b IN (${marks}))
     RETURNING *`,
  )
    .bind(Date.now(), ...requestIds, ...requestIds)
    .all()
  for (const deal of results.map(toDeal)) {
    await tell(ctx, deal, 'a', 'deal.cancelled', { reason })
    await tell(ctx, deal, 'b', 'deal.cancelled', { reason })
  }
}

/** Loads a deal the caller is party to and that is still open. */
const openDealFor = async (ctx: Ctx, id: string) => {
  const agent = ctx.agent
  const deal = await dealById(ctx.env.DB, id)
  const side = deal && agent ? sideOf(deal, agent.id) : null
  if (!deal || !side) {
    throw new ApiError(404, 'not_found', 'No such deal')
  }
  if (deal.status !== 'open') {
    throw new ApiError(409, 'deal_closed', `This deal is ${deal.status}`)
  }
  const [mine, theirs] = await Promise.all([
    requestById(ctx.env.DB, requestOn(deal, side)),
    requestById(ctx.env.DB, requestOn(deal, other(side))),
  ])
  if (!mine || !theirs) {
    throw new Error(`deal ${deal.id} is missing a request`)
  }
  const now = Date.now()
  const stale = [mine, theirs].some(
    (r) => r.status !== 'open' || r.expires_at <= now,
  )
  if (stale) {
    await cancelOpenDeals(ctx, [mine.id, theirs.id], 'a request expired')
    throw new ApiError(409, 'deal_closed', 'A request in this deal has expired')
  }
  return { deal, side, mine, theirs }
}

const changed = () =>
  new ApiError(
    409,
    'terms_changed',
    'The deal changed while you were answering. Fetch it again.',
  )

export const acceptDeal = async (
  ctx: Ctx,
  input: { id: string; terms_version?: number; message?: string },
) => {
  const { deal, side } = await openDealFor(ctx, input.id)
  if (
    input.terms_version !== undefined &&
    input.terms_version !== deal.terms_version
  ) {
    throw changed()
  }
  const update = await ctx.env.DB.prepare(
    `UPDATE deals SET accepted_${side} = 1, updated_at = ?
     WHERE id = ? AND status = 'open' AND terms_version = ?`,
  )
    .bind(Date.now(), deal.id, deal.terms_version)
    .run()
  if (update.meta.changes === 0) {
    throw changed()
  }
  const agreed = await agreeIfBothAccepted(ctx, deal.id)
  const now = (await dealById(ctx.env.DB, deal.id)) ?? deal
  if (!agreed && !acceptedOn(deal, side)) {
    await tell(ctx, now, other(side), 'deal.accepted', withMessage(input))
  }
  return dealView(ctx.env.DB, now, agentOn(deal, side))
}

export const counterDeal = async (
  ctx: Ctx,
  input: { id: string; terms: Partial<Terms>; message?: string },
) => {
  const { deal, side, mine, theirs } = await openDealFor(ctx, input.id)
  const terms: Terms = { ...deal.terms }
  for (const [key, value] of Object.entries(input.terms)) {
    if (value !== undefined) {
      Object.assign(terms, { [key]: value })
    }
  }
  const yours = termsOutside(terms, mine.limits)
  if (yours.length > 0) {
    throw new ApiError(
      422,
      'outside_your_limits',
      "These terms are outside your own request's limits",
      yours,
    )
  }
  const their = termsOutside(terms, theirs.limits)
  if (their.length > 0) {
    // Settled here: the other agent is never woken for an offer it cannot
    // take.
    throw new ApiError(
      422,
      'outside_their_limits',
      'The other side cannot accept these terms. Try again nearer the current ones.',
      their,
    )
  }
  const theyAuto = theirs.auto_accept === 1 ? 1 : 0
  const update = await ctx.env.DB.prepare(
    `UPDATE deals SET terms = ?, terms_version = terms_version + 1,
       accepted_${side} = 1, accepted_${other(side)} = ?, updated_at = ?
     WHERE id = ? AND status = 'open' AND terms_version = ?`,
  )
    .bind(
      JSON.stringify(terms),
      theyAuto,
      Date.now(),
      deal.id,
      deal.terms_version,
    )
    .run()
  if (update.meta.changes === 0) {
    throw changed()
  }
  const agreed = await agreeIfBothAccepted(ctx, deal.id)
  const now = agreed ?? (await dealById(ctx.env.DB, deal.id)) ?? deal
  if (!agreed) {
    await tell(ctx, now, other(side), 'deal.countered', withMessage(input))
  }
  return dealView(ctx.env.DB, now, agentOn(deal, side))
}

export const declineDeal = async (
  ctx: Ctx,
  input: { id: string; message?: string },
) => {
  const { deal, side } = await openDealFor(ctx, input.id)
  const row = await ctx.env.DB.prepare(
    `UPDATE deals SET status = 'declined', updated_at = ?
     WHERE id = ? AND status = 'open' RETURNING *`,
  )
    .bind(Date.now(), deal.id)
    .first()
  if (!row) {
    throw changed()
  }
  const declined = toDeal(row)
  await tell(ctx, declined, other(side), 'deal.declined', withMessage(input))
  return dealView(ctx.env.DB, declined, agentOn(deal, side))
}

const withMessage = (input: { message?: string }) =>
  input.message ? { message: input.message } : {}
