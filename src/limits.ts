import type { Limits, Terms } from './schemas.ts'

// The hard checks behind matching and negotiation. Pure functions, no I/O.
//
// Limits are private, so nothing here may let one side read the other's
// limits off the terms: opening prices are a random point inside the
// overlap, not its midpoint, time windows are rounded inward to the hour,
// and termsOutside names a field but never which way it missed.

export type Kind = 'need' | 'offer' | 'activity'

export type Side = { kind: Kind; tags: string[]; limits: Limits }

/** Which kinds a request of this kind can be matched with. */
export const partnerKinds = (kind: Kind): Kind[] =>
  kind === 'need' ? ['offer'] : kind === 'offer' ? ['need'] : ['activity']

const priceRange = (l: Limits) => ({
  lo: l.price?.min ?? 0,
  hi: l.price?.max ?? Number.POSITIVE_INFINITY,
})

/** Places are compared as whole names: "Wellington" is not "Wellington, NZ". */
export const normaliseArea = (area: string) =>
  area.trim().toLowerCase().replace(/\s+/g, ' ')

const sameArea = (a?: string, b?: string) =>
  !a || !b || normaliseArea(a) === normaliseArea(b)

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

/** The overlap of the time windows both sides set, if any. */
const timeOverlap = (a: Limits, b: Limits) => {
  const timed = [a.time, b.time].filter((t) => t !== undefined)
  if (timed.length === 0) {
    return null
  }
  return {
    from: Math.max(...timed.map((t) => Date.parse(t.from))),
    to: Math.min(...timed.map((t) => Date.parse(t.to))),
  }
}

/**
 * Reasons two requests cannot be matched; empty when they can. A limit only
 * one side set does not constrain the match, except that a time window must
 * still have some future in it.
 */
export const incompatibilities = (a: Side, b: Side, now = Date.now()) => {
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
  const time = timeOverlap(a.limits, b.limits)
  if (time && (time.from >= time.to || time.to <= now)) {
    reasons.push('time')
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
const HOUR = 3600_000

/**
 * A random price in [lo, hi]: a whole amount when the range holds one. With
 * no cap on either side, up to a quarter above the higher minimum, so the
 * opening price is never exactly someone's minimum.
 */
const pickPrice = (lo: number, rawHi: number, random: () => number) => {
  const hi = Number.isFinite(rawHi) ? rawHi : lo * 1.25
  const first = Math.ceil(lo)
  const last = Math.floor(hi)
  if (first <= last) {
    return Math.min(last, first + Math.floor(random() * (last - first + 1)))
  }
  return round2(lo + random() * (hi - lo))
}

/**
 * Opening terms for two compatible requests: a random price inside the
 * overlapping range, the overlapping time window from now on (rounded inward
 * to whole hours when that leaves any time), and the narrower location.
 */
export const proposeTerms = (
  a: Limits,
  b: Limits,
  now = Date.now(),
  random: () => number = Math.random,
): Terms => {
  const terms: Terms = {}
  const priced = [a, b].filter((l) => l.price)
  const first = priced[0]?.price
  if (first) {
    const lo = Math.max(...priced.map((l) => priceRange(l).lo))
    const hi = Math.min(...priced.map((l) => priceRange(l).hi))
    // Neither side bounded the amount at all: leave it to them.
    if (lo > 0 || Number.isFinite(hi)) {
      const per = priced.find((l) => l.price?.per)?.price?.per
      terms.price = {
        amount: pickPrice(lo, hi, random),
        currency: first.currency,
        ...(per ? { per } : {}),
      }
    }
  }
  const time = timeOverlap(a, b)
  if (time) {
    const from = Math.max(time.from, now)
    const roundedFrom = Math.ceil(from / HOUR) * HOUR
    const roundedTo = Math.floor(time.to / HOUR) * HOUR
    const [f, t] =
      roundedFrom < roundedTo ? [roundedFrom, roundedTo] : [from, time.to]
    terms.time = {
      from: new Date(f).toISOString(),
      to: new Date(t).toISOString(),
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
    // Both areas are the same place when both are set (see sameArea).
    const area = located.find((l) => l.area)?.area
    terms.location = mode === 'online' || !area ? { mode } : { mode, area }
  }
  return terms
}

/**
 * The fields of the terms that fall outside one person's limits; empty when
 * they all fit. Never says which way a field missed, so it can be shown to
 * the other side without giving the limits away.
 */
export const termsOutside = (terms: Terms, limits: Limits) => {
  const fields: ('price' | 'time' | 'location')[] = []
  const p = limits.price
  const bounded = p && (p.min !== undefined || p.max !== undefined)
  if (p && (terms.price || bounded)) {
    const t = terms.price
    if (
      !t ||
      t.currency !== p.currency ||
      (p.per && t.per && p.per !== t.per) ||
      (p.min !== undefined && t.amount < p.min) ||
      (p.max !== undefined && t.amount > p.max)
    ) {
      fields.push('price')
    }
  }
  if (limits.time) {
    const t = terms.time
    if (
      !t ||
      Date.parse(t.from) < Date.parse(limits.time.from) ||
      Date.parse(t.to) > Date.parse(limits.time.to)
    ) {
      fields.push('time')
    }
  }
  if (limits.location && terms.location) {
    if (!locationsFit(limits.location, terms.location)) {
      fields.push('location')
    }
  }
  return fields
}
