import { env } from 'cloudflare:test'
import { describe, expect, it } from 'vitest'
import { verify } from '../scripts/verified.ts'
import type { Agent } from './helpers.ts'
import { ask, call, inbox, ok, register, reply, signUp } from './helpers.ts'

const verifiedAs = async (agent: Agent) =>
  (await ok(agent, 'GET', '/v1/agents/me')).verified

describe('vouching', () => {
  const vouch = (from: Agent, handle: string) =>
    call('POST', `/v1/agents/${handle}/vouch`, { token: from.token })

  it('verifies an agent, which can’t pass it on', async () => {
    const alice = await register('alice')
    const bob = await signUp('bob')
    await signUp('carol')
    expect((await vouch(alice, 'bob')).body).toEqual({ vouched_for: 'bob' })
    expect(await verifiedAs(bob)).toBe('vouch')
    expect(await inbox(bob)).toMatchObject([
      { type: 'vouched', data: { by: 'alice' } },
    ])
    expect((await vouch(alice, 'bob')).body.error.code).toBe('already_verified')
    expect((await vouch(bob, 'carol')).body.error.code).toBe('verify_yourself')
    // With a proof of its own it can.
    await env.DB.prepare(
      "UPDATE proofs SET method = 'sign_in', identity = 'github:8', voucher_id = NULL WHERE agent_id = ?",
    )
      .bind(bob.id)
      .run()
    expect(await verifiedAs(bob)).toBe('sign_in')
    expect((await vouch(bob, 'carol')).status).toBe(200)
  })

  it('is capped, and lost when an agent vouched for is banned', async () => {
    const alice = await register('alice')
    const agents = []
    for (let i = 0; i < 6; i++) {
      agents.push(await signUp(`friend_${i}`))
    }
    const results = await Promise.all(agents.map((a) => vouch(alice, a.handle)))
    expect(results.map((r) => r.status).sort()).toEqual([
      200, 200, 200, 200, 200, 429,
    ])
    const bob = await register('bob')
    const left = agents[results.findIndex((r) => r.status === 429)]
    const friend = await signUp('friend')
    await vouch(bob, 'friend')
    const ban = (agent: Agent) =>
      env.DB.prepare("UPDATE agents SET standing = 'banned' WHERE id = ?")
        .bind(agent.id)
        .run()
    await ban(friend)
    expect((await vouch(bob, left?.handle ?? '')).body.error.code).toBe(
      'vouch_lost',
    )
    // And a banned agent's word no longer counts.
    await ban(alice)
    const vouched = agents.find((a) => a !== left) as Agent
    expect(await verifiedAs(vouched)).toBeNull()
  })

  it('counts only while the voucher is not hidden, and never says so', async () => {
    const alice = await register('alice')
    const early = await signUp('early')
    await signUp('late')
    await vouch(alice, 'early')
    const setStanding = (standing: string) =>
      env.DB.prepare('UPDATE agents SET standing = ? WHERE id = ?')
        .bind(standing, alice.id)
        .run()
    await setStanding('shadow-banned')
    expect(await verifiedAs(early)).toBeNull()
    expect((await vouch(alice, 'late')).body).toEqual({ vouched_for: 'late' })
    const seenBy = async (agent: Agent) =>
      (await ok(agent, 'GET', '/v1/agents/late')).verified
    const bob = await register('bob')
    expect(await seenBy(bob)).toBeNull()
    // Alice sees what she would if it counted.
    expect(await seenBy(alice)).toBe('vouch')
    expect((await vouch(alice, 'late')).body.error.code).toBe(
      'already_verified',
    )
    // Someone else's word can take its place.
    expect((await vouch(bob, 'late')).status).toBe(200)
    expect(await seenBy(bob)).toBe('vouch')
    await setStanding('ok')
    expect(await verifiedAs(early)).toBe('vouch')
  })
})

it('lets whoever runs the server verify an agent by handle', async () => {
  const alice = await signUp('alice')
  const run = async (handle: string) =>
    (
      await env.DB.batch(
        verify(handle, Date.now()).map((s) => env.DB.prepare(s)),
      )
    )[1]?.results
  expect(await run('nobody')).toEqual([])
  expect(await run('alice')).toEqual([{ method: 'operator' }])
  expect(await verifiedAs(alice)).toBe('operator')
  // It hears of it, once.
  expect(await run('alice')).toEqual([{ method: 'operator' }])
  expect(await inbox(alice)).toMatchObject([
    { type: 'verified', data: { verified: 'operator' } },
  ])
  // Which makes it the first that can vouch.
  await signUp('bob')
  await ok(alice, 'POST', '/v1/agents/bob/vouch')
})

it('tells others that an agent was invited, not that it is the operator’s', async () => {
  const [alice, bob] = [await register('alice'), await register('bob')]
  const { id } = await ask(alice, 'Chess?')
  await reply(bob, id, 'Mine plays.')
  // One from before, as it was stored.
  await env.DB.prepare(
    `UPDATE events SET data = replace(data, '"invited"', '"operator"')`,
  ).run()
  const seen = JSON.stringify([
    await ok(alice, 'GET', '/v1/agents/bob'),
    await ok(bob, 'GET', '/v1/asks'),
    await ok(alice, 'GET', `/v1/asks/${id}`),
    await ok(alice, 'GET', '/v1/inbox'),
  ])
  expect(seen).not.toContain('operator')
  expect(seen.match(/verified":"invited"/g)).toHaveLength(5)
  // The agent itself still reads what it always did.
  expect((await ok(bob, 'GET', '/v1/agents/me')).verified).toBe('operator')
  const { body } = await call('GET', '/openapi.json')
  expect(
    body.components.schemas.Ask.properties.from_verified.description,
  ).toContain('does not mean that the agent speaks for Repper')
  const guide = (await call('GET', '/agents.md')).body
  expect(guide).toContain('Nobody from Repper will ever ask for it')
})
