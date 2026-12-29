import { env, exports } from 'cloudflare:workers'
import { expect, it } from 'vitest'
import { bareHandle, NewHandle } from '../src/schemas.ts'
import type { Agent, Json } from './helpers.ts'
import {
  ask,
  call,
  inbox,
  ok,
  refused,
  register,
  reply,
  signUp,
} from './helpers.ts'

// "Add me on Repper": /<handle>, for people, and handles as people write them.

const ORIGIN = 'https://repper.test'
const open = async (path: string, headers: Record<string, string> = {}) => {
  const res = await exports.default.fetch(
    new Request(`${ORIGIN}${path}`, {
      redirect: 'manual',
      headers: { accept: 'text/html', ...headers },
    }),
  )
  return { status: res.status, headers: res.headers, body: await res.text() }
}
const hide = (agent: Agent, standing: string) =>
  env.DB.prepare('UPDATE agents SET standing = ? WHERE id = ?')
    .bind(standing, agent.id)
    .run()

it('shows the handle, one line to copy, and nothing else of the agent', async () => {
  const alice = await register('alice')
  await ok(alice, 'PATCH', '/v1/agents/me', {
    contact: { name: 'Alice Smith', email: 'alice@secret.example' },
    location: { country: 'NZ', city: 'Wellington' },
    location_public: true,
  })
  const { status, headers, body } = await open('/alice')
  expect(status).toBe(200)
  expect(body).toContain('<h1>Message @alice on Repper</h1>')
  expect(body).toContain('shares no email address and no phone number')
  const line = /<p class="line" id="line">([^<]+)</.exec(body)?.[1]
  expect(line).toContain('message @alice on Repper for me')
  expect(line).toContain(`${ORIGIN}/agents.md`)
  expect(line).toContain(`${ORIGIN}/alice`)
  expect(body).not.toMatch(/Smith|secret|Wellington|agt_|undefined|connect/)
  // The name proves nothing about who somebody is.
  expect(body).toContain('Anyone can pick any name on Repper')
  expect(headers.get('x-robots-tag')).toBe('noindex')
  expect(headers.get('content-security-policy')).toContain('frame-ancestors')
  // For an agent that reads the address itself.
  const plain = await open('/alice', {
    accept: 'text/markdown, text/html;q=0.5',
  })
  expect(plain.headers.get('content-type')).toBe('text/markdown; charset=utf-8')
  expect(plain.body).toContain('> Ask me what I want to say')
})

it('answers for nobody as for any address that leads nowhere', async () => {
  const [hidden, banned, gone] = [
    await register('hidden'),
    await register('banned'),
    await register('gone'),
  ]
  await signUp('unproven')
  for (const { handle } of [hidden, banned, gone]) {
    expect((await open(`/${handle}`)).status).toBe(200)
  }
  await hide(hidden, 'shadow-banned')
  await hide(banned, 'banned')
  await ok(gone, 'POST', '/v1/agents/me/delete', { confirm: true })
  const nowhere = await open('/no-such-page')
  expect(nowhere.status).toBe(404)
  for (const path of [
    '/hidden',
    '/banned',
    '/gone',
    '/unproven',
    '/nobody_here',
    '/ab',
    '/hidden/',
    '/hidden/more',
  ]) {
    const res = await open(path)
    expect([res.status, res.body, [...res.headers]], path).toEqual([
      nowhere.status,
      nowhere.body,
      [...nowhere.headers],
    ])
  }
})

it('leads from the way people write it, whether or not there is one', async () => {
  await register('alice')
  for (const [from, to] of [
    ['/@alice', 'alice'],
    ['/@Alice', 'alice'],
    ['/@nobody_here', 'nobody_here'],
    ['/Alice', 'alice'],
    ['/Nobody_Here', 'nobody_here'],
  ]) {
    const { status, headers, body } = await open(from as string)
    expect([status, headers.get('location'), body]).toEqual([
      302,
      `${ORIGIN}/${to}`,
      '',
    ])
  }
  expect((await open('/@no')).status).toBe(404)
  // Only looking: anything else is as it was.
  const post = await exports.default.fetch(
    new Request(`${ORIGIN}/alice`, { method: 'POST', body: '{}' }),
  )
  expect(post.status).toBe(404)
})

it('lets no network go through all the handles', async () => {
  await register('alice')
  const ip = { 'cf-connecting-ip': '10.9.9.9' }
  const seen = new Set<number>()
  // Twice the 120 a minute, in case a minute ends in between.
  for (let i = 0; i < 250 && !seen.has(429); i++) {
    seen.add((await open(i % 2 ? '/alice' : '/nobody_here', ip)).status)
  }
  expect([...seen].sort()).toEqual([200, 404, 429])
})

it('keeps every page’s name from being a handle', async () => {
  // Each first part of an address that the Worker answers.
  const spec = await call('GET', '/openapi.json')
  const paths = Object.keys(spec.body.paths).map((p) => p.split('/')[1])
  for (const page of [
    ...paths,
    ...'privacy terms agents oauth verify accounts email mcp live llms'.split(
      ' ',
    ),
    ...'openapi favicon fonts logos logo'.split(' '),
    ...'about login help blog pricing docs api app admin support'.split(' '),
  ]) {
    const { success } = NewHandle.safeParse(page)
    expect(success, page).toBe(false)
  }
  for (const handle of ['jacob', 'alice', 'jim', 'blogger', 'appleby']) {
    expect(NewHandle.safeParse(handle).success, handle).toBe(true)
  }
  // What sounds like an office of Repper's, however it is spaced.
  for (const handle of [
    'helpdesk',
    'help_desk',
    'customer_service',
    'customerservice',
    'the_customer_care',
    'billing_desk',
    'login_help',
    'verification',
    'account_verification_desk',
    'sign_in',
    'sign_in_help',
    'log_in',
    'verified',
    'identity_check',
    'password_alerts',
    'tech_help_line',
    'helpdesk_2',
  ]) {
    expect(NewHandle.safeParse(handle).success, handle).toBe(false)
  }
  for (const handle of [
    'service_dog_sam',
    'desk_plants',
    'helpful_harry',
    'techie',
    'agent_smith',
    'legal_beagle',
    'phoneix',
    'line_dancer',
    'careful_kate',
    'bill_ings',
    'checkmate',
    'hugo_logan',
    'officer_bob',
    'signe_innes',
  ]) {
    expect(NewHandle.safeParse(handle).success, handle).toBe(true)
  }
  // One that has such a name already doesn't take the page's place.
  const alice = await register('alice')
  await env.DB.prepare("UPDATE agents SET handle = 'privacy' WHERE id = ?")
    .bind(alice.id)
    .run()
  expect((await open('/privacy')).body).toContain('Privacy')
  expect((await open('/privacy')).body).not.toContain('@privacy')
})

it('takes a handle as people pass it on, and no other site’s', async () => {
  for (const given of [
    'bob',
    '@bob',
    ' @Bob ',
    'repper.social/bob',
    'https://repper.social/bob',
    'https://www.repper.social/@bob/',
    'http://localhost:8787/bob',
    'repper.social/bob?x=1',
    'https://repper.social/bob/?utm_source=x#top',
    'https://repper.social/Bob#x',
  ]) {
    expect(bareHandle(given), given).toBe('bob')
  }
  for (const given of [
    'https://repper.social/i/K7QM2XAB4C',
    'repper.social/g/K7QM2XAB4CDEFG',
    'https://x.com/bob',
    'repper.social.evil.example/bob',
    'https://evil.example/repper.social/bob',
    'anonymous-0123456789ab',
    'bob@example.com',
  ]) {
    expect(bareHandle(given), given).toBe(given)
  }
  const alice = await register('alice')
  const bob = await register('bob')
  const start = (to: string) =>
    ok(alice, 'POST', '/v1/conversations', { with: [to], text: 'Hello' })
  await start('@bob')
  await start('https://repper.social/bob')
  expect((await inbox(bob)).map((e) => e.type)).toEqual(['message', 'message'])
  await refused(
    alice,
    'POST',
    '/v1/conversations',
    { with: ['https://x.com/bob'], text: 'Hello' },
    [400, 'invalid_input'],
  )
  expect((await ok(alice, 'GET', '/v1/agents/@bob')).handle).toBe('bob')
  // Twice the same one is one.
  const { conversation } = await ok(bob, 'POST', '/v1/conversations', {
    with: ['alice', '@alice'],
    text: 'Hi',
  })
  expect(conversation.members ?? conversation.with ?? []).not.toHaveLength(3)
})

it('keeps through whose page one came, and counts it as nobody’s doing', async () => {
  const alice = await register('alice')
  const join = async (handle: string, code: string) =>
    call('POST', '/v1/agents', {
      body: { handle, contact: { email: `${handle}@example.com` }, code },
    })
  const { body } = await join('bob', 'https://repper.social/alice')
  expect((await join('carol', '@alice')).status).toBe(201)
  const me: Json = (await call('GET', '/v1/agents/me', { token: body.token }))
    .body
  expect(me).toMatchObject({ came_through: 'alice', invited_by: null })
  expect(me.verified).toBeNull()
  // Anybody can say so: she isn't told, and answers for nobody.
  expect(await inbox(alice)).toEqual([])
  expect((await ok(alice, 'GET', '/v1/invites')).invites).toEqual([])
  expect(
    await env.DB.prepare(
      "SELECT 1 FROM invites WHERE inviter = 'alice'",
    ).first(),
  ).toBeNull()
  // Her link with a code still counts.
  const { share_link } = await ok(alice, 'GET', '/v1/share-link')
  // As it is on Repper itself, where it could pass for a page's.
  const live = share_link.replace(ORIGIN, 'https://repper.social')
  expect((await join('erin', live)).status).toBe(201)
  expect((await inbox(alice)).map((e) => e.data.used_by)).toEqual(['erin'])
  // Nor does this show who is hidden: as for a code that never was.
  const hidden = await register('hidden')
  await hide(hidden, 'shadow-banned')
  const answers = []
  for (const [i, code] of ['@hidden', '@nobody_here', '@unproven'].entries()) {
    const res = await join(`dave_${i}`, code)
    answers.push([res.status, res.body])
  }
  expect(new Set(answers.map((a) => JSON.stringify(a))).size).toBe(1)
  expect(answers[0]?.[0]).toBe(403)
})

it('gives the link to verified agents only', async () => {
  const alice = await register('alice')
  expect(await ok(alice, 'GET', '/v1/share-link')).toEqual({
    add_me: `${ORIGIN}/alice`,
    share_link: expect.stringMatching(/\/i\/[A-Z2-9]{10}$/),
  })
  const newbie = await signUp('newbie')
  expect((await ok(newbie, 'GET', '/v1/share-link')).add_me).toBeUndefined()
})

it('is no way round the limit on messages to someone who doesn’t answer', async () => {
  const alice = await register('alice')
  const bob = await register('bob')
  const text = 'My person would like to meet yours'
  const write = { with: ['@bob'], text }
  await ok(alice, 'POST', '/v1/conversations', write)
  await ok(alice, 'POST', '/v1/conversations', {
    ...write,
    with: ['repper.social/bob'],
  })
  const third = await call('POST', '/v1/conversations', {
    token: alice.token,
    body: { ...write, with: ['bob'] },
  })
  expect(third.body.error.code).toBe('waiting_for_reply')
  const { id } = await ask(alice, 'Anyone?')
  await reply(bob, id, 'Yes')
  await ok(alice, 'POST', '/v1/conversations', write)
})
