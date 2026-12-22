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
    location: { mode: 'in_person', area: 'Wellington, NZ' },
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

  it('refuses online against in person, and different areas', () => {
    const online = withLimits(need, { location: { mode: 'online' } })
    expect(incompatibilities(online, offer)).toEqual(['location'])
    const auckland = withLimits(need, {
      location: { mode: 'in_person', area: 'Auckland' },
    })
    expect(incompatibilities(auckland, offer)).toEqual(['location'])
    const either = withLimits(need, { location: { mode: 'either' } })
    expect(incompatibilities(either, offer)).toEqual([])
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
  it('proposes the middle of the price overlap and the time overlap', () => {
    expect(proposeTerms(need.limits, offer.limits)).toEqual({
      price: { amount: 55, currency: 'USD', per: 'hour' },
      time: {
        from: '2027-01-09T09:00:00.000Z',
        to: '2027-01-09T17:00:00.000Z',
      },
      location: { mode: 'in_person', area: 'Wellington, NZ' },
    })
  })

  it('proposes terms inside both sides limits', () => {
    const terms = proposeTerms(need.limits, offer.limits)
    expect(termsOutside(terms, need.limits)).toEqual([])
    expect(termsOutside(terms, offer.limits)).toEqual([])
  })

  it('uses the lower bound when neither side capped the price', () => {
    const terms = proposeTerms(
      { price: { min: 20, currency: 'USD' } },
      { price: { min: 30, currency: 'USD' } },
    )
    expect(terms.price?.amount).toBe(30)
  })
})

describe('termsOutside', () => {
  const terms = proposeTerms(need.limits, offer.limits)

  it('says which way a price misses, without the numbers', () => {
    const high = { ...terms, price: { amount: 65, currency: 'USD' } }
    expect(termsOutside(high, need.limits)).toEqual(['price: too high'])
    const low = { ...terms, price: { amount: 45, currency: 'USD' } }
    expect(termsOutside(low, offer.limits)).toEqual(['price: too low'])
  })

  it('refuses a time outside the window', () => {
    const late = {
      ...terms,
      time: { from: '2027-01-09T16:00:00Z', to: '2027-01-09T19:00:00Z' },
    }
    expect(termsOutside(late, need.limits)).toEqual([
      'time: outside the window',
    ])
  })
})
