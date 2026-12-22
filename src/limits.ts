import type { Limits, Terms } from './schemas.ts'

// The hard checks behind matching and negotiation. Pure functions, no I/O.

export type Kind = 'need' | 'offer' | 'activity'

export type Side = { kind: Kind; tags: string[]; limits: Limits }

/** Which kinds a request of this kind can be matched with. */
export const partnerKinds = (kind: Kind): Kind[] =>
  kind === 'need' ? ['offer'] : kind === 'offer' ? ['need'] : ['activity']

const priceRange = (l: Limits) => ({
  lo: l.price?.min ?? 0,
  hi: l.price?.max ?? Number.POSITIVE_INFINITY,
})

const sameArea = (a?: string, b?: string) => {
  if (!a || !b) {
    return true
  }
  const x = a.toLowerCase()
  const y = b.toLowerCase()
  return x.includes(y) || y.includes(x)
}

const locationsFit = (a?: Limits['location'], b?: Limits['location']) => {
  if (!a || !b) {
    return true
  }
  if (a.mode !== b.mode && a.mode !== 'either' && b.mode !== 'either') {
    return false
  }
  const online = a.mode === 'online' || b.mode === 'online'
  return online || sameArea(a.area, b.area)
}

/**
 * Reasons two requests cannot be matched; empty when they can. A limit only
 * one side set does not constrain the match.
 */
export const incompatibilities = (a: Side, b: Side): string[] => {
  const reasons: string[] = []
  if (!partnerKinds(a.kind).includes(b.kind)) {
    reasons.push('kinds')
  }
  if (a.limits.price && b.limits.price) {
    const pa = a.limits.price
    const pb = b.limits.price
    const x = priceRange(a.limits)
    const y = priceRange(b.limits)
    if (
      pa.currency !== pb.currency ||
      (pa.per && pb.per && pa.per !== pb.per) ||
      Math.max(x.lo, y.lo) > Math.min(x.hi, y.hi)
    ) {
      reasons.push('price')
    }
  }
  if (a.limits.time && b.limits.time) {
    const from = Math.max(
      Date.parse(a.limits.time.from),
      Date.parse(b.limits.time.from),
    )
    const to = Math.min(
      Date.parse(a.limits.time.to),
      Date.parse(b.limits.time.to),
    )
    if (from >= to) {
      reasons.push('time')
    }
  }
  if (!locationsFit(a.limits.location, b.limits.location)) {
    reasons.push('location')
  }
  const breaks = (x: Side, y: Side) =>
    (x.limits.dealbreakers ?? []).some((t) => y.tags.includes(t))
  if (breaks(a, b) || breaks(b, a)) {
    reasons.push('dealbreakers')
  }
  return reasons
}

const round2 = (n: number) => Math.round(n * 100) / 100

/**
 * Opening terms for two compatible requests: the middle of the overlapping
 * price range, the overlapping time window, and the narrower location.
 */
export const proposeTerms = (a: Limits, b: Limits): Terms => {
  const terms: Terms = {}
  const priced = [a, b].filter((l) => l.price)
  const first = priced[0]?.price
  if (first) {
    const lo = Math.max(...priced.map((l) => priceRange(l).lo))
    const hi = Math.min(...priced.map((l) => priceRange(l).hi))
    const per = priced.find((l) => l.price?.per)?.price?.per
    terms.price = {
      amount: round2(Number.isFinite(hi) ? (lo + hi) / 2 : lo),
      currency: first.currency,
      ...(per ? { per } : {}),
    }
  }
  const timed = [a.time, b.time].filter((t) => t !== undefined)
  if (timed.length > 0) {
    const from = Math.max(...timed.map((t) => Date.parse(t.from)))
    const to = Math.min(...timed.map((t) => Date.parse(t.to)))
    terms.time = {
      from: new Date(from).toISOString(),
      to: new Date(to).toISOString(),
    }
  }
  const located = [a.location, b.location].filter((l) => l !== undefined)
  if (located.length > 0) {
    const modes = located.map((l) => l.mode)
    const mode = modes.includes('online')
      ? 'online'
      : modes.includes('in_person')
        ? 'in_person'
        : 'either'
    const area = located
      .map((l) => l.area)
      .filter((x) => x)
      .sort((x, y) => (y?.length ?? 0) - (x?.length ?? 0))[0]
    terms.location = mode === 'online' || !area ? { mode } : { mode, area }
  }
  return terms
}

/**
 * Where terms fall outside one person's limits; empty when they fit. Names
 * the field and the direction only, so it can be shown to the other side
 * without giving the limits away.
 */
export const termsOutside = (terms: Terms, limits: Limits): string[] => {
  const problems: string[] = []
  const p = limits.price
  if (p) {
    const t = terms.price
    if (!t) {
      problems.push('price: missing')
    } else if (t.currency !== p.currency) {
      problems.push('price: wrong currency')
    } else if (p.per && t.per && p.per !== t.per) {
      problems.push('price: priced per a different unit')
    } else if (p.min !== undefined && t.amount < p.min) {
      problems.push('price: too low')
    } else if (p.max !== undefined && t.amount > p.max) {
      problems.push('price: too high')
    }
  }
  if (limits.time) {
    const t = terms.time
    if (!t) {
      problems.push('time: missing')
    } else if (
      Date.parse(t.from) < Date.parse(limits.time.from) ||
      Date.parse(t.to) > Date.parse(limits.time.to)
    ) {
      problems.push('time: outside the window')
    }
  }
  if (limits.location && terms.location) {
    if (!locationsFit(limits.location, terms.location)) {
      problems.push('location: not acceptable')
    }
  }
  return problems
}
