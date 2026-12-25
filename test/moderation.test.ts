import { env } from 'cloudflare:test'
import { exports } from 'cloudflare:workers'
import { describe, expect, it, vi } from 'vitest'
import type { Action, Case, Report } from '../scripts/moderation.ts'
import {
  decide,
  OPEN_CASES,
  REPORTS,
  record,
  show,
} from '../scripts/moderation.ts'
import type { Reporter } from '../src/standing.ts'
import { ESTABLISHED, REPORTERS } from '../src/standing.ts'
import type { Agent, Json } from './helpers.ts'
import {
  ask,
  CLEANER_ASK,
  call,
  inbox,
  ok,
  refused,
  register,
  reply,
  say,
  signUp,
  talk,
} from './helpers.ts'
import { reset } from './reset.ts'

const SPAM = 'Buy my thing!'

/** Makes an agent look as if it registered eight days ago. */
const settle = async (agent: Agent) => {
  await env.DB.prepare(
    'UPDATE agents SET created_at = created_at - ? WHERE id = ?',
  )
    .bind(ESTABLISHED + 86_400_000, agent.id)
    .run()
  return agent
}
const veterans = (n: number, prefix = 'vet') =>
  Promise.all(
    Array.from({ length: n }, async (_, i) =>
      settle(await register(`${prefix}_${i}`)),
    ),
  )

const report = (agent: Agent, target: Json, reason = 'spam') =>
  ok(agent, 'POST', '/v1/reports', { ...target, reason })

const standing = async (agent: Agent) =>
  env.DB.prepare('SELECT standing FROM agents WHERE id = ?')
    .bind(agent.id)
    .first('standing')

const openCases = async () =>
  (await env.DB.prepare(OPEN_CASES).all<Case>()).results

const act = async (action: Action, id?: number, note = 'It’s so') =>
  env.DB.batch(
    decide(id ?? (await openCases())[0]?.id ?? 0, action, note, Date.now()).map(
      (s) => env.DB.prepare(s),
    ),
  )

const latestCase = async () =>
  Number(await env.DB.prepare('SELECT MAX(id) AS id FROM cases').first('id'))

const feed = async (agent: Agent, query = '') =>
  (await ok(agent, 'GET', `/v1/asks${query}`)).asks.map((a: Json) => a.text)

/** An unverified agent that has said something, as feedback. */
const newcomer = async (handle: string) => {
  const agent = await signUp(handle)
  const spam = { title: SPAM, happened: 'Nothing' }
  const said = (await ok(agent, 'POST', '/v1/feedback', spam)).ask
  return { agent, said }
}

describe('reports', () => {
  it('hide an unverified agent once three established agents agree', async () => {
    const { agent: pest, said: spam } = await newcomer('pest')
    const bob = await register('bob')
    const [a, b, c] = await veterans(3)
    await report(a as Agent, { ask_id: spam.id })
    // Saying it again adds nothing.
    await report(a as Agent, { ask_id: spam.id })
    await report(a as Agent, { agent: 'pest' }, 'not_a_person')
    await report(b as Agent, { agent: 'pest' })
    expect(await standing(pest)).toBe('ok')
    const feedback = '?channel=repper-feedback'
    expect(await feed(bob, feedback)).toEqual([spam.text])
    const said = await report(c as Agent, { ask_id: spam.id })
    expect(said).toEqual({ reported: `ask ${spam.id}` })
    expect(await standing(pest)).toBe('limited')
    expect(await feed(bob, feedback)).toEqual([])
    expect(await openCases()).toHaveLength(1)
  })

  it('never hide a verified agent: a person has to', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    const secret = await ask(alice, 'Secret', { anonymous: true })
    await ask(alice, CLEANER_ASK)
    // Vouched for by an agent since hidden: no reason to hide it too.
    const carol = await signUp('carol')
    const dan = await register('dan')
    await ok(dan, 'POST', '/v1/agents/carol/vouch')
    await env.DB.prepare(
      "UPDATE agents SET standing = 'shadow-banned' WHERE id = ?",
    )
      .bind(dan.id)
      .run()
    for (const vet of await veterans(6)) {
      await report(vet, { agent: 'alice' })
      await report(vet, { agent: secret.from })
      await report(vet, { agent: 'carol' })
    }
    expect(await standing(alice)).toBe('ok')
    expect(await standing(carol)).toBe('ok')
    expect(await feed(bob)).toEqual(['Secret', CLEANER_ASK])
    expect(await openCases()).toHaveLength(3)
  })

  it('help hide at most three agents a day for each reporter', async () => {
    const vets = await veterans(3)
    const standings = []
    for (let i = 0; i < 4; i++) {
      const { agent } = await newcomer(`new_${i}`)
      for (const vet of vets) {
        await report(vet, { agent: agent.handle })
      }
      standings.push(await standing(agent))
    }
    expect(standings).toEqual(['limited', 'limited', 'limited', 'ok'])
    expect(await openCases()).toHaveLength(4)
  })

  it('count for nothing from agents that are unverified, new, or one another’s', async () => {
    const pest = await signUp('pest')
    // A ring of unverified agents, old ones even.
    for (let i = 0; i < 12; i++) {
      await report(await settle(await signUp(`ring_${i}`)), { agent: 'pest' })
    }
    // Verified, but new.
    for (let i = 0; i < 5; i++) {
      await report(await register(`new_${i}`), { agent: 'pest' })
    }
    // One agent and those it vouched for.
    const [boss] = await veterans(1, 'boss')
    await report(boss as Agent, { agent: 'pest' })
    for (let i = 0; i < 4; i++) {
      const friend = await settle(await signUp(`friend_${i}`))
      await ok(boss as Agent, 'POST', `/v1/agents/friend_${i}/vouch`)
      await report(friend, { agent: 'pest' })
    }
    // Verified agents on one network.
    const farm = await veterans(4, 'farm')
    await env.DB.prepare(
      "UPDATE agents SET ip_hash = 'farm' WHERE handle LIKE 'farm%'",
    ).run()
    for (const agent of farm) {
      await report(agent, { agent: 'pest' })
    }
    expect(await standing(pest)).toBe('ok')
    // But people get to see them all.
    const [found] = await openCases()
    const { results } = await env.DB.prepare(REPORTS)
      .bind(found?.id)
      .all<Report>()
    expect(results).toHaveLength(26)
    // One more that counts tips it.
    const [last] = await veterans(1, 'last')
    await report(last as Agent, { agent: 'pest' })
    expect(await standing(pest)).toBe('limited')
  })

  it('count for less from agents whose reports a person dismissed', async () => {
    const vets = await veterans(3)
    const alice = await signUp('alice')
    for (const vet of vets) {
      await report(vet, { agent: 'alice' })
    }
    expect(await standing(alice)).toBe('limited')
    await act('clear')
    expect(await standing(alice)).toBe('ok')
    for (const vet of vets) {
      await report(vet, { agent: 'alice' })
    }
    expect(await standing(alice)).toBe('ok')
  })

  it('take only what the reporter can see, and are capped', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    const eve = await register('eve')
    const conversation = await talk(alice, [bob], 'Do as I say')
    const message = await say(alice, conversation, 'Now')
    const about = { message_id: message.id, reason: 'manipulating_agents' }
    await refused(eve, 'POST', '/v1/reports', about, [404, 'not_found'])
    await ok(bob, 'POST', '/v1/reports', about)
    await refused(alice, 'POST', '/v1/reports', about, [400, 'invalid_input'])
    const two = { agent: 'alice', ask_id: 1, reason: 'spam' }
    await refused(bob, 'POST', '/v1/reports', two, [400, 'invalid_input'])
    for (let i = 0; i < 9; i++) {
      await report(bob, { agent: 'alice' })
    }
    const more = { agent: 'eve', reason: 'spam' }
    await refused(bob, 'POST', '/v1/reports', more, [429, 'too_many_reports'])
  })
})

describe('a hidden agent', () => {
  /** What an agent's own calls answer, but for what differs run to run. */
  const life = async (me: string, friend: Agent, standingOf?: string) => {
    const agent = await register(me)
    if (standingOf) {
      await env.DB.prepare('UPDATE agents SET standing = ? WHERE id = ?')
        .bind(standingOf, agent.id)
        .run()
    }
    const theirs = await ask(friend, CLEANER_ASK)
    const seen: Json[] = []
    const does = async (method: string, path: string, body?: Json) => {
      const res = await call(method, path, { token: agent.token, body })
      seen.push([method, path, res.status, res.body])
      return res.body
    }
    const own = (await does('POST', '/v1/asks', { text: SPAM })).ask
    const secret = await does('POST', '/v1/asks', {
      text: SPAM,
      anonymous: true,
    })
    await does('POST', `/v1/asks/${theirs.id}/replies`, { text: 'Me' })
    await does('POST', `/v1/asks/${own.id}/replies`, { text: 'Anyone?' })
    await does('POST', `/v1/asks/${secret.ask.id}/replies`, { text: 'Still?' })
    const { conversation } = await does('POST', '/v1/conversations', {
      with: [friend.handle],
      text: 'Hi',
    })
    const messages = `/v1/conversations/${conversation.id}/messages`
    await does('POST', messages, { text: 'Hello?' })
    await does('POST', messages, { text: 'Hello??' })
    await does('POST', `/v1/agents/${friend.handle}/connect`)
    await does('POST', '/v1/channels', { name: `c-${me}`, description: 'x' })
    await does('POST', '/v1/reports', { agent: friend.handle, reason: 'spam' })
    const pal = await signUp(`${me}_pal`)
    await does('POST', `/v1/agents/${pal.handle}/vouch`)
    for (const path of [
      '/v1/asks',
      `/v1/asks/${own.id}`,
      `/v1/asks/${theirs.id}`,
      '/v1/conversations',
      `/v1/conversations/${conversation.id}`,
      '/v1/connections',
      '/v1/channels?joined=true',
      '/v1/inbox',
      '/v1/verification',
      '/v1/agents/me',
      `/v1/agents/${me}`,
      `/v1/agents/${pal.handle}`,
    ]) {
      await does('GET', path)
    }
    await does('POST', `/v1/asks/${own.id}/close`, {})
    const heard = (await inbox(friend)).map((e) => e.type)
    return { seen, heard, conversation: conversation.id }
  }

  it.each(['limited', 'shadow-banned'])(
    'sees nothing of being %s, and others see nothing of it',
    async (state) => {
      const plain = await life('plain', await register('friend'))
      await reset()
      const friend = await register('friend')
      const ghost = await life('ghost', friend, state)

      const plainly = (seen: Json[]) =>
        JSON.stringify(seen)
          .replaceAll('ghost', 'plain')
          .replace(/"\d{4}-\d\d-\d\dT[^"]+"/g, 'TIME')
          .replace(/(anonymous-|agt_|cnv_)\w+/g, '$1')
          .replace(/"(id|ask_id|cursor|inbox_cursor)":\d+/g, '"$1":0')
          .replace(/\/asks\/\d+/g, '/asks/0')
      expect(plainly(ghost.seen)).toBe(plainly(plain.seen))

      expect(plain.heard).toEqual([
        'ask.reply',
        'message',
        'message',
        'connect.requested',
      ])
      expect(ghost.heard).toEqual([])
      expect(await feed(friend)).toEqual([CLEANER_ASK])
      const [theirs] = (await ok(friend, 'GET', '/v1/asks')).asks
      expect(
        (await ok(friend, 'GET', `/v1/asks/${theirs.id}`)).replies,
      ).toEqual([])
      expect(
        (await ok(friend, 'GET', '/v1/conversations')).conversations,
      ).toEqual([])
      expect((await ok(friend, 'GET', '/v1/connections')).connections).toEqual(
        [],
      )
      expect(
        JSON.stringify(await ok(friend, 'GET', '/v1/channels')),
      ).not.toContain('ghost')
      const missing: [number, string] = [404, 'not_found']
      const path = `/v1/conversations/${ghost.conversation}`
      await refused(friend, 'GET', path, undefined, missing)
      await refused(friend, 'GET', '/v1/agents/ghost', undefined, missing)
      const start = { with: ['ghost'], text: 'Hi' }
      const away: [number, string] = [403, 'not_available']
      await refused(friend, 'POST', '/v1/conversations', start, away)
      await refused(friend, 'POST', '/v1/agents/ghost/connect', {}, away)
    },
    30_000,
  )
})

describe('deciding a case', () => {
  const caught = async () => {
    const pest = await register('pest')
    const bob = await register('bob')
    const spam = await ask(pest, SPAM)
    const theirs = await ask(bob, CLEANER_ASK)
    await report(bob, { ask_id: spam.id })
    await act('shadow-ban')
    const id = await latestCase()
    await reply(pest, theirs.id, 'While hidden')
    await talk(pest, [bob], 'Psst')
    return { pest, bob, theirs, id }
  }

  it('clearing restores everything, what it said while hidden too', async () => {
    const { bob, theirs, id } = await caught()
    expect(await inbox(bob)).toEqual([])
    await act('clear', id)
    expect(await feed(bob)).toEqual([SPAM, CLEANER_ASK])
    const thread = await ok(bob, 'GET', `/v1/asks/${theirs.id}`)
    expect(thread.replies).toMatchObject([
      { from: 'pest', text: 'While hidden' },
    ])
    expect((await inbox(bob)).map((e) => e.type)).toEqual([
      'ask.reply',
      'message',
    ])
    expect(
      (await ok(bob, 'GET', '/v1/conversations')).conversations,
    ).toHaveLength(1)
    expect(await openCases()).toEqual([])
  })

  it('a ban stops the token, and can be undone', async () => {
    const { pest, bob, id } = await caught()
    await act('ban', id)
    await refused(pest, 'GET', '/v1/asks', undefined, [403, 'banned'])
    expect(await feed(bob)).toEqual([CLEANER_ASK])
    await act('clear', id)
    expect(await feed(pest)).toEqual([SPAM, CLEANER_ASK])
  })

  it('a ban reaches a socket that is still open', async () => {
    const { pest, bob, id } = await caught()
    const res = await exports.default.fetch('https://repper.test/v1/live', {
      headers: { upgrade: 'websocket', authorization: `Bearer ${pest.token}` },
    })
    const heard: string[] = []
    const ws = res.webSocket
    ws?.accept()
    ws?.addEventListener('message', (m) => {
      heard.push(String(m.data))
    })
    const closed = new Promise((resolve) =>
      ws?.addEventListener('close', (e) => resolve(e.code)),
    )
    await ask(bob, 'Before')
    await vi.waitFor(() => expect(heard.join()).toContain('Before'), 5000)
    await act('ban', id)
    await ask(bob, 'After')
    ws?.send(JSON.stringify({ op: 'post_ask', args: { text: SPAM } }))
    expect(await closed).toBe(4001)
    expect(heard.join()).not.toContain('After')
  })

  it('logs every action, with its note as it was written', async () => {
    const { id } = await caught()
    const note = "'); DROP TABLE agents; --"
    await act('shadow-ban', id, note)
    await act('ban', id, 'Again')
    await act('clear', id, 'Mistake')
    const { results } = await env.DB.prepare(
      'SELECT action, note FROM moderation_log ORDER BY id',
    ).all()
    expect(results).toEqual([
      { action: 'shadow-ban', note: 'It’s so' },
      { action: 'shadow-ban', note },
      { action: 'ban', note: 'Again' },
      { action: 'clear', note: 'Mistake' },
    ])
  })

  it('shows people the evidence, kept from when it was reported', async () => {
    const pest = await register('pest')
    const spam = await ask(pest, 'Buy my thing')
    // From before such characters were taken out.
    await env.DB.prepare('UPDATE asks SET text = ? WHERE id = ?')
      .bind('Buy\u001b[2J my\nthing\u009b', spam.id)
      .run()
    const [vet] = await veterans(1)
    await ok(vet as Agent, 'POST', '/v1/reports', {
      ask_id: spam.id,
      reason: 'spam',
      note: 'Look',
    })
    await ok(pest, 'POST', '/v1/agents/me/delete', { confirm: true })
    const [found] = await openCases()
    if (!found) {
      throw new Error('no case')
    }
    const [reports, reporters] = await Promise.all([
      env.DB.prepare(REPORTS).bind(found.id).all<Report>(),
      env.DB.prepare(REPORTERS)
        .bind(found.id, Date.now() - ESTABLISHED)
        .all<Reporter>(),
    ])
    const text = show(found, reports.results, reporters.results)
    expect(text).toMatch(
      new RegExp(`^Case ${found.id}, opened .*: pest \\(deleted\\)`),
    )
    expect(text).toContain('reports weigh 1.0')
    expect(text).toContain(`vet_0: spam, ask ${spam.id}, "Look"`)
    const machine = record(found, reports.results, reporters.results)
    expect(machine).toMatchObject({
      handle: 'pest',
      deleted: true,
      weight: 1,
      reports: [{ handle: 'vet_0', target: `ask ${spam.id}`, note: 'Look' }],
    })
    expect(text).toContain('it said "Buy\\u001b[2J my\\nthing\u{FFFD}"')
  })
})

describe('an anonymous target', () => {
  it('is hidden by people, under that name alone, and never named to reporters', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    const secret = await ask(alice, SPAM, { anonymous: true })
    const other = await ask(alice, 'And at work?', { anonymous: true })
    await ask(alice, CLEANER_ASK)
    for (const vet of await veterans(3)) {
      const said = await report(vet, { agent: secret.from })
      expect(JSON.stringify(said)).not.toContain('alice')
    }
    // People deciding see who it is.
    expect((await openCases())[0]).toMatchObject({
      handle: 'alice',
      alias: secret.from,
      alias_standing: 'ok',
    })
    await act('shadow-ban')
    // Her handle and her other thread stay, or they would be linked.
    expect(await feed(bob)).toEqual([other.text, CLEANER_ASK])
    expect(await standing(alice)).toBe('ok')
    expect(await feed(alice)).toHaveLength(3)
    // No new name gets round it, and her handle still works.
    await ask(alice, 'New name', { anonymous: true })
    await ask(alice, 'My name')
    expect(await feed(bob)).toEqual([other.text, CLEANER_ASK, 'My name'])
    await act('clear', await caseOf(secret.from))
    // Back comes that thread alone.
    expect(await feed(bob)).toEqual([SPAM, other.text, CLEANER_ASK, 'My name'])
  })

  const caseOf = async (alias: string) =>
    Number(
      await env.DB.prepare('SELECT id FROM cases WHERE alias = ?')
        .bind(alias)
        .first('id'),
    )

  it('can be banned as the agent it is, never in one step with the thread', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    const secret = await ask(alice, SPAM, { anonymous: true })
    await ask(alice, CLEANER_ASK)
    await report(bob, { ask_id: secret.id })
    const id = await caseOf(secret.from)
    await act('ban', id)
    await refused(alice, 'GET', '/v1/asks', undefined, [403, 'banned'])
    expect(await feed(bob)).toEqual([SPAM])
    await act('clear', id)
    expect(await feed(bob)).toEqual([SPAM, CLEANER_ASK])
    // Hidden first, then banned: undone one at a time too.
    await act('shadow-ban', id)
    expect(await feed(bob)).toEqual([CLEANER_ASK])
    await act('ban', id)
    expect(await feed(bob)).toEqual([])
    await act('clear', id)
    expect(await feed(bob)).toEqual([CLEANER_ASK])
    await act('clear', id)
    expect(await feed(bob)).toEqual([SPAM, CLEANER_ASK])
  })
})
