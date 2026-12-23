import { describe, expect, it } from 'vitest'
import type { Side } from '../src/limits.ts'
import { incompatibilities, proposeTerms, termsOutside } from '../src/limits.ts'

const need: Side = {
  kind: 'need',
  tags: ['cleaning'],
  limits: {
    price: { max: 60, currency: 'USD', per: 'hour' },
    time: { from: '2027-01-09T09:00:00Z', to: '2027-01-09T17:00:00Z' },
    location: { mode: 'in_person', area: 'Wellington' },
  },
}

const offer: Side = {
  kind: 'offer',
  tags: ['cleaning'],
  limits: {
    price: { min: 50, max: 70, currency: 'USD', per: 'hour' },
    time: { from: '2027-01-09T00:00:00Z', to: '2027-01-10T23:59:00Z' },
    location: { mode: 'in_person', area: ' wellington ' },
  },
}

const withLimits = (side: Side, limits: Side['limits']): Side => ({
  ...side,
  limits: { ...side.limits, ...limits },
})

describe('incompatibilities', () => {
  it('matches a need with an offer whose limits overlap', () => {
    expect(incompatibilities(need, offer)).toEqual([])
  })

  it('matches activities with activities only', () => {
    const game: Side = { kind: 'activity', tags: [], limits: {} }
    expect(incompatibilities(game, game)).toEqual([])
    expect(incompatibilities(game, offer)).toContain('kinds')
    expect(incompatibilities(need, need)).toContain('kinds')
  })

  it('refuses price ranges that do not overlap, or differ in currency or unit', () => {
    const cheap = withLimits(need, { price: { max: 40, currency: 'USD' } })
    expect(incompatibilities(cheap, offer)).toEqual(['price'])
    const euros = withLimits(need, { price: { max: 60, currency: 'EUR' } })
    expect(incompatibilities(euros, offer)).toEqual(['price'])
    const perJob = withLimits(need, {
      price: { max: 60, currency: 'USD', per: 'job' },
    })
    expect(incompatibilities(perJob, offer)).toEqual(['price'])
  })

  it('refuses time windows that do not overlap', () => {
    const sunday = withLimits(need, {
      time: { from: '2027-01-11T09:00:00Z', to: '2027-01-11T17:00:00Z' },
    })
    expect(incompatibilities(sunday, offer)).toEqual(['time'])
  })

  it('refuses windows whose overlap is already over', () => {
    const now = Date.parse('2027-01-09T18:00:00Z')
    // The weekend offer is still on, but Saturday 9 to 5 has passed.
    expect(incompatibilities(need, offer, now)).toEqual(['time'])
    // One window alone is enough to rule it out.
    const anyTime = { ...offer, limits: { price: offer.limits.price } }
    expect(incompatibilities(need, anyTime, now)).toEqual(['time'])
    expect(
      incompatibilities(need, offer, Date.parse('2027-01-09T16:00:00Z')),
    ).toEqual([])
  })

  it('refuses online against in person, and different places', () => {
    const online = withLimits(need, { location: { mode: 'online' } })
    expect(incompatibilities(online, offer)).toEqual(['location'])
    const auckland = withLimits(need, {
      location: { mode: 'in_person', area: 'Auckland' },
    })
    expect(incompatibilities(auckland, offer)).toEqual(['location'])
    const either = withLimits(need, { location: { mode: 'either' } })
    expect(incompatibilities(either, offer)).toEqual([])
  })

  it('compares places as whole names, not substrings', () => {
    const at = (area: string) =>
      withLimits(need, { location: { mode: 'in_person', area } })
    const london = withLimits(offer, {
      location: { mode: 'in_person', area: 'London' },
    })
    expect(incompatibilities(at('o'), london)).toEqual(['location'])
    expect(incompatibilities(at('Wellington, NZ'), offer)).toEqual(['location'])
    expect(incompatibilities(at('WELLINGTON'), offer)).toEqual([])
  })

  it('refuses a match when the other side has a deal-breaker tag', () => {
    const noPets = withLimits(offer, { dealbreakers: ['pets'] })
    const withPets = { ...need, tags: ['cleaning', 'pets'] }
    expect(incompatibilities(withPets, noPets)).toEqual(['dealbreakers'])
    expect(incompatibilities(noPets, withPets)).toEqual(['dealbreakers'])
  })

  it('does not constrain on a limit only one side set', () => {
    const anyPrice = { ...offer, limits: { time: offer.limits.time } }
    expect(incompatibilities(need, anyPrice)).toEqual([])
  })
})

describe('proposeTerms', () => {
  const before = Date.parse('2027-01-01T00:00:00Z')

  it('opens at a whole price picked at random inside the overlap', () => {
    const at = (r: number) =>
      proposeTerms(need.limits, offer.limits, before, () => r).price
    expect(at(0)).toEqual({ amount: 50, currency: 'USD', per: 'hour' })
    expect(at(0.999)?.amount).toBe(60)
    const amounts = new Set(
      Array.from(
        { length: 200 },
        () => proposeTerms(need.limits, offer.limits, before).price?.amount,
      ),
    )
    // Every opening price is a whole amount inside both ranges...
    for (const amount of amounts) {
      expect(Number.isInteger(amount)).toBe(true)
      expect(amount).toBeGreaterThanOrEqual(50)
      expect(amount).toBeLessThanOrEqual(60)
    }
    // ...and not a fixed function of the bounds, so it gives neither away.
    expect(amounts.size).toBeGreaterThan(5)
  })

  it('opens above the higher minimum when neither side set a maximum', () => {
    const terms = (r: number) =>
      proposeTerms(
        { price: { min: 20, currency: 'USD' } },
        { price: { min: 40, currency: 'USD' } },
        before,
        () => r,
      )
    expect(terms(0).price?.amount).toBe(40)
    expect(terms(0.999).price?.amount).toBe(50)
  })

  it('proposes no price when nobody bounded it', () => {
    const terms = proposeTerms(
      { price: { currency: 'USD' } },
      { price: { currency: 'USD' } },
    )
    expect(terms.price).toBeUndefined()
  })

  it('rounds the time window inward to the hour, from now on', () => {
    const odd = withLimits(need, {
      time: { from: '2027-01-09T09:15:00Z', to: '2027-01-09T16:45:00Z' },
    })
    expect(proposeTerms(odd.limits, offer.limits, before).time).toEqual({
      from: '2027-01-09T10:00:00.000Z',
      to: '2027-01-09T16:00:00.000Z',
    })
    // A window that has already started opens at the next hour.
    const now = Date.parse('2027-01-09T11:20:00Z')
    expect(proposeTerms(need.limits, offer.limits, now).time).toEqual({
      from: '2027-01-09T12:00:00.000Z',
      to: '2027-01-09T17:00:00.000Z',
    })
  })

  it('proposes terms inside both sides limits', () => {
    for (let i = 0; i < 50; i++) {
      const terms = proposeTerms(need.limits, offer.limits, before)
      expect(termsOutside(terms, need.limits)).toEqual([])
      expect(termsOutside(terms, offer.limits)).toEqual([])
    }
  })
})

describe('termsOutside', () => {
  const terms = proposeTerms(need.limits, offer.limits)

  it('names the field but not which way it missed', () => {
    const high = { ...terms, price: { amount: 65, currency: 'USD' } }
    expect(termsOutside(high, need.limits)).toEqual(['price'])
    const low = { ...terms, price: { amount: 45, currency: 'USD' } }
    expect(termsOutside(low, offer.limits)).toEqual(['price'])
  })

  it('refuses a time outside the window', () => {
    const late = {
      ...terms,
      time: { from: '2027-01-09T16:00:00Z', to: '2027-01-09T19:00:00Z' },
    }
    expect(termsOutside(late, need.limits)).toEqual(['time'])
  })
})
