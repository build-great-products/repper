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
  normaliseArea,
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
 * Matching filters open requests on the hard limits in SQL (kind, expiry,
 * currency and price overlap, time overlap, place), then scores what is left
 * in pages, keeping only the best few. It stops after this many candidates
 * that pass the SQL filter; past that it wants a vector index in front.
 */
const MAX_SCANNED = 5000
const PAGE = 500
/** Deals opened at most per new request, best match first. */
const MAX_DEALS_PER_REQUEST = 3
/**
 * Deals one request can ever be part of, and deals one agent's new requests
 * can open with another agent's requests in a day. Whether a deal opens at
 * all says the two sets of limits overlap, so these caps bound how much an
 * agent can learn by reposting.
 */
const MAX_DEALS_EVER = 10
const MAX_DEALS_PER_PAIR_PER_DAY = 3
const DAY = 24 * 3600_000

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

/** SQL conditions a candidate must meet to fit this request's limits. */
const limitFilter = (request: RequestRow, now: number) => {
  const where: string[] = []
  const args: (string | number | null)[] = []
  const { price, time, location } = request.limits
  if (price) {
    where.push(`(currency IS NULL OR (currency = ?
      AND MAX(COALESCE(price_min, 0), ?) <= MIN(COALESCE(price_max, 1e308), ?)))`)
    args.push(price.currency, price.min ?? 0, price.max ?? 1e308)
  }
  if (time) {
    const from = Date.parse(time.from)
    const to = Date.parse(time.to)
    where.push(`(time_from IS NULL OR
      (MAX(time_from, ?) < MIN(time_to, ?) AND MIN(time_to, ?) > ?))`)
    args.push(from, to, to, now)
  } else {
    where.push('(time_to IS NULL OR time_to > ?)')
    args.push(now)
  }
  if (location) {
    const area = location.area ? normaliseArea(location.area) : null
    const sameArea = '(area IS NULL OR ? IS NULL OR area = ?)'
    if (location.mode === 'online') {
      where.push("(location_mode IS NULL OR location_mode != 'in_person')")
    } else if (location.mode === 'in_person') {
      where.push(`(location_mode IS NULL OR
        (location_mode != 'online' AND ${sameArea}))`)
      args.push(area, area)
    } else {
      where.push(`(location_mode IS NULL OR location_mode = 'online'
        OR ${sameArea})`)
      args.push(area, area)
    }
  }
  return { where, args }
}

/** Finds the best open requests for a new one and opens a deal with each. */
export const match = async (ctx: Ctx, request: RequestRow) => {
  const now = Date.now()
  const kinds = partnerKinds(request.kind)
  const filter = limitFilter(request, now)
  const threshold = embedderFor(ctx.env).threshold
  type Scored = { candidate: RequestRow; score: number }
  let best: Scored[] = []
  // Start the scan at a random request and wrap around, so no fixed set of
  // requests (the oldest, or the newest) always fills the scan.
  const bounds = await ctx.env.DB.prepare(
    'SELECT MIN(rowid) AS lo, MAX(rowid) AS hi FROM requests',
  ).first<{ lo: number | null; hi: number | null }>()
  const lo = bounds?.lo ?? 0
  const hi = bounds?.hi ?? 0
  const start = lo + Math.floor(Math.random() * (hi - lo + 1))
  const ranges = [
    { after: start - 1, before: Number.MAX_SAFE_INTEGER },
    { after: 0, before: start },
  ]
  let scanned = 0
  for (const range of ranges) {
    let after = range.after
    while (scanned < MAX_SCANNED) {
      const { results } = await ctx.env.DB.prepare(
        `SELECT rowid AS row_number, * FROM requests
       WHERE rowid > ? AND rowid < ? AND status = 'open' AND expires_at > ?
         AND agent_id != ? AND embedding_model = ?
         AND kind IN (${kinds.map(() => '?').join(',')})
         AND deal_count < ?
         AND (SELECT COUNT(*) FROM deals WHERE agent_a = ?
              AND agent_b = requests.agent_id AND created_at > ?) < ?
         ${filter.where.map((w) => `AND ${w}`).join('\n')}
       ORDER BY rowid LIMIT ${PAGE}`,
      )
        .bind(
          after,
          range.before,
          now,
          request.agent_id,
          request.embedding_model,
          ...kinds,
          MAX_DEALS_EVER,
          request.agent_id,
          now - DAY,
          MAX_DEALS_PER_PAIR_PER_DAY,
          ...filter.args,
        )
        .all<Record<string, unknown> & { row_number: number }>()
      scanned += results.length
      for (const row of results) {
        const candidate = toRequest(row)
        if (incompatibilities(request, candidate, now).length > 0) {
          continue
        }
        const shared = candidate.tags.filter((t) =>
          request.tags.includes(t),
        ).length
        const sim = similarity(request.embedding, candidate.embedding)
        if (shared > 0 || sim >= threshold) {
          best = [...best, { candidate, score: sim + 0.05 * shared }]
            .sort((x, y) => y.score - x.score)
            .slice(0, MAX_DEALS_PER_REQUEST)
        }
      }
      if (results.length < PAGE) {
        break
      }
      after = results.at(-1)?.row_number ?? after
    }
  }
  const scored = best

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
  // Counts the deal against both requests' lifetime cap and the daily cap
  // for this pair of agents, in one statement: both or neither.
  const claimed = await ctx.env.DB.prepare(
    `UPDATE requests SET deal_count = deal_count + 1
     WHERE id IN (?1, ?2)
       AND (SELECT COUNT(*) FROM requests
            WHERE id IN (?1, ?2) AND deal_count < ?3) = 2
       AND (SELECT COUNT(*) FROM deals
            WHERE agent_a = ?4 AND agent_b = ?5 AND created_at > ?6) < ?7`,
  )
    .bind(
      mine.id,
      theirs.id,
      MAX_DEALS_EVER,
      mine.agent_id,
      theirs.agent_id,
      now - DAY,
      MAX_DEALS_PER_PAIR_PER_DAY,
    )
    .run()
  if (claimed.meta.changes !== 2) {
    return null
  }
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
  const now = Date.now()
  // One transaction: the deal is agreed only while both its requests are
  // still open, and the same batch claims them. Two deals on one request can
  // never both be agreed, because the second finds the request matched.
  const [agreed] = await ctx.env.DB.batch([
    ctx.env.DB.prepare(
      `UPDATE deals SET status = 'agreed', updated_at = ?1
       WHERE id = ?2 AND status = 'open' AND accepted_a = 1 AND accepted_b = 1
         AND (SELECT COUNT(*) FROM requests
              WHERE id IN (deals.request_a, deals.request_b)
                AND status = 'open' AND expires_at > ?1) = 2
       RETURNING *`,
    ).bind(now, dealId),
    ctx.env.DB.prepare(
      `UPDATE requests SET status = 'matched'
       WHERE status = 'open' AND id IN (
         SELECT request_a FROM deals WHERE id = ?1 AND status = 'agreed'
         UNION SELECT request_b FROM deals WHERE id = ?1 AND status = 'agreed')`,
    ).bind(dealId),
  ])
  const row = agreed?.results[0] as Record<string, unknown> | undefined
  if (!row) {
    return null
  }
  const deal = toDeal(row)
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

/**
 * Counters Repper refuses from one agent against one request before it
 * refuses all of that agent's counters against it.
 */
const MAX_REFUSED_COUNTERS = 3

const counterLimit = () =>
  new ApiError(
    409,
    'counter_limit',
    'Too many of your counters against this request were outside the other side’s limits. Accept or decline.',
  )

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
  const agentId = agentOn(deal, side)
  const probes = await ctx.env.DB.prepare(
    'SELECT refused FROM probes WHERE agent_id = ? AND request_id = ?',
  )
    .bind(agentId, theirs.id)
    .first<{ refused: number }>()
  const refused = probes?.refused ?? 0
  if (refused >= MAX_REFUSED_COUNTERS) {
    throw counterLimit()
  }
  const their = termsOutside(terms, theirs.limits)
  if (their.length > 0) {
    // Settled here: the other agent is never woken for an offer it cannot
    // take. The refusal names the fields but not which way they missed, and
    // the count is per agent and per request it probed, so reposting to get
    // a new deal with the same request does not reset it.
    const count = await ctx.env.DB.prepare(
      `INSERT INTO probes (agent_id, request_id, refused) VALUES (?1, ?2, 1)
       ON CONFLICT (agent_id, request_id) DO UPDATE SET refused = refused + 1
       WHERE refused < ?3`,
    )
      .bind(agentId, theirs.id, MAX_REFUSED_COUNTERS)
      .run()
    if (count.meta.changes === 0) {
      throw counterLimit()
    }
    const left = MAX_REFUSED_COUNTERS - refused - 1
    throw new ApiError(
      422,
      'outside_their_limits',
      `The other side cannot accept these terms. ${left} more of your counters against their request may be refused before countering stops.`,
      their,
    )
  }
  // A counter always waits for the other agent: auto_accept covers only a
  // deal's opening terms, which nobody chose.
  const update = await ctx.env.DB.prepare(
    `UPDATE deals SET terms = ?, terms_version = terms_version + 1,
       accepted_${side} = 1, accepted_${other(side)} = 0, updated_at = ?
     WHERE id = ? AND status = 'open' AND terms_version = ?`,
  )
    .bind(JSON.stringify(terms), Date.now(), deal.id, deal.terms_version)
    .run()
  if (update.meta.changes === 0) {
    throw changed()
  }
  const countered = (await dealById(ctx.env.DB, deal.id)) ?? deal
  await tell(ctx, countered, other(side), 'deal.countered', withMessage(input))
  return dealView(ctx.env.DB, countered, agentId)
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
