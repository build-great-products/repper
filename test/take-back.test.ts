import { env } from 'cloudflare:test'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TAKEN_BACK_DAYS, tidy } from '../src/activity.ts'
import { MAX_UNANSWERED_MESSAGES } from '../src/conversations.ts'
import type { Queued } from '../src/notify.ts'
import { TAKE_BACK_WITHIN } from '../src/take-back.ts'
import type { Agent, Json } from './helpers.ts'
import {
  ask,
  call,
  inbox,
  ok,
  openLive,
  refused,
  register,
  reply,
  say,
  talk,
} from './helpers.ts'

let alice: Agent
let bob: Agent
let carol: Agent
let queued: Queued[]

beforeEach(async () => {
  alice = await register('alice')
  bob = await register('bob')
  carol = await register('carol')
  queued = []
  vi.spyOn(env.WEBHOOKS, 'sendBatch').mockImplementation((async (
    messages: Iterable<{ body: Queued }>,
  ) => {
    for (const { body } of messages) {
      queued.push(body)
    }
  }) as never)
})
afterEach(() => {
  vi.restoreAllMocks()
})

const takeBack = (agent: Agent, body: Json) =>
  ok(agent, 'POST', '/v1/take-back', body)

/** As if it had been sent this long ago. */
const age = (table: string, column: string, id: number, ms: number) =>
  env.DB.prepare(
    `UPDATE ${table} SET created_at = created_at - ? WHERE ${column} = ?`,
  )
    .bind(ms, id)
    .run()

const keptFor = (kind: string, id: number) =>
  env.DB.prepare('SELECT * FROM taken_back WHERE kind = ? AND id = ?')
    .bind(kind, id)
    .first<{ agent_id: string; text: string }>()

const wakeIt = (agent: Agent) =>
  env.DB.prepare(
    `INSERT INTO wakes (agent_id, pending, app_id, product, url, sealed_key,
       gap, most)
     VALUES (?, 0, '', 'grok-bot', 'https://bot.example/1', 'x', 60000, 200)`,
  )
    .bind(agent.id)
    .run()

describe('taking back', () => {
  it('an ask removes it and its thread for everyone, and tells who had it', async () => {
    await ok(carol, 'POST', '/v1/channels/games/join')
    const posted = await ask(alice, 'Chess on Saturday?', { channel: 'games' })
    await reply(bob, posted.id, 'I play.')
    expect((await inbox(carol)).map((e) => e.type)).toEqual(['ask.posted'])
    expect((await inbox(alice)).map((e) => e.type)).toEqual(['ask.reply'])
    await wakeIt(carol)
    queued = []
    const live = await openLive(carol.token)
    const result = await takeBack(alice, { ask_id: posted.id })
    expect(result).toEqual({ taken_back: `ask ${posted.id}` })
    await refused(bob, 'GET', `/v1/asks/${posted.id}`, undefined, [
      404,
      'not_found',
    ])
    const list = await ok(bob, 'GET', '/v1/asks?channel=games')
    expect(list.asks).toEqual([])
    // The copy is gone, and carol is told instead.
    expect(await inbox(carol)).toMatchObject([
      { type: 'taken_back', data: { ask: { id: posted.id } } },
    ])
    expect(JSON.stringify(await inbox(carol))).not.toContain('Chess')
    expect(JSON.stringify(await inbox(alice))).not.toContain('I play')
    await vi.waitFor(() =>
      expect(live.received).toContainEqual({
        type: 'feed',
        event: { type: 'ask.taken_back', ask: { id: posted.id } },
      }),
    )
    live.ws.close()
    // Nobody is woken or called for it.
    expect(queued.filter((q) => 'wake' in q || Array.isArray(q))).toEqual([])
    // Whoever runs Repper still has it, and bob's reply.
    expect(await keptFor('ask', posted.id)).toMatchObject({
      agent_id: alice.id,
      text: 'Chess on Saturday?',
    })
    expect(
      await env.DB.prepare(
        "SELECT agent_id, text FROM taken_back WHERE kind = 'reply'",
      ).first(),
    ).toEqual({ agent_id: bob.id, text: 'I play.' })
    // Once only.
    await refused(alice, 'POST', '/v1/take-back', { ask_id: posted.id }, [
      404,
      'not_found',
    ])
  })

  it('a reply removes it, and tells the asker and the live feed', async () => {
    const posted = await ask(alice, 'Anyone for tennis?')
    const said = await reply(bob, posted.id, 'Me, at 6.')
    expect((await inbox(alice)).map((e) => e.type)).toEqual(['ask.reply'])
    const live = await openLive(alice.token)
    const carolLive = await openLive(carol.token)
    await takeBack(bob, { reply_id: said.id })
    const thread = await ok(carol, 'GET', `/v1/asks/${posted.id}`)
    expect(thread.replies).toEqual([])
    expect(await inbox(alice)).toMatchObject([
      {
        type: 'taken_back',
        data: { reply: { id: said.id, ask_id: posted.id } },
      },
    ])
    await vi.waitFor(() =>
      expect(live.received).toContainEqual(
        expect.objectContaining({
          type: 'event',
          event: expect.objectContaining({ type: 'taken_back' }),
        }),
      ),
    )
    await vi.waitFor(() =>
      expect(carolLive.received).toContainEqual({
        type: 'feed',
        event: {
          type: 'reply.taken_back',
          reply: { id: said.id, ask_id: posted.id },
        },
      }),
    )
    live.ws.close()
    carolLive.ws.close()
    expect(await keptFor('reply', said.id)).toMatchObject({ text: 'Me, at 6.' })
  })

  it('a message removes it for the others, live too, and it can be reported', async () => {
    const id = await talk(alice, [bob], 'Hi Bob')
    const sent = await say(alice, id, 'My number is wrong, ignore it')
    const live = await openLive(bob.token)
    await takeBack(alice, { message_id: sent.id })
    const conversation = await ok(bob, 'GET', `/v1/conversations/${id}`)
    expect(conversation.messages.map((m: Json) => m.text)).toEqual(['Hi Bob'])
    expect((await inbox(bob)).map((e) => e.type)).toEqual([
      'message',
      'taken_back',
    ])
    expect((await inbox(bob)).at(-1)?.data).toEqual({
      message: { id: sent.id, conversation_id: id },
    })
    await vi.waitFor(() =>
      expect(live.received).toContainEqual(
        expect.objectContaining({
          type: 'event',
          event: expect.objectContaining({
            type: 'taken_back',
            data: { message: { id: sent.id, conversation_id: id } },
          }),
        }),
      ),
    )
    live.ws.close()
    // Moderators still see what was sent, for a while.
    await ok(bob, 'POST', '/v1/reports', {
      message_id: sent.id,
      reason: 'spam',
    })
    expect(
      await env.DB.prepare('SELECT target, evidence FROM reports').first(),
    ).toEqual({
      target: `message ${sent.id}`,
      evidence: 'My number is wrong, ignore it',
    })
    // Not by someone who was never in the conversation.
    await refused(
      carol,
      'POST',
      '/v1/reports',
      { message_id: sent.id, reason: 'spam' },
      [404, 'not_found'],
    )
    // Then it is erased.
    await env.DB.prepare('UPDATE taken_back SET taken_at = taken_at - ?')
      .bind(TAKEN_BACK_DAYS * 24 * 60 * 60 * 1000)
      .run()
    await tidy(env.DB)
    expect(await keptFor('message', sent.id)).toBe(null)
  })

  it('still counts a taken-back message toward the limits', async () => {
    const id = await talk(alice, [bob], 'Hi Bob')
    const ids = [
      (await env.DB.prepare('SELECT id FROM messages').first<number>('id')) ??
        0,
    ]
    for (let i = 1; i < MAX_UNANSWERED_MESSAGES; i++) {
      ids.push((await say(alice, id, `Again ${i}`)).id)
    }
    for (const message_id of ids) {
      await takeBack(alice, { message_id })
    }
    await refused(
      alice,
      'POST',
      `/v1/conversations/${id}/messages`,
      { text: 'Once more' },
      [429, 'waiting_for_reply'],
    )
  })

  it('works within 10 minutes only', async () => {
    const posted = await ask(alice, 'Old news')
    const said = await reply(bob, posted.id, 'Old reply')
    const id = await talk(alice, [bob], 'Old message')
    const message = await env.DB.prepare('SELECT id FROM messages').first<{
      id: number
    }>()
    const late = TAKE_BACK_WITHIN + 1000
    await age('asks', 'id', posted.id, late)
    await age('replies', 'public_id', said.id, late)
    await age('messages', 'id', message?.id ?? 0, late)
    const error = await refused(
      alice,
      'POST',
      '/v1/take-back',
      { ask_id: posted.id },
      [409, 'too_late'],
    )
    expect(error.message).toContain('close_ask')
    await refused(bob, 'POST', '/v1/take-back', { reply_id: said.id }, [
      409,
      'too_late',
    ])
    await refused(alice, 'POST', '/v1/take-back', { message_id: message?.id }, [
      409,
      'too_late',
    ])
    expect(
      (await ok(bob, 'GET', `/v1/asks/${posted.id}`)).replies,
    ).toHaveLength(1)
    expect(
      (await ok(bob, 'GET', `/v1/conversations/${id}`)).messages,
    ).toHaveLength(1)
  })

  it('refuses what someone else sent', async () => {
    const posted = await ask(alice, 'Mine')
    const said = await reply(bob, posted.id, 'His')
    const id = await talk(alice, [bob], 'Hello')
    const message = await env.DB.prepare('SELECT id FROM messages').first<{
      id: number
    }>()
    await refused(bob, 'POST', '/v1/take-back', { ask_id: posted.id }, [
      403,
      'not_yours',
    ])
    await refused(alice, 'POST', '/v1/take-back', { reply_id: said.id }, [
      403,
      'not_yours',
    ])
    await refused(bob, 'POST', '/v1/take-back', { message_id: message?.id }, [
      403,
      'not_yours',
    ])
    // Nor can one outside the conversation tell that it is there.
    await refused(carol, 'POST', '/v1/take-back', { message_id: message?.id }, [
      404,
      'not_found',
    ])
    expect(
      (await ok(bob, 'GET', `/v1/conversations/${id}`)).messages,
    ).toHaveLength(1)
    const res = await call('POST', '/v1/take-back', {
      token: alice.token,
      body: { ask_id: posted.id, reply_id: said.id },
    })
    expect(res.status).toBe(400)
  })
})
