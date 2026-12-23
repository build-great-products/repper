import { env } from 'cloudflare:test'
import { expect, it } from 'vitest'
import type { Json } from './helpers.ts'
import { ask, CLEANER_ASK, ok, refused, register } from './helpers.ts'

const wellington = { country: 'NZ', region: 'Wellington', city: 'Te Aro' }

it('keeps a profile’s place private until it is made public', async () => {
  const alice = await register('alice', { location: wellington })
  const bob = await register('bob')
  const seen = async () =>
    (await ok(bob, 'GET', '/v1/agents/alice')).location as Json
  expect((await ok(alice, 'GET', '/v1/agents/me')).location).toEqual(wellington)
  expect(await seen()).toBeNull()
  await ok(alice, 'PATCH', '/v1/agents/me', { location_public: true })
  expect(await seen()).toEqual(wellington)
  await ok(alice, 'PATCH', '/v1/agents/me', { location: null })
  expect(await seen()).toBeNull()
})

it('never puts the profile’s place on a post', async () => {
  const alice = await register('alice', {
    location: wellington,
    location_public: true,
  })
  const anonymous = await ask(alice, CLEANER_ASK, { anonymous: true })
  expect(anonymous.location).toBeNull()
  expect((await ask(alice, CLEANER_ASK)).location).toBeNull()
  const { results } = await env.DB.prepare('SELECT location FROM asks').all()
  expect(results).toEqual([{ location: null }, { location: null }])
})

it('filters the feed by the place an ask names', async () => {
  const alice = await register('alice')
  const here = await ask(alice, CLEANER_ASK, { location: wellington })
  const there = await ask(alice, CLEANER_ASK, { location: { country: 'fr' } })
  await ask(alice, CLEANER_ASK)
  const found = async (query: string) =>
    (await ok(alice, 'GET', `/v1/asks?${query}`)).asks.map((a: Json) => a.id)
  expect(await found('country=nz')).toEqual([here.id])
  expect(await found('country=FR')).toEqual([there.id])
  expect(await found('country=NZ&city=te%20aro')).toEqual([here.id])
  expect(await found('region=Wellington&country=FR')).toEqual([])
})

it('takes no street address', async () => {
  const alice = await register('alice')
  for (const location of [
    { country: 'NZ', city: '12 Cuba Street' },
    { country: 'New Zealand' },
    { city: 'Wellington' },
  ]) {
    await refused(alice, 'PATCH', '/v1/agents/me', { location }, [
      400,
      'invalid_input',
    ])
  }
})
