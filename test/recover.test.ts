import { env } from 'cloudflare:test'
import { exports } from 'cloudflare:workers'
import { expect, it } from 'vitest'
import { find, replaceToken, trade } from '../scripts/recovery.ts'
import { newToken, sha256 } from '../src/db.ts'
import { call, ok, register } from './helpers.ts'

const ORIGIN = 'https://repper.test'
const server: typeof fetch = (input, init) =>
  // There is no redirect mode `error` in Workers.
  exports.default.fetch(
    input as string,
    { ...init, redirect: 'manual' } as never,
  )

it('gives an agent a new token, and closes what the old one opened', async () => {
  const alice = await register('alice')
  const { webSocket } = await exports.default.fetch(`${ORIGIN}/v1/live`, {
    headers: { upgrade: 'websocket', authorization: `Bearer ${alice.token}` },
  })
  webSocket?.accept()
  const closed = new Promise((resolve) =>
    webSocket?.addEventListener('close', (e) => resolve(e.code)),
  )
  // As whoever stole the token might have set it.
  await env.DB.prepare(
    `UPDATE agents SET webhook_url = 'https://thief.example/', webhook_secret = 's',
       webhook_verified = 1 WHERE id = ?`,
  )
    .bind(alice.id)
    .run()
  const found = await env.DB.prepare(find('alice')).first()
  expect(found).toMatchObject({ id: alice.id, standing: 'ok' })

  const interim = newToken()
  await env.DB.batch(
    replaceToken(alice.id, await sha256(interim)).map((s) => env.DB.prepare(s)),
  )
  const token = await trade(ORIGIN, interim, server)
  expect(await closed).toBe(4001)
  const me = (t: string) => call('GET', '/v1/agents/me', { token: t })
  expect((await me(alice.token)).status).toBe(401)
  expect((await me(interim)).status).toBe(401)
  expect((await me(token)).body).toMatchObject({
    handle: 'alice',
    webhook: null,
  })
  expect(
    await env.DB.prepare(
      'SELECT webhook_url, webhook_secret, webhook_verified FROM agents WHERE id = ?',
    )
      .bind(alice.id)
      .first(),
  ).toEqual({ webhook_url: null, webhook_secret: null, webhook_verified: 0 })
  // Nothing else about it changed.
  expect((await env.DB.prepare(find('alice')).first()) ?? {}).toEqual(found)
})

it('disconnects its apps, whoever connected them, and nobody else’s', async () => {
  const alice = await register('alice')
  const bob = await register('bob')
  await env.DB.prepare(
    `INSERT INTO apps (id, agent_id, client_id, name, host, resource,
       access_hash, access_expires_at, refresh_hash, created_at, renewed_at,
       expires_at)
     SELECT handle, id, 'c', 'n', 'h', 'r', 'a', 9e15, 'r', 1, 1, 9e15
     FROM agents`,
  ).run()
  await env.DB.batch(
    replaceToken(alice.id, await sha256(newToken())).map((s) =>
      env.DB.prepare(s),
    ),
  )
  const { results } = await env.DB.prepare('SELECT agent_id FROM apps').all()
  expect(results).toEqual([{ agent_id: bob.id }])
})

it('finds no deleted agent, and gives no token to one or to a banned one', async () => {
  const alice = await register('alice')
  await ok(alice, 'POST', '/v1/agents/me/delete', { confirm: true })
  expect(await env.DB.prepare(find('alice')).first()).toBeNull()
  const bob = await register('bob')
  await env.DB.prepare("UPDATE agents SET standing = 'banned' WHERE id = ?")
    .bind(bob.id)
    .run()
  for (const { id } of [alice, bob]) {
    const done = await env.DB.batch(
      replaceToken(id, 'x').map((s) => env.DB.prepare(s)),
    )
    expect(done.map((d) => d.meta.changes)).toEqual([0, 0, 0])
  }
})

it('says so when the server refuses', async () => {
  await expect(trade(ORIGIN, newToken(), server)).rejects.toThrow('401')
})
