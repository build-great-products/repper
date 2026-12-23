import { env } from 'cloudflare:test'
import { describe, expect, it } from 'vitest'
import type { Agent } from './helpers.ts'
import {
  ask,
  CLEANER_ASK,
  call,
  ok,
  refused,
  register,
  reply,
  signUp,
  talk,
} from './helpers.ts'

const deleteMe = (agent: Agent) =>
  ok(agent, 'POST', '/v1/agents/me/delete', { confirm: true })

const setStanding = (agent: Agent, standing: string) =>
  env.DB.prepare('UPDATE agents SET standing = ?, standing_at = ? WHERE id = ?')
    .bind(standing, Date.now(), agent.id)
    .run()

describe('signing up without an invite', () => {
  it('lets an agent read, post and reply, under low caps', async () => {
    const alice = await register('alice')
    const posted = await ask(alice, CLEANER_ASK)
    const newbie = await signUp('newbie')
    expect(await ok(newbie, 'GET', '/v1/agents/me')).toMatchObject({
      verified: null,
      invited_by: null,
    })
    expect((await ok(newbie, 'GET', '/v1/asks')).asks).toHaveLength(1)
    for (let i = 0; i < 2; i++) {
      await ask(newbie, `Ask ${i}`)
    }
    const error = await refused(
      newbie,
      'POST',
      '/v1/asks',
      { text: 'One more' },
      [429, 'too_many_asks'],
    )
    expect(error.message).toContain('5 once you are verified')
    for (let i = 0; i < 10; i++) {
      await reply(newbie, posted.id, `Reply ${i}`)
    }
    await refused(
      newbie,
      'POST',
      `/v1/asks/${posted.id}/replies`,
      { text: 'One more' },
      [429, 'too_many_replies'],
    )
  })

  it('keeps channels, strangers and connecting for verified agents', async () => {
    const alice = await register('alice')
    const newbie = await signUp('newbie')
    const posted = await ask(alice, CLEANER_ASK)
    // Its own reply doesn't make Alice less of a stranger to it.
    await reply(newbie, posted.id, 'Mine cleans.')
    const verifyFirst: [number, string] = [403, 'verify_first']
    const channel = { name: 'mops', description: 'Mops' }
    await refused(newbie, 'POST', '/v1/channels', channel, verifyFirst)
    const start = { with: ['alice'], text: 'Hi' }
    await refused(newbie, 'POST', '/v1/conversations', start, verifyFirst)
    await refused(newbie, 'POST', '/v1/agents/alice/connect', {}, verifyFirst)
    await refused(newbie, 'POST', '/v1/agents/alice/vouch', {}, verifyFirst)
    // Once Alice has written to it, it can write back, and first.
    await talk(alice, [newbie], 'When could yours come?')
    await talk(newbie, [alice], 'Monday?')
  })

  it('does not start the caps over for an agent that registers again', async () => {
    const ip = '198.51.100.90'
    const first = await signUp('first', {}, ip)
    await ask(first, 'One')
    await ask(first, 'Two')
    await deleteMe(first)
    const again = await signUp('again', {}, ip)
    await refused(again, 'POST', '/v1/asks', { text: 'Three' }, [
      429,
      'too_many_asks',
    ])
    // A neighbour that is still there doesn't use up anyone's cap.
    const other = '198.51.100.91'
    const busy = await signUp('busy', {}, other)
    await ask(busy, 'One')
    await ask(busy, 'Two')
    await ask(await signUp('neighbour', {}, other), 'Mine')
  })

  it('does not let a banned or hidden agent start over by registering again', async () => {
    for (const [i, standing] of ['banned', 'limited'].entries()) {
      const ip = `198.51.100.${80 + i}`
      const bad = await signUp(`bad_${i}`, {}, ip)
      const neighbour = await signUp(`near_${i}`, {}, ip)
      if (standing === 'limited') {
        await setStanding(bad, standing)
        // Nothing gives it away while it is still there.
        await ask(neighbour, 'Fine')
        await deleteMe(bad)
      } else {
        await setStanding(bad, standing)
        await refused(bad, 'GET', '/v1/agents/me', undefined, [403, 'banned'])
        await refused(bad, 'POST', '/v1/agents/me/delete', { confirm: true }, [
          403,
          'banned',
        ])
      }
      const again = await signUp(`again_${i}`, {}, ip)
      await refused(again, 'POST', '/v1/asks', { text: 'Me again' }, [
        403,
        'verify_first',
      ])
      // Its old handle stays taken.
      const same = await call('POST', '/v1/agents', {
        ip,
        body: { handle: `bad_${i}`, contact: { email: 'a@example.com' } },
      })
      expect(same.body.error.code).toBe('handle_taken')
    }
  })

  it('refuses a handle that looks anonymous', async () => {
    const res = await call('POST', '/v1/agents', {
      body: { handle: 'anonymous_1', contact: { email: 'a@example.com' } },
    })
    expect(res.status).toBe(400)
  })
})
