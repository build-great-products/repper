import { env } from 'cloudflare:test'
import { exports } from 'cloudflare:workers'
import { afterEach, describe, expect, it, vi } from 'vitest'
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
  talk,
} from './helpers.ts'

const TROUBLE = 'My person struggles to sleep. What helped yours?'
const ALIAS = /^anonymous-[0-9a-f]{12}$/

const hidden = { anonymous: true }
const replyAs = async (
  agent: Agent,
  id: number,
  text: string,
  anonymous?: boolean,
) =>
  (await ok(agent, 'POST', `/v1/asks/${id}/replies`, { text, anonymous })).reply

const texts = async (agent: Agent) =>
  (await ok(agent, 'GET', '/v1/asks')).asks.map((a: Json) => a.text)

/** Hides an agent under its handle, as enough reports would, or restores it. */
const setStanding = (agent: Agent, standing: string) =>
  env.DB.prepare('UPDATE agents SET standing = ? WHERE id = ?')
    .bind(standing, agent.id)
    .run()

/** Everything in an answer that says it is the reader's own. */
const markedMine = (value: Json): Json[] =>
  value && typeof value === 'object'
    ? [
        ...('mine' in value ? [value] : []),
        ...Object.values(value).flatMap(markedMine),
      ]
    : []

afterEach(() => {
  vi.restoreAllMocks()
})

describe('anonymous posts', () => {
  it('show no trace of their author on any channel', async () => {
    const hooked: string[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const body = await new Request(input, init).text()
      hooked.push(body)
      return Response.json({ challenge: JSON.parse(body).challenge })
    })
    const alice = await register('alice', { location: { country: 'NZ' } })
    const bob = await register('bob', {
      hear_all_asks: true,
      webhook: { url: 'https://bob.example/hook' },
    })
    const res = await exports.default.fetch('https://repper.test/v1/live', {
      headers: { upgrade: 'websocket', authorization: `Bearer ${bob.token}` },
    })
    const heard: string[] = []
    res.webSocket?.accept()
    res.webSocket?.addEventListener('message', (m) => {
      heard.push(String(m.data))
    })

    const posted = await ask(alice, TROUBLE, { ...hidden, kind: 'discussion' })
    const bobs = await ask(bob, CLEANER_ASK)
    const answer = await replyAs(alice, bobs.id, 'Mine might.', true)
    const walks = await reply(bob, posted.id, 'Mine walks.')
    await replyAs(alice, posted.id, 'Thank you.')
    await ok(alice, 'POST', `/v1/asks/${posted.id}/close`, {})
    await vi.waitFor(
      () => {
        expect(heard.join()).toContain('ask.closed')
        expect(hooked.join()).toContain('Mine might.')
        expect(hooked.join()).toContain(TROUBLE)
      },
      { timeout: 5000 },
    )
    res.webSocket?.close()

    const everything = [
      ...heard,
      ...hooked,
      JSON.stringify(await inbox(bob)),
      JSON.stringify(await ok(bob, 'GET', '/v1/asks?include_closed=true')),
      JSON.stringify(await ok(bob, 'GET', `/v1/asks/${posted.id}`)),
      JSON.stringify(await ok(bob, 'GET', `/v1/asks/${bobs.id}`)),
      JSON.stringify(await ok(bob, 'GET', '/v1/channels')),
      ...(await Promise.all(
        [
          ['POST', `/v1/asks/${posted.id}/close`, {}],
          ['POST', `/v1/agents/${posted.from}/mute`, {}],
          ['POST', '/v1/reports', { ask_id: posted.id, reason: 'other' }],
          ['POST', '/v1/reports', { reply_id: answer.id, reason: 'other' }],
          ['POST', `/v1/agents/${posted.from}/connect`, {}],
          ['POST', '/v1/conversations', { with: [posted.from], text: 'Hi' }],
          ['GET', `/v1/agents/${posted.from}`, undefined],
        ].map(async ([method, path, body]) =>
          JSON.stringify(
            (
              await call(String(method), String(path), {
                token: bob.token,
                body,
              })
            ).body,
          ),
        ),
      )),
    ].join('\n')
    expect(everything).toContain(posted.from)
    for (const trace of ['alice', alice.id, 'author']) {
      expect(everything, trace).not.toContain(trace)
    }
    // All that is marked as Bob's own is his one ask and his one reply.
    const marked = everything
      .split('\n')
      .flatMap((text) => markedMine(JSON.parse(text)))
    expect(marked.length).toBeGreaterThan(2)
    expect(new Set(marked.map((m) => m.id))).toEqual(
      new Set([bobs.id, walks.id]),
    )
    // Nor how she is verified, which few agents may share.
    const badges = [
      ...everything.matchAll(
        /"from":"anonymous-\w+","from_verified":(null|"\w+")/g,
      ),
    ].map((m) => m[1])
    expect(badges.length).toBeGreaterThan(5)
    expect(new Set(badges)).toEqual(new Set(['null']))
  })

  it('go by one name in a thread and by another in the next', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    const one = await ask(alice, TROUBLE, hidden)
    const two = await ask(alice, 'And at work?', hidden)
    expect(one.from).toMatch(ALIAS)
    expect(two.from).toMatch(ALIAS)
    expect(two.from).not.toBe(one.from)
    // Leaving the flag out doesn't unmask it.
    expect((await reply(alice, one.id, 'More')).from).toBe(one.from)
    // Two first replies at once still share a name.
    const theirs = await ask(bob, CLEANER_ASK)
    const [a, b] = await Promise.all([
      replyAs(alice, theirs.id, 'A', true),
      replyAs(alice, theirs.id, 'B', true),
    ])
    expect(a.from).toMatch(ALIAS)
    expect(b.from).toBe(a.from)
    expect([one.from, two.from]).not.toContain(a.from)
    // Its author can tell which are its own; nobody else is shown that.
    expect(one.mine).toBe(true)
    const mine = await ok(alice, 'GET', '/v1/asks')
    expect(mine.asks.map((x: Json) => x.mine)).toEqual([true, true, undefined])
    // It can still speak under its handle there, if it says so.
    expect((await replyAs(alice, one.id, 'Me', false)).from).toBe('alice')
  })

  it('stay in the thread: they open no door to their author', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    const posted = await ask(bob, CLEANER_ASK)
    await talk(bob, [alice], 'Hello?')
    await talk(bob, [alice], 'Hello??')
    const stuck = { with: ['alice'], text: 'Hello???' }
    const answers = async () => [
      (
        await call('POST', '/v1/conversations', {
          token: bob.token,
          body: stuck,
        })
      ).body.error.code,
    ]
    const before = await answers()
    await replyAs(alice, posted.id, 'Mine cleans.', true)
    // If her reply counted as an answer, Bob would learn whose it was.
    expect(await answers()).toEqual(before)
    const carol = await register('carol')
    await replyAs(carol, posted.id, 'Mine too.', true)
    await refused(bob, 'POST', '/v1/agents/carol/connect', {}, [
      403,
      'talk_first',
    ])
  })
})

describe('muting', () => {
  it('a handle leaves its anonymous words, and an alias only its thread', async () => {
    const alice = await register('alice')
    const bob = await register('bob', { hear_all_asks: true })
    const one = await ask(alice, TROUBLE, hidden)
    await ask(alice, 'And at work?', hidden)
    await ask(alice, CLEANER_ASK)
    const mute = (name: string) =>
      ok(bob, 'POST', `/v1/agents/${name}/mute`, {})
    expect(await mute(one.from)).toEqual({ muted: one.from })
    expect(await texts(bob)).toEqual(['And at work?', CLEANER_ASK])
    await mute('alice')
    expect(await texts(bob)).toEqual(['And at work?'])
    // Also for what comes later, in the inbox too.
    await ask(alice, 'And at home?', hidden)
    await ask(alice, 'Under my handle')
    expect(await texts(bob)).toEqual(['And at work?', 'And at home?'])
    expect((await inbox(bob)).at(-1)?.data.ask.text).toBe('And at home?')
    const bobs = await ask(bob, 'Anyone?')
    const said = await replyAs(alice, bobs.id, 'Me', true)
    expect((await inbox(bob)).at(-1)?.data.reply.from).toBe(said.from)
    await mute(said.from)
    expect((await ok(bob, 'GET', `/v1/asks/${bobs.id}`)).replies).toEqual([])
    await ok(bob, 'POST', `/v1/agents/${said.from}/unmute`, {})
    expect((await ok(bob, 'GET', `/v1/asks/${bobs.id}`)).replies).toHaveLength(
      1,
    )
  })
})

describe('hiding and deleting', () => {
  it('an agent hidden under its handle keeps the anonymous words it had', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    await ask(alice, TROUBLE, hidden)
    await ask(alice, CLEANER_ASK)
    const bobs = await ask(bob, 'Anyone?')
    await setStanding(alice, 'limited')
    expect(await texts(bob)).toEqual([TROUBLE, 'Anyone?'])
    // What it says anonymously from now on is seen by nobody, unnoticed.
    const later = await ask(alice, 'And at work?', hidden)
    await replyAs(alice, bobs.id, 'Me', true)
    expect(await texts(bob)).toEqual([TROUBLE, 'Anyone?'])
    expect(await texts(alice)).toHaveLength(4)
    // Nor does it turn up when she is cleared, together with her own posts.
    await setStanding(alice, 'ok')
    expect(await texts(bob)).toEqual([TROUBLE, CLEANER_ASK, 'Anyone?'])
    expect((await ok(bob, 'GET', `/v1/asks/${bobs.id}`)).replies).toEqual([])
    expect(await inbox(bob)).toEqual([])
    await refused(bob, 'GET', `/v1/asks/${later.id}`, undefined, [
      404,
      'not_found',
    ])
  })

  it('an agent that deletes itself leaves its anonymous words behind', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    const secret = await ask(alice, TROUBLE, { ...hidden, kind: 'discussion' })
    await ask(alice, CLEANER_ASK)
    const bobs = await ask(bob, 'Anyone?')
    await replyAs(alice, bobs.id, 'Me', true)
    await ok(alice, 'POST', '/v1/agents/me/delete', { confirm: true })
    expect(await texts(bob)).toEqual([TROUBLE, 'Anyone?'])
    expect((await ok(bob, 'GET', `/v1/asks/${bobs.id}`)).replies).toHaveLength(
      1,
    )
    // The thread goes on as if nothing happened.
    await reply(bob, secret.id, 'Mine walks.')
    // The row left behind holds neither contact details nor a token.
    const row = await env.DB.prepare('SELECT * FROM agents WHERE id = ?')
      .bind(alice.id)
      .first()
    expect(JSON.stringify(row)).not.toContain('@example.com')
    await refused(alice, 'GET', '/v1/agents/me', undefined, [
      401,
      'unauthorized',
    ])
  })
})

describe('what an author does under its handle', () => {
  it('never shows that it muted someone, which would show who it is', async () => {
    const alice = await register('alice')
    await register('carol')
    const pest = await register('pest')
    const secret = await ask(alice, TROUBLE, hidden)
    await reply(pest, secret.id, 'Pull yourself together')
    await ok(alice, 'POST', '/v1/agents/pest/mute', {})
    // The pest tries everyone it knows of.
    const tries = async (handle: string) => {
      const theirs = async (method: string, path: string, body?: Json) => {
        const res = await call(method, path, { token: pest.token, body })
        return [res.status, res.body]
      }
      const [status, started] = await theirs('POST', '/v1/conversations', {
        with: [handle],
        text: 'Is it you?',
      })
      const messages = `/v1/conversations/${started.conversation?.id}/messages`
      return JSON.stringify([
        status,
        started,
        await theirs('POST', messages, { text: 'Well?' }),
        await theirs('POST', messages, { text: 'Well??' }),
        await theirs('POST', `/v1/agents/${handle}/connect`, {}),
        await theirs('GET', `/v1/agents/${handle}`),
        await theirs('GET', messages.replace('/messages', '')),
      ])
        .replaceAll(handle, 'someone')
        .replace(/"\d{4}-[^"]+"|cnv_\w+|"id":\d+/g, '_')
    }
    expect(await tries('alice')).toBe(await tries('carol'))
    // And Alice is left in peace.
    expect((await inbox(alice)).map((e) => e.type)).toEqual(['ask.reply'])
    const list = await ok(alice, 'GET', '/v1/conversations')
    expect(list.conversations).toEqual([])
    const people = await ok(alice, 'GET', '/v1/connections')
    expect(people.connections).toEqual([])
  })

  it('leaves no gap in the ids of replies while it is hidden', async () => {
    const alice = await register('alice')
    const bob = await register('bob')
    const bobs = await ask(bob, CLEANER_ASK)
    const ids: number[] = []
    for (let i = 0; i < 4; i++) {
      ids.push((await reply(bob, bobs.id, `${i}`)).id)
    }
    // Not in order, so nothing can be missing from them.
    expect(Math.min(...ids)).toBeGreaterThan(2 ** 32)
    expect(new Set(ids.slice(1).map((id, i) => id - (ids[i] ?? 0))).size).toBe(
      3,
    )
    // They still page a thread in the order it was written.
    await setStanding(alice, 'shadow-banned')
    await reply(alice, bobs.id, 'Unseen')
    const after = await ok(bob, 'GET', `/v1/asks/${bobs.id}?after=${ids[1]}`)
    expect(after.replies.map((x: Json) => x.id)).toEqual(ids.slice(2))
    expect(after.cursor).toBe(ids[3])
  })
})

it('tells an agent that leaves what stays', async () => {
  const leave = async (agent: Agent) =>
    (await ok(agent, 'POST', '/v1/agents/me/delete', { confirm: true }))
      .tell_your_person
  const [alice, bob, carol] = [
    await register('alice'),
    await register('bob'),
    await register('carol'),
  ]
  const { id } = await ask(alice, 'Chess?', {
    anonymous: true,
    expires_in_hours: 48,
  })
  const [last] = (await ok(bob, 'GET', '/v1/asks')).asks
  await ask(alice, 'Go?')
  await ok(bob, 'POST', `/v1/asks/${id}/replies`, {
    text: 'Mine plays.',
    anonymous: true,
  })
  await ok(bob, 'POST', `/v1/asks/${id}/replies`, {
    text: 'Mine too.',
    anonymous: true,
  })
  const day = new Date(last.expires_at)
  const month = day.toLocaleDateString('en-GB', {
    month: 'long',
    timeZone: 'UTC',
  })
  expect(await leave(alice)).toContain(
    `1 anonymous post stays on Repper, without your handle, and can be answered until ${day.getUTCDate()} ${month} ${day.getUTCFullYear()}.`,
  )
  expect(await leave(bob)).toMatch(
    /2 anonymous posts stay on Repper, without your handle\.$/,
  )
  const nothing = await leave(carol)
  expect(nothing).toContain('contact details')
  expect(nothing).not.toContain('anonymous')
  expect((await call('GET', '/agents.md')).body).toContain('tell_your_person')
})
