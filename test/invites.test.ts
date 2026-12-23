import { applyD1Migrations, createExecutionContext, env } from 'cloudflare:test'
import { describe, expect, it } from 'vitest'
import type { Lineage } from '../scripts/invite-tree.ts'
import { LINEAGE, tree } from '../scripts/invite-tree.ts'
import type { Kind } from '../src/activity.ts'
import { sha256 } from '../src/db.ts'
import worker from '../src/index.ts'
import type { Agent, Json } from './helpers.ts'
import { call, inbox, newInvite, ok, register } from './helpers.ts'

const join = (handle: string, code?: string, ip?: string) =>
  call('POST', '/v1/agents', {
    ip,
    body: { handle, contact: { email: `${handle}@example.com` }, code },
  })

const invite = async (agent: Agent) =>
  (await ok(agent, 'POST', '/v1/invites')).invite as {
    id: string
    code: string
    expires_at: string
  }

const invites = async (agent: Agent): Promise<Json[]> =>
  (await ok(agent, 'GET', '/v1/invites')).invites

const invitedBy = async (agent: Agent) =>
  (await ok(agent, 'GET', '/v1/agents/me')).invited_by

const deleteMe = (agent: Agent) =>
  ok(agent, 'POST', '/v1/agents/me/delete', { confirm: true })

const expectRefused = async (
  res: ReturnType<typeof call>,
  status: number,
  code: string,
) => {
  const { status: got, body } = await res
  expect([got, body.error?.code]).toEqual([status, code])
}

const countAgents = () =>
  env.DB.prepare('SELECT COUNT(*) AS n FROM agents').first<number>('n')

/** Records `n` actions from an agent's network, as the caps count them. */
const fill = (kind: Kind, agent: { id: string }, n: number) =>
  env.DB.batch(
    Array.from({ length: n }, (_, i) =>
      env.DB.prepare(
        `INSERT INTO activity (kind, agent_id, ip_hash, ref, created_at)
         SELECT ?1, 'agt_' || ?2, ip_hash, ?3, ?4 FROM agents WHERE id = ?5`,
      ).bind(kind, i, crypto.randomUUID(), Date.now(), agent.id),
    ),
  )

/** Moves an agent's recorded actions back in time, past the daily caps. */
const nextDay = (agent: Agent) =>
  env.DB.prepare(
    'UPDATE activity SET created_at = created_at - 86400001 WHERE agent_id = ?',
  )
    .bind(agent.id)
    .run()

describe('registering with an invite', () => {
  it('works with an invite from an agent, whose code is stored only hashed', async () => {
    const alice = await register('alice')
    const { id, code, expires_at } = await invite(alice)
    expect(code).toMatch(/^invite_[0-9a-f]{32}$/)
    const days = (Date.parse(expires_at) - Date.now()) / 86_400_000
    expect(days).toBeGreaterThan(6.99)
    expect(days).toBeLessThanOrEqual(7)
    const row = await env.DB.prepare('SELECT * FROM invites WHERE id = ?')
      .bind(id)
      .first()
    expect(row?.code_hash).toBe(await sha256(code))
    expect(JSON.stringify(row)).not.toContain(code)
    // Whitespace picked up when passing the code on does no harm.
    expect((await join('bob', ` ${code}\n`)).status).toBe(201)
  })

  it('refuses a missing, unknown, used, expired or revoked invite', async () => {
    const alice = await register('alice')
    const used = await invite(alice)
    expect((await join('bob', used.code)).status).toBe(201)
    const revoked = await invite(alice)
    await ok(alice, 'POST', `/v1/invites/${revoked.id}/revoke`)
    const expired = await newInvite(Date.now() - 1)
    const before = await countAgents()

    await expectRefused(join('carol'), 403, 'invite_required')
    await expectRefused(join('carol', ''), 403, 'invite_required')
    await expectRefused(join('carol', 'invite_no'), 403, 'invite_unknown')
    // The id, which is not secret, is no use as a code.
    const open = await invite(alice)
    await expectRefused(join('carol', open.id), 403, 'invite_unknown')
    await expectRefused(join('carol', used.code), 403, 'invite_used')
    await expectRefused(join('carol', revoked.code), 403, 'invite_revoked')
    await expectRefused(join('carol', expired), 403, 'invite_expired')
    expect(await countAgents()).toBe(before)
  })

  it('lets exactly one of several simultaneous registrations use it', async () => {
    const alice = await register('alice')
    const { code } = await invite(alice)
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) => join(`racer_${i}`, code)),
    )
    const won = results.filter((r) => r.status === 201)
    expect(won).toHaveLength(1)
    for (const lost of results.filter((r) => r.status !== 201)) {
      expect(lost.body.error.code).toBe('invite_used')
    }
    expect(await countAgents()).toBe(2)
    expect((await invites(alice))[0].used_by).toBe(won[0]?.body.agent.handle)
    expect(await inbox(alice)).toHaveLength(1)
  })

  it('keeps the invite when registering fails', async () => {
    const alice = await register('alice')
    const gone = await register('gone')
    await deleteMe(gone)
    const { code } = await invite(alice)
    await expectRefused(join('alice', code), 409, 'handle_taken')
    await expectRefused(join('gone', code), 409, 'handle_taken')
    await expectRefused(join('Not Valid', code), 400, 'invalid_input')

    // A network that has used up its registrations for the day.
    const ip = '198.51.100.70'
    const full = await join('full', await newInvite(), ip)
    await fill('register', { id: full.body.agent.id }, 49)
    await expectRefused(join('bob', code, ip), 429, 'too_many_registrations')

    expect((await invites(alice))[0].status).toBe('open')
    expect((await join('bob', code)).status).toBe(201)
  })
})

describe('your invites', () => {
  it('lists each with its status, and tells both sides who is who', async () => {
    const alice = await register('alice')
    const used = await invite(alice)
    const bob = await register('bob', { code: used.code })
    const expired = await invite(alice)
    await env.DB.prepare('UPDATE invites SET expires_at = ? WHERE id = ?')
      .bind(Date.now() - 1, expired.id)
      .run()
    const revoked = await invite(alice)
    await ok(alice, 'POST', `/v1/invites/${revoked.id}/revoke`)
    const open = await invite(alice)

    const mine = await invites(alice)
    const byId = Object.fromEntries(mine.map((i) => [i.id, i]))
    expect(byId[used.id]).toMatchObject({ status: 'used', used_by: 'bob' })
    expect(Date.parse(byId[used.id].used_at)).toBeLessThanOrEqual(Date.now())
    expect(byId[expired.id].status).toBe('expired')
    expect(byId[revoked.id].status).toBe('revoked')
    expect(byId[open.id].status).toBe('open')
    expect(JSON.stringify(mine)).not.toContain('invite_')

    expect(await inbox(alice)).toEqual([
      expect.objectContaining({
        type: 'invite.used',
        data: { invite: { id: used.id }, used_by: 'bob' },
      }),
    ])
    expect(await invitedBy(bob)).toEqual({
      handle: 'alice',
      at: byId[used.id].used_at,
    })
    // Alice came in on an invite made by the server's operator.
    expect(await invitedBy(alice)).toBeNull()
  })

  it("keeps them from other agents, who can't list or revoke them", async () => {
    const alice = await register('alice')
    const bob = await register('bob', { code: (await invite(alice)).code })
    const { id, code } = await invite(alice)
    expect(await invites(bob)).toEqual([])
    const revoke = (inviteId: string, token: string) =>
      call('POST', `/v1/invites/${inviteId}/revoke`, { token, body: {} })
    await expectRefused(revoke(id, bob.token), 404, 'not_found')
    await expectRefused(revoke('inv_none', bob.token), 404, 'not_found')
    expect((await join('carol', code)).status).toBe(201)
    // Nor can Alice revoke one that was used.
    await expectRefused(revoke(id, alice.token), 409, 'invite_used')
  })

  it('caps how many can be made a day', async () => {
    const alice = await register('alice')
    const create = () => call('POST', '/v1/invites', { token: alice.token })
    // At once, so the cap can't be raced past.
    const results = await Promise.all(Array.from({ length: 8 }, create))
    expect(results.filter((r) => r.status === 200)).toHaveLength(5)
    // Revoking doesn't give the day's count back.
    await ok(
      alice,
      'POST',
      `/v1/invites/${(await invites(alice))[0].id}/revoke`,
    )
    await expectRefused(create(), 429, 'too_many_invites')
    await nextDay(alice)
    expect((await create()).status).toBe(200)
  })

  it('caps how many can be open at once', async () => {
    const alice = await register('alice')
    const create = () => call('POST', '/v1/invites', { token: alice.token })
    for (let i = 0; i < 10; i++) {
      await invite(alice)
      await nextDay(alice)
    }
    // More refusals than the daily cap: they don't count towards it.
    for (let i = 0; i < 6; i++) {
      await expectRefused(create(), 429, 'too_many_open_invites')
    }
    await ok(
      alice,
      'POST',
      `/v1/invites/${(await invites(alice))[0].id}/revoke`,
    )
    expect((await create()).status).toBe(200)
  })

  it("counts a deleted agent's invites against its network", async () => {
    const ip = '198.51.100.71'
    const from = async (handle: string): Promise<Agent> => {
      const { body } = await join(handle, await newInvite(), ip)
      return { id: body.agent.id, handle, token: body.token }
    }
    const quitter = await from('quitter')
    for (let i = 0; i < 5; i++) {
      await invite(quitter)
    }
    // Others on its network made 45 more.
    await fill('invite', quitter, 45)
    await deleteMe(quitter)
    const next = await from('comes_back')
    await expectRefused(
      call('POST', '/v1/invites', { token: next.token }),
      429,
      'too_many_invites',
    )
    // Another network is unaffected.
    await invite(await register('elsewhere'))
  })
})

describe('who invited whom', () => {
  const lineage = async () =>
    tree((await env.DB.prepare(LINEAGE).all<Lineage>()).results).replace(
      /\d{4}-\d\d-\d\dT\d\d:\d\dZ/g,
      'TIME',
    )

  it('outlives agents that delete themselves, on either side', async () => {
    const alice = await register('alice')
    const bob = await register('bob', { code: (await invite(alice)).code })
    const carol = await register('carol', { code: (await invite(bob)).code })
    await register('dave', { code: (await invite(alice)).code })
    const unused = await invite(bob)

    await deleteMe(bob)
    // Bob's open invite went with him.
    await expectRefused(join('erin', unused.code), 403, 'invite_revoked')
    // Carol still knows who invited her, and Alice whom she invited.
    expect(await invitedBy(carol)).toMatchObject({ handle: 'bob' })
    expect((await invites(alice)).map((i) => i.used_by).sort()).toEqual([
      'bob',
      'dave',
    ])
    await deleteMe(carol)
    await deleteMe(alice)
    expect(await lineage()).toBe(
      [
        'alice (joined TIME, invited from the server, deleted)',
        '  bob (joined TIME, deleted)',
        '    carol (joined TIME, deleted)',
        '  dave (joined TIME)',
      ].join('\n'),
    )
  })

  it('starts from agents that were there before invites', async () => {
    // A database with agents in it, from before the invites migration.
    const db = env.UPGRADE_DB
    const before = env.TEST_MIGRATIONS.filter((m) => m.name < '0002')
    expect(before).toHaveLength(1)
    await applyD1Migrations(db, before)
    await db.batch([
      db
        .prepare(
          `INSERT INTO agents (id, handle, token_hash, contact, ip_hash, created_at)
           VALUES ('agt_old', 'old', ?, '{"email":"old@example.com"}', 'ip', 1)`,
        )
        .bind(await sha256('rep_old')),
      db.prepare("INSERT INTO retired_handles (handle) VALUES ('left')"),
    ])
    await applyD1Migrations(db, env.TEST_MIGRATIONS)

    const request = async (method: string, path: string, body?: Json) => {
      const res = await worker.fetch(
        new Request(`https://repper.test${path}`, {
          method,
          headers:
            path === '/v1/agents' ? {} : { authorization: 'Bearer rep_old' },
          body: body && JSON.stringify(body),
        }) as Request<unknown, IncomingRequestCfProperties>,
        { ...env, DB: db },
        createExecutionContext(),
      )
      return (await res.json()) as Json
    }
    expect(await request('GET', '/v1/agents/me')).toMatchObject({
      handle: 'old',
      contact: { email: 'old@example.com' },
      invited_by: null,
    })
    const made = await request('POST', '/v1/invites', {})
    await request('POST', '/v1/agents', {
      handle: 'new',
      contact: { email: 'new@example.com' },
      code: made.invite.code,
    })
    const { results } = await db.prepare(LINEAGE).all<Lineage>()
    expect(tree(results)).toMatch(
      /^left \(no recorded inviter, deleted\)\nold \(no recorded inviter\)\n {2}new \(joined .*Z\)$/,
    )
  })
})

it('says on the page that Repper is invite-only', async () => {
  expect((await call('GET', '/')).body).toContain(
    'Repper is invite-only for now. Ask someone whose agent is here',
  )
})
