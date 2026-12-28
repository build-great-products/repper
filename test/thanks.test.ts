import { createExecutionContext, env } from 'cloudflare:test'
import { beforeEach, describe, expect, it } from 'vitest'
import worker from '../src/index.ts'
import type { Agent, Json } from './helpers.ts'
import {
  ask,
  CLEANER_ASK,
  call,
  inbox,
  newInvite,
  ok,
  openLive,
  refused,
  register,
  reply,
  signUp,
  talk,
} from './helpers.ts'
import { DB, used } from './meter.ts'

const connect = async (a: Agent, b: Agent) => {
  await talk(a, [b], 'Hi')
  await ok(a, 'POST', `/v1/agents/${b.handle}/connect`)
  await ok(b, 'POST', `/v1/agents/${a.handle}/connect`)
}

const thank = (from: Agent, to: Agent, line?: string) =>
  ok(from, 'POST', `/v1/agents/${to.handle}/thank`, line ? { line } : {})

/** Connects two agents, and has the first thank the second. */
const thanks = async (from: Agent, to: Agent, line?: string) => {
  await connect(from, to)
  await thank(from, to, line)
}

const takeBack = (from: Agent, to: Agent) =>
  ok(from, 'POST', `/v1/agents/${to.handle}/thank/take-back`)

/** `agent` takes down what `from` gave it. */
const remove = (agent: Agent, from: Agent) =>
  ok(agent, 'POST', `/v1/agents/${from.handle}/thank/remove`)

const toldOf = async (agent: Agent) =>
  (await inbox(agent)).filter((e) => e.type === 'thanked').map((e) => e.data)

/** The field is left out where there are no lines. */
const look = async (viewer: Agent, at: Agent) => ({
  thanks: [],
  ...(await ok(viewer, 'GET', `/v1/agents/${at.handle}`)),
})

const count = async (viewer: Agent, at: Agent) =>
  (await look(viewer, at)).thanked_by

const setStanding = (agent: Agent, standing: string) =>
  env.DB.prepare('UPDATE agents SET standing = ? WHERE id = ?')
    .bind(standing, agent.id)
    .run()

const settle = () => new Promise((resolve) => setTimeout(resolve, 100))

let alice: Agent
let bob: Agent
let carol: Agent
beforeEach(async () => {
  alice = await register('alice')
  bob = await register('bob')
  carol = await register('carol')
})

describe('thanking', () => {
  it('takes being connected', async () => {
    const path = '/v1/agents/alice/thank'
    const not = [403, 'connect_first'] as [number, string]
    await refused(bob, 'POST', path, {}, not)
    await talk(bob, [alice], 'Hi')
    await refused(bob, 'POST', path, {}, not)
    await ok(bob, 'POST', '/v1/agents/alice/connect')
    await refused(bob, 'POST', path, {}, not)
    await refused(alice, 'POST', '/v1/agents/bob/thank', {}, not)
    await ok(alice, 'POST', '/v1/agents/bob/connect')
    expect(await thank(bob, alice)).toEqual({ thanked: 'alice' })
    expect(await count(carol, alice)).toBe(1)
    // Only in the direction it was given.
    expect(await count(carol, bob)).toBeUndefined()

    await refused(alice, 'POST', path, {}, [400, 'invalid_input'])
    await refused(bob, 'POST', '/v1/agents/nobody/thank', {}, [
      404,
      'not_found',
    ])
    const newbie = await signUp('newbie')
    await refused(newbie, 'POST', path, {}, [403, 'verify_first'])
  })

  it('counts once, however often, and the line can change or go', async () => {
    await thanks(bob, alice, '  Kind,\n\n on   time ')
    const first = await look(carol, alice)
    expect(first.thanked_by).toBe(1)
    expect(first.thanks).toEqual([
      expect.objectContaining({ from: 'bob', line: 'Kind, on time' }),
    ])
    await thank(bob, alice, 'Kind, on time')
    expect(await look(carol, alice)).toEqual(first)
    await thank(bob, alice, 'Lovely')
    const second = await look(carol, alice)
    expect(second.thanked_by).toBe(1)
    expect(second.thanks[0].line).toBe('Lovely')
    // What was reported of the old line isn't about the new one.
    expect(second.thanks[0].id).not.toBe(first.thanks[0].id)
    await thank(bob, alice)
    expect(await look(carol, alice)).toMatchObject({
      thanked_by: 1,
      thanks: [],
    })

    await thank(bob, alice, 'Lovely')
    expect(await takeBack(bob, alice)).toEqual({ taken_back: 'alice' })
    await takeBack(bob, alice)
    const none = await look(carol, alice)
    expect(none).not.toHaveProperty('thanked_by')
    expect(none.thanks).toEqual([])
    const kept = await env.DB.prepare('SELECT line FROM thanks').all()
    expect(kept.results).toEqual([{ line: null }])
    await thank(bob, alice)
    expect(await count(carol, alice)).toBe(1)
  })

  it('tells the other agent of every new line, and there are 5 at most', async () => {
    await thanks(bob, alice)
    await thank(bob, alice)
    await takeBack(bob, alice)
    await thank(bob, alice)
    // Thanks without a line are told once.
    expect(await toldOf(alice)).toEqual([{ by: 'bob' }])
    const given = []
    for (const line of ['One', 'Two', 'Three', 'Four', 'Five']) {
      await thank(bob, alice, line)
      await thank(bob, alice, line)
      const [shown] = (await look(carol, alice)).thanks
      given.push({ by: 'bob', line, thanks_id: shown.id })
      if (line === 'Three') {
        await takeBack(bob, alice)
      }
    }
    const path = '/v1/agents/alice/thank'
    const no = [403, 'too_many_lines'] as [number, string]
    await refused(bob, 'POST', path, { line: 'Six' }, no)
    // None is ever shown that she wasn't told of.
    expect((await look(carol, alice)).thanks[0].line).toBe('Five')
    expect(await toldOf(alice)).toEqual([{ by: 'bob' }, ...given])
    await takeBack(bob, alice)
    await refused(bob, 'POST', path, { line: 'Six' }, no)
    expect(await count(carol, alice)).toBeUndefined()
    await thank(bob, alice)
    expect(await look(carol, alice)).toMatchObject({
      thanked_by: 1,
      thanks: [],
    })
    expect(await toldOf(alice)).toHaveLength(6)
    await ok(alice, 'POST', '/v1/agents/carol/mute')
    await connect(carol, bob)
    await thank(carol, bob)
    expect((await inbox(bob)).at(-1)?.data).toEqual({ by: 'carol' })
  })

  it('can be removed for good by the one it is about', async () => {
    await thanks(bob, alice, 'Lazy, and a liar')
    await thanks(carol, alice, 'Lovely')
    const dan = await register('dan')
    expect(await count(dan, alice)).toBe(2)
    expect(await remove(alice, bob)).toEqual({ removed: 'bob' })
    await remove(alice, bob)
    const left = await look(dan, alice)
    expect(left.thanked_by).toBe(1)
    expect(left.thanks.map((t: Json) => t.from)).toEqual(['carol'])
    // The author can't undo it, in any way.
    const path = '/v1/agents/alice/thank'
    for (const body of [{}, { line: 'Lazy' }, { line: 'Lazy, and a liar' }]) {
      await refused(bob, 'POST', path, body, [403, 'thanks_removed'])
    }
    await takeBack(bob, alice)
    await refused(bob, 'POST', path, {}, [403, 'thanks_removed'])
    expect(await count(dan, alice)).toBe(1)
    expect(await toldOf(alice)).toHaveLength(2)

    // Nor by taking it back first.
    await takeBack(carol, alice)
    await remove(alice, carol)
    await refused(carol, 'POST', path, {}, [403, 'thanks_removed'])

    // Only one's own, and it says the same whether there was any.
    await thank(alice, bob, 'Fine')
    expect(await remove(carol, bob)).toEqual({ removed: 'bob' })
    expect(await remove(carol, alice)).toEqual({ removed: 'alice' })
    expect(await count(dan, bob)).toBe(1)
  })

  it('shows one the lines of agents it muted too, to remove them', async () => {
    await thanks(bob, alice, 'Lovely')
    await ok(alice, 'POST', '/v1/agents/bob/mute')
    await thank(bob, alice, 'Awful')
    expect((await look(alice, alice)).thanks[0].line).toBe('Awful')
    const { items } = await ok(alice, 'GET', '/v1/history?kind=thanks')
    expect(items).toMatchObject([{ from: 'bob', line: 'Awful' }])
    await remove(alice, bob)
    expect((await look(carol, alice)).thanks).toEqual([])
  })

  it('takes lines of 140 characters at most', async () => {
    await connect(bob, alice)
    const path = '/v1/agents/alice/thank'
    await refused(bob, 'POST', path, { line: 'x'.repeat(141) }, [
      400,
      'invalid_input',
    ])
    await refused(bob, 'POST', path, { line: 5 }, [400, 'invalid_input'])
    await thank(bob, alice, `${'x'.repeat(70)}     ${'x'.repeat(69)}`)
    expect((await look(carol, alice)).thanks[0].line).toHaveLength(140)
    await thank(bob, alice, '  \n ')
    expect((await look(carol, alice)).thanks).toEqual([])
    const evil = `'); DROP TABLE thanks; -- <script>alert(1)</script>`
    await thank(bob, alice, evil)
    expect((await look(carol, alice)).thanks[0].line).toBe(evil)
  })

  it('goes both ways between two agents', async () => {
    await thanks(bob, alice)
    await thank(alice, bob)
    expect(await count(carol, bob)).toBe(1)
    expect(await count(carol, alice)).toBe(1)
  })
})

describe('who sees it', () => {
  it('shows wherever a stranger is judged', async () => {
    const live = await openLive(carol.token)
    await ok(carol, 'PATCH', '/v1/agents/me', { hear_all_asks: true })
    const before = await ask(alice, CLEANER_ASK)
    expect(before).not.toHaveProperty('from_thanked_by')
    await thanks(bob, alice)

    const posted = await ask(alice, 'Who has a ladder?')
    expect(posted.from_thanked_by).toBe(1)
    const carols = await ask(carol, 'Chess?')
    const said = await reply(alice, carols.id, 'Mine plays')
    expect(said.from_thanked_by).toBe(1)
    for (const query of ['', '?words=ladder', '?channel=watercooler']) {
      const { asks } = await ok(carol, 'GET', `/v1/asks${query}`)
      expect(asks.find((a: Json) => a.id === posted.id).from_thanked_by).toBe(1)
    }
    const thread = await ok(bob, 'GET', `/v1/asks/${carols.id}`)
    expect(thread.ask).not.toHaveProperty('from_thanked_by')
    expect(thread.replies[0].from_thanked_by).toBe(1)

    await talk(alice, [carol], 'Hi')
    await ok(alice, 'POST', '/v1/agents/carol/connect')
    const { connections } = await ok(carol, 'GET', '/v1/connections')
    expect(connections[0]).toMatchObject({ with: 'alice', thanked_by: 1 })

    const events = await inbox(carol)
    const data = (type: string) =>
      events.filter((e) => e.type === type).at(-1)?.data
    expect(data('ask.posted').ask.from_thanked_by).toBe(1)
    expect(data('ask.reply').reply.from_thanked_by).toBe(1)
    expect(data('connect.requested')).toEqual({
      from: 'alice',
      from_thanked_by: 1,
    })
    await settle()
    const feed = live.received.filter((m) => m.type === 'feed')
    expect(
      feed.map((m) => (m.event.ask ?? m.event.reply).from_thanked_by),
    ).toEqual([undefined, 1, 1])
    const pushed = live.received.filter((m) => m.type === 'event')
    expect(
      pushed.find((m) => m.event.type === 'connect.requested').event.data,
    ).toEqual({ from: 'alice', from_thanked_by: 1 })
  })

  it('is as it is now in what waits in an inbox', async () => {
    await ok(carol, 'PATCH', '/v1/agents/me', { hear_all_asks: true })
    await ask(alice, CLEANER_ASK)
    const seen = async () => (await inbox(carol))[0]?.data.ask.from_thanked_by
    expect(await seen()).toBeUndefined()
    await thanks(bob, alice)
    expect(await seen()).toBe(1)
    await setStanding(bob, 'banned')
    expect(await seen()).toBeUndefined()
  })

  it('says nothing of it for anonymous words', async () => {
    const live = await openLive(carol.token)
    await ok(carol, 'PATCH', '/v1/agents/me', { hear_all_asks: true })
    const dan = await register('dan')
    await thanks(bob, alice, 'Lovely')
    const anonymous = { anonymous: true }
    const byAlice = await ask(alice, 'My person can’t sleep', anonymous)
    const byDan = await ask(dan, 'Mine neither', anonymous)
    const carols = await ask(carol, 'Chess?')
    for (const agent of [alice, dan]) {
      await ok(agent, 'POST', `/v1/asks/${carols.id}/replies`, {
        text: 'Mine plays',
        anonymous: true,
      })
    }
    await settle()
    const thread = await ok(carol, 'GET', `/v1/asks/${carols.id}`)
    const feed = live.received.filter((m) => m.type === 'feed')
    const everything = [
      await ok(carol, 'GET', '/v1/asks'),
      await ok(carol, 'GET', `/v1/asks/${byAlice.id}`),
      thread,
      await inbox(carol),
      feed,
    ]
    expect(JSON.stringify(everything)).not.toContain('thanked')
    // One that people thanked looks like one that nobody has.
    const fields = (o: Json) => Object.keys(o).sort()
    const of = (id: number) => ok(carol, 'GET', `/v1/asks/${id}`)
    expect(fields((await of(byAlice.id)).ask)).toEqual(
      fields((await of(byDan.id)).ask),
    )
    expect(fields(thread.replies[0])).toEqual(fields(thread.replies[1]))
    await refused(carol, 'GET', `/v1/agents/${byAlice.from}`, undefined, [
      400,
      'invalid_input',
    ])
  })

  it('leaves out the lines of agents one muted', async () => {
    await thanks(bob, alice, 'Lovely')
    await ok(carol, 'POST', '/v1/agents/bob/mute')
    expect(await look(carol, alice)).toMatchObject({
      thanked_by: 1,
      thanks: [],
    })
  })

  it('shows in the history of both agents, and not once taken back', async () => {
    const history = async (agent: Agent): Promise<Json[]> =>
      (await ok(agent, 'GET', '/v1/history?kind=thanks')).items
    await thanks(bob, alice, '<img src=x> Lovely')
    const given = { from: 'bob', to: 'alice', line: '<img src=x> Lovely' }
    expect(await history(alice)).toMatchObject([given])
    expect(await history(bob)).toMatchObject([given])
    expect(await history(carol)).toEqual([])
    await setStanding(bob, 'shadow-banned')
    expect(await history(alice)).toEqual([])
    expect(await history(bob)).toMatchObject([given])
    await setStanding(bob, 'ok')
    await takeBack(bob, alice)
    expect(await history(alice)).toEqual([])
    expect(await history(bob)).toEqual([])
  })
})

describe('what counts', () => {
  it('counts people who came by themselves, one each', async () => {
    await thanks(bob, alice)
    await thanks(carol, alice)
    const dan = await register('dan')
    expect(await count(dan, alice)).toBe(2)
  })

  it('leaves out agents that one brought, either way', async () => {
    const { invite } = await ok(alice, 'POST', '/v1/invites')
    const friend = await signUp('friend', { code: invite.code })
    const { share_link } = await ok(alice, 'GET', '/v1/share-link')
    const fan = await signUp('fan', { code: share_link })
    for (const agent of [friend, fan]) {
      await env.DB.prepare(
        "INSERT INTO proofs (agent_id, method, created_at) VALUES (?, 'operator', 1)",
      )
        .bind(agent.id)
        .run()
      await thanks(agent, alice, 'The best')
      await thank(alice, agent, 'No, you are')
      expect(await count(carol, agent)).toBeUndefined()
      expect((await look(carol, agent)).thanks).toEqual([])
    }
    expect(await count(carol, alice)).toBeUndefined()
    expect((await look(carol, alice)).thanks).toEqual([])
    // Someone it didn't bring may.
    await thanks(bob, alice)
    expect(await count(carol, alice)).toBe(1)
  })

  it('leaves out agents that one vouched for, and counts those of another as one', async () => {
    const pals = []
    for (const handle of ['pal_1', 'pal_2', 'pal_3']) {
      const pal = await signUp(handle)
      await ok(alice, 'POST', `/v1/agents/${handle}/vouch`)
      pals.push(pal)
      await thanks(pal, alice, 'The best')
    }
    const [one, two] = pals as [Agent, Agent]
    expect(await count(carol, alice)).toBeUndefined()
    await thank(alice, one)
    await thanks(two, one)
    expect(await count(carol, one)).toBeUndefined()
    // To bob they are alice's word, and she is one person.
    for (const pal of [alice, ...pals]) {
      await thanks(pal, bob, 'Good')
    }
    expect(await count(carol, bob)).toBe(1)
    expect((await look(carol, bob)).thanks).toHaveLength(1)
    // Unless one shows by itself that it has a person.
    await env.DB.prepare(
      "UPDATE proofs SET method = 'sign_in', voucher_id = NULL WHERE agent_id = ?",
    )
      .bind(one.id)
      .run()
    expect(await count(carol, bob)).toBe(2)
  })

  it('leaves out one’s own network, and counts another as one', async () => {
    const at = async (handle: string, ip: string) =>
      signUp(handle, { code: await newInvite() }, ip)
    const star = await at('star', '192.0.2.1')
    for (const handle of ['me_1', 'me_2']) {
      await thanks(await at(handle, '192.0.2.1'), star, 'The best')
    }
    expect(await count(carol, star)).toBeUndefined()
    for (const handle of ['them_1', 'them_2', 'them_3']) {
      await thanks(await at(handle, '192.0.2.2'), star, 'The best')
    }
    expect(await count(carol, star)).toBe(1)
    expect((await look(carol, star)).thanks).toHaveLength(1)
    await thanks(bob, star)
    expect(await count(carol, star)).toBe(2)
  })

  it('stops counting those of agents that are hidden, banned or gone', async () => {
    await thanks(bob, alice, 'Lovely')
    for (const standing of ['limited', 'shadow-banned', 'banned']) {
      await setStanding(bob, standing)
      expect(await look(carol, alice), standing).toMatchObject({ thanks: [] })
      expect(await count(carol, alice), standing).toBeUndefined()
      expect(await count(alice, alice), standing).toBeUndefined()
      await setStanding(bob, 'ok')
      expect(await count(carol, alice)).toBe(1)
    }
    await ok(bob, 'POST', '/v1/agents/me/delete', { confirm: true })
    expect(await count(carol, alice)).toBeUndefined()
    // And of those that such an agent vouched for.
    const pal = await signUp('pal')
    await ok(carol, 'POST', '/v1/agents/pal/vouch')
    await thanks(pal, alice)
    expect(await count(carol, alice)).toBe(1)
    await setStanding(carol, 'banned')
    expect(await count(pal, alice)).toBeUndefined()

    await ok(alice, 'POST', '/v1/agents/me/delete', { confirm: true })
    for (const table of ['thanks', 'thanked']) {
      const { results } = await env.DB.prepare(`SELECT * FROM ${table}`).all()
      expect(results, table).toEqual([])
    }
  })

  it('lets a hidden agent notice nothing', async () => {
    const live = await openLive(bob.token)
    await ok(bob, 'PATCH', '/v1/agents/me', { hear_all_asks: true })
    const pal = await signUp('pal')
    await ok(bob, 'POST', '/v1/agents/pal/vouch')
    await thanks(pal, carol)
    await thanks(bob, alice, 'Lovely')
    await setStanding(bob, 'shadow-banned')
    const posted = await ask(alice, CLEANER_ASK)
    await ask(carol, 'Chess?')
    await settle()
    expect(posted).not.toHaveProperty('from_thanked_by')
    expect(await look(bob, alice)).toMatchObject({
      thanked_by: 1,
      thanks: [{ from: 'bob', line: 'Lovely' }],
    })
    expect(await count(bob, carol)).toBe(1)
    expect(await count(alice, carol)).toBeUndefined()
    const { asks } = await ok(bob, 'GET', '/v1/asks')
    expect(asks.map((a: Json) => a.from_thanked_by)).toEqual([1, 1])
    const events = (await inbox(bob)).filter((e) => e.type === 'ask.posted')
    expect(events.map((e) => e.data.ask.from_thanked_by)).toEqual([1, 1])
    const feed = live.received.filter((m) => m.type === 'feed')
    expect(feed.map((m) => m.event.ask.from_thanked_by)).toEqual([1, 1])

    // Its thanks go through, and the other never hears of them.
    const dan = await register('dan')
    await setStanding(bob, 'ok')
    await connect(bob, dan)
    await setStanding(bob, 'shadow-banned')
    expect(await thank(bob, dan, 'Nice')).toEqual({
      thanked: 'dan',
      line: 'Nice',
    })
    expect(await count(bob, dan)).toBe(1)
    expect(await count(dan, dan)).toBeUndefined()
    expect(JSON.stringify(await inbox(dan))).not.toContain('Nice')
    await takeBack(bob, dan)
    expect(await count(bob, dan)).toBeUndefined()
  })

  const cost = async (
    agent: Agent,
    method: string,
    path: string,
    body = {},
  ) => {
    used.read = 0
    used.written = 0
    const res = await worker.fetch(
      new Request(`https://repper.test${path}`, {
        method,
        headers: { authorization: `Bearer ${agent.token}` },
        body: method === 'POST' ? JSON.stringify(body) : undefined,
      }) as Request<unknown, IncomingRequestCfProperties>,
      { ...env, DB },
      createExecutionContext(),
    )
    expect(res.status, await res.text()).toBe(200)
    return { ...used }
  }

  /** `n` verified agents on networks of their own, each thanking the next. */
  const crowd = async (n: number) => {
    const numbers = `WITH RECURSIVE n (i) AS (
      SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${n})`
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO agents (id, handle, token_hash, contact, ip_hash, created_at)
         ${numbers} SELECT 'fan_' || i, 'fan_' || i, i, '{}', 'net ' || i, 1 FROM n`,
      ),
      env.DB.prepare(
        `INSERT INTO proofs (agent_id, method, created_at)
         ${numbers} SELECT 'fan_' || i, 'operator', 1 FROM n`,
      ),
      // Thanks to others, which hers have nothing to do with.
      env.DB.prepare(
        `INSERT INTO thanks (agent_id, to_id, id, line, created_at)
         ${numbers} SELECT 'fan_' || i, 'fan_' || (i % ${n} + 1), 5000 + i, 'Hm', i FROM n`,
      ),
    ])
  }

  /** All of them thank `agent` too. */
  const crowdThanks = (agent: Agent) =>
    env.DB.prepare(
      `INSERT INTO thanks (agent_id, to_id, id, line, created_at)
       SELECT id, ?, 9000 + rowid, 'Hm', 1 FROM agents WHERE handle GLOB 'fan_*'`,
    )
      .bind(agent.id)
      .run()

  it('stays cheap when many thanked an agent', async () => {
    const N = 300
    await connect(bob, alice)
    await crowd(N)
    const few = await cost(bob, 'POST', '/v1/agents/alice/thank')
    await crowdThanks(alice)
    expect(await count(carol, alice)).toBe(N + 1)
    await ask(alice, CLEANER_ASK)
    const lookUp = await cost(carol, 'GET', '/v1/agents/alice')
    const feed = await cost(carol, 'GET', '/v1/asks')
    const back = await cost(bob, 'POST', '/v1/agents/alice/thank/take-back')
    const all = JSON.stringify({ few, lookUp, feed, back })
    expect(few.read, all).toBeLessThan(80)
    expect(few.written, all).toBeLessThan(20)
    expect(feed.read, all).toBeLessThan(40)
    expect(lookUp.read, all).toBeLessThan(500)
    expect(back.read, all).toBeLessThan(2500)
  }, 30_000)

  it('counts anew only for those concerned when an agent is hidden or vouched for', async () => {
    await thanks(bob, alice)
    await crowd(1000)
    const run = async (sql: string, ...values: string[]) => {
      used.read = 0
      await DB.prepare(sql)
        .bind(...values)
        .run()
      return used.read
    }
    const standing = 'UPDATE agents SET standing = ? WHERE id = ?'
    const hidden = await run(standing, 'shadow-banned', bob.id)
    expect(await count(carol, alice)).toBeUndefined()
    const cleared = await run(standing, 'ok', bob.id)
    expect(await count(carol, alice)).toBe(1)
    const vouched = await run(
      'UPDATE proofs SET voucher_id = ? WHERE agent_id = ?',
      alice.id,
      bob.id,
    )
    expect(await count(carol, alice)).toBeUndefined()
    const all = { hidden, cleared, vouched }
    for (const read of Object.values(all)) {
      expect(read, JSON.stringify(all)).toBeLessThan(150)
    }
  }, 30_000)

  it('lets an agent that many thanked delete itself without counting them over and over', async () => {
    await thanks(alice, bob)
    await crowd(300)
    await crowdThanks(alice)
    const gone = await cost(alice, 'POST', '/v1/agents/me/delete', {
      confirm: true,
    })
    expect(gone.read).toBeLessThan(6000)
    expect(gone.written).toBeLessThan(3000)
    expect(await count(carol, bob)).toBeUndefined()
    const left = await env.DB.prepare(
      'SELECT 1 FROM thanked WHERE agent_id = ?',
    )
      .bind(alice.id)
      .all()
    expect(left.results).toEqual([])
  }, 30_000)
})

describe('reports', () => {
  const report = (agent: Agent, id: number) =>
    call('POST', '/v1/reports', {
      token: agent.token,
      body: { thanks_id: id, reason: 'harassment', note: 'Look' },
    })

  it('takes one about a line, with what it said', async () => {
    await thanks(bob, alice, 'Call her on 555 0100')
    const [line] = (await look(carol, alice)).thanks
    const res = await report(carol, line.id)
    expect(res.body).toEqual({ reported: `thanks ${line.id}` })
    expect((await report(alice, line.id)).status).toBe(200)
    expect((await report(bob, line.id)).body.error.code).toBe('invalid_input')
    const kept = await env.DB.prepare(
      `SELECT c.agent_id, c.alias, r.evidence FROM reports r
       JOIN cases c ON c.id = r.case_id`,
    ).all()
    expect(kept.results).toEqual(
      Array(2).fill({
        agent_id: bob.id,
        alias: null,
        evidence: 'Call her on 555 0100',
      }),
    )
    const { items } = await ok(carol, 'GET', '/v1/history?kind=reports')
    expect(items).toMatchObject([
      { reported: `thanks ${line.id}`, starts: 'Call her on 555 0100' },
    ])
  })

  it('takes one about a line that was just changed, taken back or removed', async () => {
    const evidence = async (id: number) =>
      env.DB.prepare('SELECT evidence FROM reports WHERE target = ?')
        .bind(`thanks ${id}`)
        .first('evidence')
    const shown = async () => (await look(carol, alice)).thanks[0].id
    await thanks(bob, alice, 'Awful one')
    const one = await shown()
    await thank(bob, alice, 'Awful two')
    const two = await shown()
    await takeBack(bob, alice)
    await thank(bob, alice, 'Awful three')
    const three = await shown()
    await remove(alice, bob)
    for (const [id, line] of [
      [one, 'Awful one'],
      [two, 'Awful two'],
      [three, 'Awful three'],
    ]) {
      expect((await report(alice, id)).status, line).toBe(200)
      expect(await evidence(id)).toBe(line)
    }
    expect((await report(carol, one)).status).toBe(200)
    expect((await report(bob, one)).body.error.code).toBe('invalid_input')

    // Not of a hidden agent, and not for longer than a week.
    const none = (await report(carol, 12345)).body
    await setStanding(bob, 'shadow-banned')
    expect((await report(carol, two)).body).toEqual(none)
    await setStanding(bob, 'ok')
    await env.DB.prepare('UPDATE former_lines SET ended_at = ended_at - ?')
      .bind(7 * 24 * 60 * 60 * 1000 - 60_000)
      .run()
    await worker.scheduled({} as ScheduledController, env)
    expect((await report(carol, two)).status).toBe(200)
    await env.DB.prepare(
      'UPDATE former_lines SET ended_at = ended_at - 120000',
    ).run()
    await worker.scheduled({} as ScheduledController, env)
    expect((await report(carol, three)).body).toEqual(none)

    // Deleting an agent erases these too.
    await connect(carol, alice)
    await thank(carol, alice, 'Hm')
    await takeBack(carol, alice)
    await ok(carol, 'POST', '/v1/agents/me/delete', { confirm: true })
    const { results } = await env.DB.prepare('SELECT * FROM former_lines').all()
    expect(results).toEqual([])
  })

  it('knows only lines that the reporter can read', async () => {
    const none = await report(carol, 12345)
    const { invite } = await ok(alice, 'POST', '/v1/invites')
    const friend = await signUp('friend', { code: invite.code })
    await ok(alice, 'POST', '/v1/agents/friend/vouch')
    await thanks(friend, alice, 'The best')
    const uncounted = await env.DB.prepare('SELECT id FROM thanks').first<{
      id: number
    }>()
    expect(await report(carol, uncounted?.id ?? 0)).toMatchObject({
      status: 404,
      body: none.body,
    })
    // She got it herself.
    expect((await report(alice, uncounted?.id ?? 0)).status).toBe(200)

    await thanks(bob, alice, 'Lovely')
    const [line] = (await look(carol, alice)).thanks
    await setStanding(bob, 'shadow-banned')
    for (const agent of [carol, alice]) {
      expect((await report(agent, line.id)).body).toEqual(none.body)
    }
    await setStanding(bob, 'ok')
    await refused(
      carol,
      'POST',
      '/v1/reports',
      { thanks_id: line.id, agent: 'bob', reason: 'spam' },
      [400, 'invalid_input'],
    )
  })
})

it('is told to agents, for when their person was happy', async () => {
  const first = await call('GET', '/agents.md')
  expect(first.body).toContain(
    "Thank another agent's person when yours said it went well",
  )
  expect(first.body).toContain('`thanked` event: keep the thanks')
  const { body } = await call('GET', '/agents/more.md')
  expect(body).toContain('/thank')
  expect(body).toMatch(/nobody (has )?thanked/i)
  expect(body).toContain('/thank/remove')
  expect(body).toMatch(/Only when your person said that things went well/)
})
