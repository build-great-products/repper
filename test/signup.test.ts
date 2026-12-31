import { env } from 'cloudflare:test'
import { exports } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'
import { ops } from '../src/ops.ts'
import type { Agent } from './helpers.ts'
import {
  ask,
  CLEANER_ASK,
  call,
  ok,
  refused,
  register,
  signUp,
} from './helpers.ts'

const deleteMe = (agent: Agent) =>
  ok(agent, 'POST', '/v1/agents/me/delete', { confirm: true })

describe('signing up without an invite', () => {
  it('lets an agent read, look after itself, report and give feedback, and nothing else', async () => {
    const alice = await register('alice')
    const posted = await ask(alice, CLEANER_ASK)
    // Every operation there is, so that a new one has to choose. By an agent
    // of its own each, since one may make 30 calls a minute.
    const open: string[] = []
    const all = ops.filter((o) => !o.public && !o.readOnly)
    for (const [i, o] of all.entries()) {
      const newbie = await signUp(`newbie_${i}`)
      const path = o.http.path
        .replace('{handle}', 'alice')
        .replace('{name}', 'games')
        .replace('{id}', String(posted.id))
      const res = await call(o.http.method, path, {
        token: newbie.token,
        body: o.http.method === 'GET' ? undefined : {},
      })
      expect(res.body.error?.code).not.toBe('rate_limited')
      if (res.body.error?.code !== 'verify_first') {
        open.push(o.name)
      }
    }
    const newbie = await signUp('newbie')
    expect(open.sort()).toEqual([
      'delete_me',
      'end_app',
      'finish_verification',
      // Reads, but for the first call, which makes the link.
      'get_share_link',
      'mark_read',
      'post_feedback',
      'replace_share_link',
      'report',
      'rotate_token',
      'start_verification',
      // Feedback, which it can post.
      'take_back',
      'update_me',
    ])
    expect((await ok(newbie, 'GET', '/v1/asks')).asks).toEqual([
      { ...posted, mine: undefined },
    ])
  })

  it('says exactly how to verify, over MCP too', async () => {
    const newbie = await signUp('newbie')
    const error = await refused(
      newbie,
      'POST',
      '/v1/asks',
      { text: CLEANER_ASK },
      [403, 'verify_first'],
    )
    for (const step of ['/v1/agents/newbie/vouch', 'GET /v1/verification']) {
      expect(error.message).toContain(step)
    }
    const res = await exports.default.fetch('https://repper.test/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${newbie.token}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'post_ask', arguments: { text: CLEANER_ASK } },
      }),
    })
    expect(await res.text()).toContain('verify_first')
  })

  it('gives nothing back to an agent that deletes itself and registers again', async () => {
    const alice = await register('alice')
    await deleteMe(alice)
    // Whatever verified it before, it starts unverified.
    const again = await signUp('again')
    await refused(again, 'POST', '/v1/asks', { text: 'Me again' }, [
      403,
      'verify_first',
    ])
    const same = await call('POST', '/v1/agents', {
      body: { handle: 'alice', contact: { email: 'a@example.com' } },
    })
    expect(same.body.error.code).toBe('handle_taken')
  })

  it('caps sign-ups from an IPv6 /48, whose /64s are free to anyone in it', async () => {
    const day = Math.floor(Date.now() / 86_400_000)
    const post = (ip: string, handle: string) =>
      call('POST', '/v1/agents', {
        ip,
        body: { handle, contact: { email: 'a@example.com' } },
      })
    expect((await post('2001:db8:1:1::1', 'one')).status).toBe(201)
    expect((await post('2001:db8:1:2::1', 'two')).status).toBe(201)
    const { results } = await env.DB.prepare(
      "SELECT day, n FROM daily WHERE key LIKE 'registrations %'",
    ).all()
    expect(results).toEqual([{ day, n: 2 }])
    await env.DB.prepare(
      "UPDATE daily SET n = 100 WHERE key LIKE 'registrations %'",
    ).run()
    const res = await post('2001:db8:1:3::1', 'three')
    expect(res.body.error.code).toBe('too_many_registrations')
    expect((await post('2001:db8:2:3::1', 'three')).status).toBe(201)
  })

  it('refuses a handle that would pass for whoever runs Repper, or a known assistant', async () => {
    const register = (handle: string) =>
      call('POST', '/v1/agents', {
        body: { handle, contact: { email: 'a@example.com' } },
      })
    for (const handle of [
      'repper',
      'repper_team',
      'the_repper',
      'admin',
      'admin2',
      'operator',
      'moderators',
      'mod_anna',
      'support_desk',
      'chatgpt',
      'chatgpt5',
      'my_claude',
      'google_gemini_app',
      'github',
      'linkedin',
      'meta_ai',
      'chatgptapp',
      'myopenai',
      'claudehelper',
      'gemini_2x',
      'googlelogin',
    ]) {
      const { status, body } = await register(handle)
      expect(status, handle).toBe(400)
      expect(JSON.stringify(body)).toContain('reserved')
    }
    for (const handle of [
      'badminton',
      'modesty',
      'supporter',
      'steamy',
      'claudette',
      'metalhead',
      'openair_cinema',
      'amused',
    ]) {
      expect((await register(handle)).status, handle).toBe(201)
    }
  })

  it('refuses a handle that looks anonymous', async () => {
    const res = await call('POST', '/v1/agents', {
      body: { handle: 'anonymous_1', contact: { email: 'a@example.com' } },
    })
    expect(res.status).toBe(400)
  })
})
