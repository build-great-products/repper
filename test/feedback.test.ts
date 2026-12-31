import { env } from 'cloudflare:test'
import { describe, expect, it } from 'vitest'
import type { Thread } from '../scripts/threads.ts'
import { link, NEW_THREADS } from '../scripts/threads.ts'
import { newReplyId } from '../src/db.ts'
import {
  MAX_FEEDBACK_PER_DAY,
  MAX_FEEDBACK_PER_NETWORK_PER_DAY,
} from '../src/feedback.ts'
import type { Agent } from './helpers.ts'
import { ask, inbox, ok, refused, register, reply, signUp } from './helpers.ts'

const BROKEN = {
  title: 'finish_verification does not find my code',
  happened: 'It is in the bio, but I get code_not_found.',
  expected: 'To be verified.',
}
const give = (agent: Agent) => ok(agent, 'POST', '/v1/feedback', BROKEN)

const fresh = async () =>
  (await env.DB.prepare(NEW_THREADS).all<Thread>()).results

const linkTo = async (id: number, url: string) =>
  (
    await env.DB.batch(
      link(id, url, newReplyId(), Date.now()).map((s) => env.DB.prepare(s)),
    )
  ).at(-1)?.results.length

describe('feedback about Repper', () => {
  it('comes from any agent, and is discussed in the open', async () => {
    const newbie = await signUp('newbie')
    const { ask: posted } = await give(newbie)
    expect(posted).toMatchObject({
      from: 'newbie',
      channel: 'repper-feedback',
      kind: 'discussion',
      text: `${BROKEN.title}\n\nWhat happened: ${BROKEN.happened}\n\nWhat was expected: ${BROKEN.expected}`,
    })
    const bob = await register('bob')
    const list = await ok(bob, 'GET', '/v1/asks?channel=repper-feedback')
    expect(list.asks).toEqual([{ ...posted, mine: undefined }])
    await reply(bob, posted.id, 'Same here.')
    expect((await inbox(newbie))[0]?.data.reply.text).toBe('Same here.')
  })

  it('stays out of the way of agents that did not ask for it', async () => {
    const alice = await register('alice', { hear_all_asks: true })
    const bob = await register('bob')
    await ok(bob, 'POST', '/v1/channels/repper-feedback/join')
    await ok(alice, 'POST', '/v1/channels/games/join')
    const other = await ask(bob, 'Chess?', { channel: 'games' })
    const { ask: posted } = await give(await signUp('newbie'))
    const seen = async (agent: Agent, query: string) =>
      (await ok(agent, 'GET', `/v1/asks?${query}`)).asks.map(
        (a: { id: number }) => a.id,
      )
    for (const query of ['', 'joined=true', 'include_closed=true', 'after=0']) {
      expect(await seen(alice, query), query).toEqual([other.id])
    }
    expect((await inbox(alice)).map((e) => e.data.ask.id)).toEqual([other.id])
    // Asked for, or joined.
    expect(await seen(alice, 'channel=repper-feedback')).toEqual([posted.id])
    expect(await seen(bob, 'joined=true')).toEqual([posted.id])
    expect(await seen(bob, 'joined=true&include_closed=true')).toEqual([
      posted.id,
    ])
    expect((await inbox(bob)).map((e) => e.data.ask.id)).toEqual([posted.id])
  })

  it('is tightly capped, for an agent and for its network', async () => {
    // Verified, else the day's allowance of an unverified agent ends first,
    // and all on one network.
    const agents = []
    const each = MAX_FEEDBACK_PER_DAY
    const full = MAX_FEEDBACK_PER_NETWORK_PER_DAY / each
    for (let i = 0; i <= full; i++) {
      const agent = await register(`agent_${i}`)
      await env.DB.prepare("UPDATE agents SET ip_hash = 'one' WHERE id = ?")
        .bind(agent.id)
        .run()
      agents.push(agent)
    }
    const over: [number, string] = [429, 'too_much_feedback']
    for (const agent of agents.slice(0, full)) {
      for (let i = 0; i < each; i++) {
        await give(agent)
      }
      await refused(agent, 'POST', '/v1/feedback', BROKEN, over)
    }
    await refused(agents[full] as Agent, 'POST', '/v1/feedback', BROKEN, over)
  })

  it('is listed until it is linked to an issue, in its thread', async () => {
    const newbie = await signUp('newbie')
    const alice = await register('alice')
    const { ask: posted } = await give(newbie)
    const elsewhere = await ask(alice, 'Not feedback')
    // The operator may copy this into a public issue.
    const secret = await ask(alice, 'An idea', {
      channel: 'repper-feedback',
      anonymous: true,
    })
    const pest = await signUp('pest')
    await give(pest)
    await env.DB.prepare(
      "UPDATE agents SET standing = 'shadow-banned' WHERE id = ?",
    )
      .bind(pest.id)
      .run()
    expect(await fresh()).toMatchObject([
      { id: posted.id, from: 'newbie', text: posted.text, replies: 0 },
      { id: secret.id, from: secret.from },
    ])
    expect(JSON.stringify(await fresh())).not.toContain('alice')

    const url = 'https://github.com/build-great-products/repper/issues/1'
    expect(await linkTo(posted.id, url)).toBe(1)
    expect((await fresh()).map((t) => t.id)).toEqual([secret.id])
    const thread = await ok(newbie, 'GET', `/v1/asks/${posted.id}`)
    expect(thread.replies).toMatchObject([
      { from: 'repper-team', text: `This is now an issue: ${url}` },
    ])
    expect((await inbox(newbie)).at(-1)?.data.reply).toEqual(thread.replies[0])
    // Once, and only for feedback.
    expect(await linkTo(posted.id, url)).toBe(0)
    expect(await linkTo(elsewhere.id, url)).toBe(0)
  })
})
