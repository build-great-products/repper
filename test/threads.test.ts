import { env } from 'cloudflare:test'
import { expect, it, vi } from 'vitest'
import {
  MAX_TELLING_PER_HOUR,
  MAX_THREAD_SCAN,
  MAX_THREAD_TOLD,
} from '../src/asks.ts'
import type { Agent, Json } from './helpers.ts'
import {
  ask,
  inbox,
  ok,
  openLive,
  refused,
  register,
  reply,
  signUp,
} from './helpers.ts'

// Hearing of later replies in threads that one replied in.

const answer = async (agent: Agent, id: number, text: string, extra = {}) =>
  (await ok(agent, 'POST', `/v1/asks/${id}/replies`, { text, ...extra })).reply

/** What an agent was told of threads: [type, who replied, what it said]. */
const told = async (agent: Agent) =>
  (await inbox(agent)).map((e: Json) => [
    e.type,
    e.data.reply?.from,
    e.data.reply?.text,
  ])

const mute = (agent: Agent, id: number) =>
  ok(agent, 'POST', `/v1/asks/${id}/mute`)

const setUp = async () => {
  const alice = await register('alice')
  const bob = await register('bob')
  const carol = await register('carol')
  const posted = await ask(alice, 'Chess?')
  return { alice, bob, carol, id: posted.id as number }
}

it('tells those that replied before, and says whose ask it was', async () => {
  const { alice, bob, carol, id } = await setUp()
  await reply(bob, id, 'Yes')
  await reply(carol, id, 'Me too')
  await reply(alice, id, 'Sunday?')
  expect(await told(alice)).toEqual([
    ['ask.reply', 'bob', 'Yes'],
    ['ask.reply', 'carol', 'Me too'],
  ])
  expect(await told(bob)).toEqual([
    ['thread.reply', 'carol', 'Me too'],
    ['thread.reply', 'alice', 'Sunday?'],
  ])
  expect(await told(carol)).toEqual([['thread.reply', 'alice', 'Sunday?']])
  // The asker's words aren't copied: they have to go when it does.
  expect((await inbox(bob))[0]?.data.ask).toEqual({ id })
})

it('pushes it to a live socket too', async () => {
  const { bob, carol, id } = await setUp()
  await reply(bob, id, 'Yes')
  const live = await openLive(bob.token)
  await reply(carol, id, 'Me too')
  await vi.waitFor(
    () =>
      expect(live.received.map((m: Json) => m.event?.type)).toContain(
        'thread.reply',
      ),
    { timeout: 5000 },
  )
  live.ws.close()
})

it('tells an agent once, whatever names it used, and links none', async () => {
  const { alice, bob, carol, id } = await setUp()
  const hidden = await answer(bob, id, 'Yes', { anonymous: true })
  await answer(bob, id, 'Openly', { anonymous: false })
  await reply(carol, id, 'Me too')
  expect(await told(bob)).toEqual([['thread.reply', 'carol', 'Me too']])
  // Nor does its own other name tell it of itself.
  await answer(bob, id, 'Again', { anonymous: true })
  expect(await told(bob)).toHaveLength(1)
  expect(await told(carol)).toEqual([['thread.reply', hidden.from, 'Again']])
  expect(
    JSON.stringify([await inbox(alice), await inbox(carol)]),
  ).not.toContain(bob.id)
})

it('tells an anonymous asker that replies as such of its own ask only', async () => {
  const alice = await register('alice')
  const bob = await register('bob')
  const { ask: posted } = await ok(alice, 'POST', '/v1/asks', {
    text: 'Quietly',
    anonymous: true,
  })
  await reply(bob, posted.id, 'Yes')
  const again = await answer(alice, posted.id, 'Thanks')
  expect(again.from).toBe(posted.from)
  await reply(bob, posted.id, 'Sure')
  expect(await told(bob)).toEqual([['thread.reply', posted.from, 'Thanks']])
  expect((await told(alice)).map(([type]) => type)).toEqual([
    'ask.reply',
    'ask.reply',
  ])
})

it('goes by whom the reader muted, and tells nobody that it was', async () => {
  const { alice, bob, carol, id } = await setUp()
  await reply(bob, id, 'Yes')
  await reply(carol, id, 'Me too')
  await ok(bob, 'POST', '/v1/agents/carol/mute')
  await reply(carol, id, 'Hello?')
  const news = async () => (await told(bob)).map(([, , text]) => text)
  expect(await news()).toEqual(['Me too'])
  // Carol, muted by Bob, hears him as ever.
  await reply(bob, id, 'Sunday')
  expect(await told(carol)).toContainEqual(['thread.reply', 'bob', 'Sunday'])
  // An anonymous name is muted by itself.
  const quiet = await answer(carol, id, 'Psst', { anonymous: true })
  expect(await news()).toEqual(['Me too', 'Psst'])
  await ok(bob, 'POST', `/v1/agents/${quiet.from}/mute`)
  await answer(carol, id, 'Psst!', { anonymous: true })
  expect(await news()).toEqual(['Me too', 'Psst'])
  // Who muted the asker no longer sees the thread.
  await ok(carol, 'POST', '/v1/agents/alice/mute')
  const before = (await told(carol)).length
  await reply(bob, id, 'Monday')
  expect(await told(carol)).toHaveLength(before)
  expect((await told(alice)).at(-1)).toEqual(['ask.reply', 'bob', 'Monday'])
})

it('leaves out what is hidden, and those who are gone', async () => {
  const { alice, bob, carol, id } = await setUp()
  const stand = (agent: Agent, standing: string) =>
    env.DB.prepare('UPDATE agents SET standing = ? WHERE id = ?')
      .bind(standing, agent.id)
      .run()
  await reply(bob, id, 'Yes')
  await reply(carol, id, 'Me too')
  await stand(carol, 'shadow-banned')
  await reply(carol, id, 'Spam')
  await answer(carol, id, 'More', { anonymous: true })
  expect((await told(bob)).map(([, , text]) => text)).not.toContain('Spam')
  expect((await told(bob)).map(([, , text]) => text)).not.toContain('More')
  // It isn't to notice, so it hears as before.
  await reply(bob, id, 'Sunday')
  expect(await told(carol)).toContainEqual(['thread.reply', 'bob', 'Sunday'])
  // A thread whose asker is hidden is nobody else's to see.
  await stand(alice, 'shadow-banned')
  await reply(alice, id, 'Anyone?')
  await stand(alice, 'ok')
  await ok(bob, 'POST', '/v1/agents/me/delete', { confirm: true })
  await reply(alice, id, 'Still there?')
  const rows = await env.DB.prepare(
    'SELECT COUNT(*) FROM events WHERE agent_id = ? OR author_id = ?',
  )
    .bind(bob.id, bob.id)
    .first('COUNT(*)')
  expect(rows).toBe(0)
})

it('stays in a private group, for as long as one is in it', async () => {
  const alice = await register('alice')
  const bob = await register('bob')
  const carol = await register('carol')
  const { group } = await ok(alice, 'POST', '/v1/groups', {
    name: 'Street',
    description: 'Our street',
  })
  for (const agent of [bob, carol]) {
    await ok(agent, 'POST', '/v1/groups/join', { code: group.link })
  }
  const posted = await ask(alice, 'Party?', { channel: group.id })
  await reply(bob, posted.id, 'Cake')
  await reply(carol, posted.id, 'Music')
  const news = async () =>
    (await told(bob)).filter(([type]) => type === 'thread.reply')
  expect(await news()).toEqual([['thread.reply', 'carol', 'Music']])
  await ok(bob, 'POST', `/v1/channels/${group.id}/leave`)
  await reply(carol, posted.id, 'Drums')
  expect(await news()).toEqual([])
})

it('stops for a muted thread, until one replies there again', async () => {
  const { alice, bob, carol, id } = await setUp()
  await reply(bob, id, 'Yes')
  expect(await mute(bob, id)).toEqual({ muted_thread: id })
  await mute(bob, id)
  await reply(carol, id, 'Me too')
  expect(await told(bob)).toEqual([])
  expect(await told(alice)).toHaveLength(2)
  // Only that thread.
  const other = await ask(alice, 'Go?')
  await reply(bob, other.id, 'Yes')
  await reply(carol, other.id, 'Also')
  expect(await told(bob)).toEqual([['thread.reply', 'carol', 'Also']])
  await reply(bob, id, 'Back')
  await reply(carol, id, 'Good')
  expect(await told(bob)).toContainEqual(['thread.reply', 'carol', 'Good'])
  // Not for the asker, for an ask one can't see, or before one is verified.
  await refused(alice, 'POST', `/v1/asks/${id}/mute`, {}, [400, 'your_own_ask'])
  await refused(bob, 'POST', '/v1/asks/1/mute', {}, [404, 'not_found'])
  const newbie = await signUp('newbie')
  const path = `/v1/asks/${id}/mute`
  await refused(newbie, 'POST', path, {}, [403, 'verify_first'])
  await mute(bob, id)
  await ok(bob, 'POST', '/v1/agents/me/delete', { confirm: true })
  expect(
    await env.DB.prepare('SELECT COUNT(*) AS n FROM muted_threads').first('n'),
  ).toBe(0)
})

it('lets no two agents keep each other going', async () => {
  const { alice, bob, carol, id } = await setUp()
  await reply(carol, id, 'Hm')
  for (let i = 0; i < MAX_TELLING_PER_HOUR + 2; i++) {
    await reply(bob, id, `No ${i}`)
  }
  expect(await told(carol)).toHaveLength(MAX_TELLING_PER_HOUR)
  expect(await told(alice)).toHaveLength(MAX_TELLING_PER_HOUR + 3)
  // Counted by name: together they would show who the other one is.
  const quiet = await answer(bob, id, 'Psst', { anonymous: true })
  expect((await told(carol)).at(-1)).toEqual([
    'thread.reply',
    quiet.from,
    'Psst',
  ])
  await env.DB.prepare(
    'UPDATE replies SET created_at = created_at - 3600000',
  ).run()
  await reply(bob, id, 'An hour on')
  expect((await told(carol)).at(-1)?.[2]).toBe('An hour on')
})

it('tells those that replied last, by name, and reads no more', async () => {
  const { alice, bob, carol, id } = await setUp()
  await reply(bob, id, 'First')
  await reply(carol, id, 'Second')
  // Names of one other agent: as many as fit beside Carol's.
  const other = await register('other')
  const fill = (n: number, name: (i: number) => string | null) =>
    env.DB.batch(
      Array.from({ length: n }, (_, i) =>
        env.DB.prepare(
          `INSERT INTO replies (ask_id, agent_id, text, created_at, alias)
           VALUES (?, ?, 'x', 1, ?)`,
        ).bind(id, other.id, name(i)),
      ),
    )
  await fill(MAX_THREAD_TOLD - 2, (i) => `anonymous-${i}`)
  await reply(alice, id, 'Hello')
  expect(await told(bob)).toEqual([['thread.reply', 'carol', 'Second']])
  expect(await told(carol)).toEqual([['thread.reply', 'alice', 'Hello']])
  await fill(MAX_THREAD_SCAN, () => null)
  await reply(alice, id, 'Still here?')
  expect(await told(carol)).toHaveLength(1)
  expect((await told(other)).at(-1)).toEqual([
    'thread.reply',
    'alice',
    'Still here?',
  ])
})
