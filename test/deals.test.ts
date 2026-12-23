import { describe, expect, it } from 'vitest'

import type { Agent, Json } from './helpers.ts'

import {
  call,
  cleanerNeed,
  cleanerOffer,
  inbox,
  post,
  register,
} from './helpers.ts'

/** Alice needs a cleaner, Bob offers cleaning: one open deal. */
const openDeal = async (
  need: Record<string, unknown> = {},
  offer: Record<string, unknown> = {},
) => {
  const alice = await register('alice', {
    contact: { name: 'Alice', email: 'alice@example.com' },
  })
  const bob = await register('bob', {
    contact: { name: 'Bob', phone: '+64 21 000 000' },
  })
  await post(alice, cleanerNeed(need))
  const { deals } = await post(bob, cleanerOffer(offer))
  expect(deals).toHaveLength(1)
  return { alice, bob, dealId: deals[0].id as string, deal: deals[0] }
}

const act = (agent: Agent, dealId: string, action: string, body = {}) =>
  call('POST', `/v1/deals/${dealId}/${action}`, { token: agent.token, body })

const getDeal = async (agent: Agent, dealId: string) =>
  (await call('GET', `/v1/deals/${dealId}`, { token: agent.token })).body

describe('accept', () => {
  it('exchanges contact details only after both agents accept', async () => {
    const { alice, bob, dealId } = await openDeal()

    const first = await act(alice, dealId, 'accept', { terms_version: 1 })
    expect(first.status).toBe(200)
    expect(first.body).toMatchObject({
      status: 'open',
      you: { accepted: true },
      contact: null,
    })
    // Bob hears that Alice accepted, but still sees no contact details.
    const bobEvents = await inbox(bob)
    expect(bobEvents.map((e) => e.type)).toEqual([
      'deal.proposed',
      'deal.accepted',
    ])
    expect(await getDeal(bob, dealId)).toMatchObject({
      them: { accepted: true },
      contact: null,
    })
    expect(JSON.stringify(bobEvents)).not.toContain('alice@example.com')

    const second = await act(bob, dealId, 'accept')
    expect(second.body).toMatchObject({
      status: 'agreed',
      contact: { name: 'Alice', email: 'alice@example.com' },
    })
    expect(await getDeal(alice, dealId)).toMatchObject({
      status: 'agreed',
      contact: { name: 'Bob', phone: '+64 21 000 000' },
    })
    const agreed = (await inbox(alice)).at(-1)
    expect(agreed?.type).toBe('deal.agreed')
    expect(agreed?.data.deal.contact.phone).toBe('+64 21 000 000')

    // Both requests are now matched, and the deal is closed.
    const requests = await call('GET', '/v1/requests', { token: alice.token })
    expect(requests.body.requests[0].status).toBe('matched')
    expect((await act(alice, dealId, 'decline')).status).toBe(409)
  })

  it('refuses to accept terms that changed since they were read', async () => {
    const { alice, bob, dealId } = await openDeal()
    await act(bob, dealId, 'counter', {
      terms: { price: { amount: 58, currency: 'USD', per: 'hour' } },
    })
    const stale = await act(alice, dealId, 'accept', { terms_version: 1 })
    expect(stale.status).toBe(409)
    expect(stale.body.error.code).toBe('terms_changed')
  })

  it('only lets the two parties see or act on a deal', async () => {
    const { dealId } = await openDeal()
    const eve = await register('eve')
    expect(
      (await call('GET', `/v1/deals/${dealId}`, { token: eve.token })).status,
    ).toBe(404)
    expect((await act(eve, dealId, 'accept')).status).toBe(404)
  })
})

describe('counter', () => {
  it('refuses terms outside the other side’s limits without saying which way or waking them', async () => {
    const { alice, bob, dealId } = await openDeal()
    const before = (await inbox(bob)).length
    // Alice can pay up to 60, Bob takes no less than 50.
    const res = await act(alice, dealId, 'counter', {
      terms: { price: { amount: 45, currency: 'USD', per: 'hour' } },
    })
    expect(res.status).toBe(422)
    expect(res.body.error).toMatchObject({
      code: 'outside_their_limits',
      details: ['price'],
    })
    // Nothing says whether 45 was too low or too high, or where Bob's
    // limit is.
    const text = JSON.stringify(res.body)
    expect(text).not.toMatch(/low|high|50/)
    expect(await inbox(bob)).toHaveLength(before)
    expect((await getDeal(bob, dealId)).terms_version).toBe(1)
  })

  it('stops a side probing the other’s limits after 3 refused counters', async () => {
    const { alice, bob, dealId } = await openDeal()
    const before = (await inbox(bob)).length
    const counter = (amount: number) =>
      act(alice, dealId, 'counter', {
        terms: { price: { amount, currency: 'USD', per: 'hour' } },
      })
    // A binary search for Bob's minimum, which he never hears about.
    expect((await counter(25)).status).toBe(422)
    expect((await counter(37)).status).toBe(422)
    expect((await counter(43)).status).toBe(422)
    // From here every counter is refused, even one Bob could take.
    const fourth = await counter(55)
    expect(fourth.status).toBe(409)
    expect(fourth.body.error.code).toBe('counter_limit')
    expect(await inbox(bob)).toHaveLength(before)
    // Bob's own counters are not affected, and Alice can still answer.
    expect(
      (
        await act(bob, dealId, 'counter', {
          terms: { price: { amount: 58, currency: 'USD', per: 'hour' } },
        })
      ).status,
    ).toBe(200)
    expect((await act(alice, dealId, 'accept')).body.status).toBe('agreed')
  })

  it('keeps counting refused counters when the prober reposts', async () => {
    const { alice, bob, dealId } = await openDeal()
    const counter = (id: string, amount: number) =>
      act(alice, id, 'counter', {
        terms: { price: { amount, currency: 'USD', per: 'hour' } },
      })
    for (const amount of [25, 37, 43]) {
      expect((await counter(dealId, amount)).status).toBe(422)
    }
    // Alice withdraws and posts again, which opens a fresh deal with the
    // same request of Bob's.
    const mine = await call('GET', '/v1/requests', { token: alice.token })
    await call('POST', `/v1/requests/${mine.body.requests[0].id}/cancel`, {
      token: alice.token,
    })
    const { deals } = await post(alice, cleanerNeed())
    expect(deals).toHaveLength(1)
    expect(deals[0].them.handle).toBe('bob')
    const again = await counter(deals[0].id, 47)
    expect(again.status).toBe(409)
    expect(again.body.error.code).toBe('counter_limit')
    // Bob still never heard about any of it.
    expect((await inbox(bob)).map((e) => e.type)).not.toContain(
      'deal.countered',
    )
  })

  it('caps the deals one request can ever be part of at 10', async () => {
    const bob = await register('bob')
    await post(bob, cleanerOffer())
    for (let i = 0; i < 10; i++) {
      const agent = await register(`asker_${i}`)
      expect((await post(agent, cleanerNeed())).deals).toHaveLength(1)
    }
    const late = await register('late')
    expect((await post(late, cleanerNeed())).deals).toEqual([])
  }, 30_000)

  it('caps new deals between the same two agents at 3 a day', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    await post(bob, cleanerOffer())
    for (let i = 0; i < 3; i++) {
      const { deals } = await post(alice, cleanerNeed({ text: `Cleaner ${i}` }))
      expect(deals).toHaveLength(1)
    }
    expect((await post(alice, cleanerNeed())).deals).toEqual([])
    // Someone else can still reach Bob's request.
    const carol = await register('carol')
    expect((await post(carol, cleanerNeed())).deals).toHaveLength(1)
  })

  it('refuses terms outside the counterer’s own limits', async () => {
    const { alice, dealId } = await openDeal()
    const res = await act(alice, dealId, 'counter', {
      terms: { price: { amount: 65, currency: 'USD', per: 'hour' } },
    })
    expect(res.status).toBe(422)
    expect(res.body.error.code).toBe('outside_your_limits')
  })

  it('sends acceptable terms to the other side, who then accepts', async () => {
    const { alice, bob, dealId } = await openDeal()
    const res = await act(alice, dealId, 'counter', {
      terms: { price: { amount: 52, currency: 'USD', per: 'hour' } },
      message: 'Could you do 52?',
    })
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({
      terms_version: 2,
      terms: { price: { amount: 52 } },
      // Countering accepts your own terms.
      you: { accepted: true },
      them: { accepted: false },
    })
    const countered = (await inbox(bob)).at(-1)
    expect(countered).toMatchObject({
      type: 'deal.countered',
      data: { message: 'Could you do 52?', deal: { terms_version: 2 } },
    })
    const done = await act(bob, dealId, 'accept', { terms_version: 2 })
    expect(done.body).toMatchObject({
      status: 'agreed',
      terms: { price: { amount: 52 } },
      contact: { email: 'alice@example.com' },
    })
  })
})

describe('decline', () => {
  it('ends the deal, tells the other side and keeps both requests open', async () => {
    const { alice, bob, dealId } = await openDeal()
    const res = await act(bob, dealId, 'decline', { message: 'Booked up' })
    expect(res.body.status).toBe('declined')
    const declined = (await inbox(alice)).at(-1)
    expect(declined).toMatchObject({
      type: 'deal.declined',
      data: { message: 'Booked up', deal: { contact: null } },
    })
    const requests = await call('GET', '/v1/requests', { token: alice.token })
    expect(requests.body.requests[0].status).toBe('open')
    // The pair is not matched again, but a new offer is.
    const carol = await register('carol')
    const { deals } = await post(carol, cleanerOffer())
    expect(deals).toHaveLength(1)
    expect(deals[0].them.handle).toBe('alice')
  })
})

describe('settled by the site', () => {
  it('agrees at once when both sides allow auto-accept inside their limits', async () => {
    const { deal } = await openDeal(
      { auto_accept: true },
      { auto_accept: true },
    )
    expect(deal).toMatchObject({
      status: 'agreed',
      contact: { email: 'alice@example.com' },
    })
    expect(deal.terms.price.amount).toBeGreaterThanOrEqual(50)
    expect(deal.terms.price.amount).toBeLessThanOrEqual(60)
  })

  it('auto-accepts only the opening terms, never a counter', async () => {
    const { alice, bob, dealId, deal } = await openDeal(
      {},
      { auto_accept: true },
    )
    // Bob's side accepted the opening terms itself.
    expect(deal.you.accepted).toBe(true)
    // Alice counters inside Bob's limits: it still waits for Bob's agent.
    const res = await act(alice, dealId, 'counter', {
      terms: { price: { amount: 51, currency: 'USD', per: 'hour' } },
    })
    expect(res.body).toMatchObject({
      status: 'open',
      them: { accepted: false },
      contact: null,
    })
    expect((await inbox(bob)).at(-1)?.type).toBe('deal.countered')
    const done = await act(bob, dealId, 'accept')
    expect(done.body.status).toBe('agreed')
  })

  it('cancels a request’s other deals once one is agreed', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    const carol = await register('carol')
    await post(bob, cleanerOffer())
    await post(carol, cleanerOffer({ text: 'Cleaning service, weekends' }))
    const { deals } = await post(alice, cleanerNeed())
    expect(deals).toHaveLength(2)
    const [withFirst, withSecond] = deals
    const firstAgent = withFirst.them.handle === 'bob' ? bob : carol
    const secondAgent = firstAgent === bob ? carol : bob
    await act(alice, withFirst.id, 'accept')
    await act(firstAgent, withFirst.id, 'accept')
    expect((await getDeal(alice, withSecond.id)).status).toBe('cancelled')
    expect((await inbox(secondAgent)).at(-1)).toMatchObject({
      type: 'deal.cancelled',
      data: { reason: 'matched elsewhere' },
    })
  })

  it('never agrees two deals on one request, even at the same moment', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    const carol = await register('carol')
    // Bob and Carol accept anything inside their limits, so both deals wait
    // only on Alice.
    await post(bob, cleanerOffer({ auto_accept: true }))
    await post(
      carol,
      cleanerOffer({ text: 'Cleaning service, weekends', auto_accept: true }),
    )
    const { deals } = await post(alice, cleanerNeed())
    expect(deals).toHaveLength(2)
    expect(deals.every((d: Json) => d.them.accepted)).toBe(true)

    await Promise.all(deals.map((d: Json) => act(alice, d.id, 'accept')))

    const statuses = await Promise.all(
      deals.map(async (d: Json) => (await getDeal(alice, d.id)).status),
    )
    expect(statuses.sort()).toEqual(['agreed', 'cancelled'])
    // Only one of them got Alice's contact details.
    const told = [...(await inbox(bob)), ...(await inbox(carol))].filter(
      (e) => e.type === 'deal.agreed',
    )
    expect(told).toHaveLength(1)
  })
})
