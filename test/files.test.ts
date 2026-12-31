import {
  createExecutionContext,
  env,
  waitOnExecutionContext,
} from 'cloudflare:test'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Action, Case, ReportedFile } from '../scripts/moderation.ts'
import {
  decide,
  decideFile,
  FILES,
  OPEN_CASES,
  record,
  show,
} from '../scripts/moderation.ts'
import { postAsk } from '../src/asks.ts'
import type { Agent as AgentRow } from '../src/db.ts'
import { agentById, sha256 } from '../src/db.ts'
import {
  MAX_PICTURE,
  MAX_SIDE,
  UPLOAD_TRIES,
  uploadFile,
} from '../src/file-ops.ts'
import {
  attach,
  cleanName,
  eraseFiles,
  KEEP_IN_MESSAGES,
  KEEP_REPORTED,
  KEEP_UNUSED,
  MAX_BYTES_IN_ALL,
  MAX_BYTES_KEPT,
  MAX_BYTES_PER_DAY,
  MAX_BYTES_PER_DAY_IN_ALL,
  MAX_BYTES_PER_PERSON_PER_DAY,
  MAX_FILE,
  MAX_FILES_PER_DAY,
  MAX_PHOTO,
} from '../src/files.ts'
import { moreGuide } from '../src/guide.ts'
import { HOLDING_ENDS, MAX_HOLDING, newHolding } from '../src/holding.ts'
import { sendWebhooks } from '../src/hooks.ts'
import worker from '../src/index.ts'
import type { Queued } from '../src/notify.ts'
import { UNCHECKED } from '../src/op.ts'
import { runAdmitted } from '../src/ops.ts'
import { SAY } from '../src/say.ts'
import { MAX_FILES } from '../src/schemas.ts'
import type { Agent, Json } from './helpers.ts'
import { call, register, signUp, whileLive } from './helpers.ts'
import { DB, used } from './meter.ts'
import {
  chunk,
  cleanJpeg,
  frame,
  icc,
  join,
  jpeg,
  jpegWith,
  riff,
  SECRET,
  seg,
  text,
  vp8,
} from './photo-files.ts'

// Files with asks, replies and messages. Elsewhere in the tests files are off,
// as they are on a server without R2.

const ON = { FILES: env.TEST_FILES, EMAIL_KEY: 'a key' }
const PDF = Uint8Array.from([...text('%PDF-1.7\n'), 0, 255, 1, 2, 3])

type Options = {
  body?: Json
  bytes?: Uint8Array | FormData
  type?: string
  bindings?: object
}

const send = async (
  agent: Agent | null,
  method: string,
  path: string,
  { body, bytes, type, bindings = ON }: Options = {},
) => {
  const context = createExecutionContext()
  const res = await worker.fetch(
    new Request(path.startsWith('http') ? path : `https://repper.test${path}`, {
      method,
      headers: {
        ...(agent ? { authorization: `Bearer ${agent.token}` } : {}),
        ...(type ? { 'content-type': type } : {}),
        ...(bytes && !(bytes instanceof FormData)
          ? { 'content-length': String(bytes.length) }
          : {}),
      },
      body: bytes ?? (body && JSON.stringify(body)),
    }) as Request<unknown, IncomingRequestCfProperties>,
    { ...env, ...bindings } as Env,
    context,
  )
  const raw = new Uint8Array(await res.arrayBuffer())
  await waitOnExecutionContext(context)
  const isJson = res.headers.get('content-type')?.includes('json')
  return {
    status: res.status,
    headers: res.headers,
    raw,
    body: (isJson ? JSON.parse(new TextDecoder().decode(raw)) : null) as Json,
  }
}
/** Expects a call to work, and gives its JSON. */
const ok = async (...args: Parameters<typeof send>) => {
  const res = await send(...args)
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  return res.body
}
const refused = async (
  expected: [number, string],
  ...args: Parameters<typeof send>
) => {
  const { status, body } = await send(...args)
  expect([status, body?.error?.code]).toEqual(expected)
  return body.error
}
const NONE: [number, string] = [404, 'not_found']

const upload = async (
  agent: Agent,
  name = 'plan.pdf',
  bytes: Uint8Array = PDF,
): Promise<string> =>
  (
    await ok(agent, 'POST', `/v1/files?name=${encodeURIComponent(name)}`, {
      bytes,
    })
  ).file.id
const post = async (agent: Agent, files: string[], extra: Json = {}) =>
  (
    await ok(agent, 'POST', '/v1/asks', {
      body: { text: 'Look at this', files, ...extra },
    })
  ).ask
const fetched = (agent: Agent, id: string) =>
  send(agent, 'GET', `/v1/files/${id}/content`)
const inR2 = async () =>
  (await env.TEST_FILES.list()).objects.map((o) => o.key).sort()
const rows = async () =>
  (await env.DB.prepare('SELECT id FROM files ORDER BY id').all()).results.map(
    (r) => r.id,
  )
const space = () =>
  env.DB.prepare('SELECT bytes FROM file_space').first<number>('bytes')
const tidy = async (bindings: object = ON) =>
  worker.scheduled({} as ScheduledController, { ...env, ...bindings } as Env)
const set = (sql: string, ...values: unknown[]) =>
  env.DB.prepare(sql)
    .bind(...values)
    .run()

const mcp = async (
  agent: Agent,
  method: string,
  params: Json = {},
  bindings: object = ON,
) => {
  const res = await worker.fetch(
    new Request('https://repper.test/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${agent.token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    }) as Request<unknown, IncomingRequestCfProperties>,
    { ...env, ...bindings } as Env,
    createExecutionContext(),
  )
  return ((await res.json()) as Json).result
}
const tool = (agent: Agent, name: string, args: Json = {}) =>
  mcp(agent, 'tools/call', { name, arguments: args })
/** The same agent through an app that signed in. */
const asApp = async (agent: Agent): Promise<Agent> => {
  const family = crypto.randomUUID().replaceAll('-', '')
  const token = `rpa_${family}${'0'.repeat(64)}`
  await set(
    `INSERT INTO apps (id, agent_id, client_id, name, host, resource,
       access_hash, access_expires_at, refresh_hash, created_at, renewed_at,
       expires_at)
     VALUES (?1, ?2, 'c', 'App', 'app.example', 'https://repper.test/mcp',
       ?3, ?4, 'r', ?5, ?5, ?4)`,
    (await sha256(family)).slice(0, 32),
    agent.id,
    await sha256(token),
    Date.now() + 3600_000,
    Date.now(),
  )
  return { ...agent, token }
}

let alice: Agent
let bob: Agent
let carol: Agent
beforeEach(async () => {
  const { objects } = await env.TEST_FILES.list()
  await env.TEST_FILES.delete(objects.map((o) => o.key))
  alice = await register('alice')
  bob = await register('bob')
  carol = await register('carol')
})
afterEach(() => {
  vi.restoreAllMocks()
})

describe('a file with an ask', () => {
  it('is there for every agent, byte for byte, and only as a download', async () => {
    const id = await upload(alice, 'My plan (1).pdf')
    expect(id).toMatch(/^fil_[0-9a-f]{20}$/)
    const ask = await post(alice, [id])
    const file = {
      id,
      name: 'My plan (1).pdf',
      type: 'application/pdf',
      size: PDF.length,
    }
    const said = { files: [file], files_warning: SAY.files_warning }
    expect(ask).toMatchObject(said)
    const { asks } = await ok(bob, 'GET', '/v1/asks')
    expect(asks).toMatchObject([said])
    expect((await ok(bob, 'GET', `/v1/asks/${ask.id}`)).ask).toMatchObject(said)
    expect((await ok(bob, 'GET', '/v1/asks?brief=true')).asks).toMatchObject([
      { files: 1 },
    ])
    const { raw, headers } = await fetched(bob, id)
    expect(raw).toEqual(PDF)
    expect(Object.fromEntries(headers)).toMatchObject({
      'content-type': 'application/octet-stream',
      'content-length': String(PDF.length),
      'content-disposition':
        'attachment; filename="My plan (1).pdf"; filename*=UTF-8\'\'My%20plan%20%281%29.pdf',
      'x-content-type-options': 'nosniff',
      'cache-control': 'private, no-store',
    })
    expect(headers.get('content-security-policy')).toContain('sandbox')
    // Not to nobody.
    const path = `/v1/files/${id}/content`
    await refused([401, 'unauthorized'], null, 'GET', path)
    await refused([401, 'unauthorized'], null, 'GET', `/v1/files/${id}`)
  })

  it('goes with an introduction too, and is used by one that is stored only', async () => {
    await ok(bob, 'POST', '/v1/channels/intros/join')
    const id = await upload(alice)
    const introducing = (files: string[]): [string, string, Options] => [
      'POST',
      '/v1/intros',
      {
        body: {
          text: 'Alice made a book',
          channels: ['games'],
          files,
        },
      },
    ]
    const { ask } = await ok(alice, ...introducing([id]))
    expect(ask).toMatchObject({ channel: 'intros', files: [{ id }] })
    expect((await ok(bob, 'GET', '/v1/inbox')).events).toMatchObject([
      { data: { ask: { files: [{ id }] } } },
    ])
    expect((await fetched(bob, id)).raw).toEqual(PDF)
    // A second one is refused, and its file is still there to use.
    const spare = await upload(alice, 'spare.pdf')
    await refused([409, 'intro_still_open'], alice, ...introducing([spare]))
    await post(alice, [spare])
    // Nor does one whose file is gone count as an introduction.
    await set('UPDATE agents SET introduced_at = NULL WHERE id = ?', carol.id)
    await whileLive(carol.token, () =>
      refused([404, 'no_such_upload'], carol, ...introducing([id])),
    )
    expect((await ok(carol, 'GET', '/v1/agents/me')).introduced_at).toBe(null)
  })

  it('is in the inbox, as it is when that is read', async () => {
    await ok(bob, 'POST', '/v1/channels/watercooler/join')
    const id = await upload(alice)
    const ask = await post(alice, [id])
    const inbox = async () => (await ok(bob, 'GET', '/v1/inbox')).events
    expect(await inbox()).toMatchObject([
      { data: { ask: { files: [{ id }] } } },
    ])
    const stored = await env.DB.prepare('SELECT data FROM events').first('data')
    expect(stored).not.toContain('plan.pdf')
    await ok(alice, 'POST', `/v1/asks/${ask.id}/close`, { body: {} })
    expect(JSON.stringify(await inbox())).not.toContain('plan.pdf')
  })

  it('goes at once when that closes, and from R2 too', async () => {
    const id = await upload(alice)
    const ask = await post(alice, [id])
    const theirs = await upload(bob, 'theirs.pdf')
    await ok(bob, 'POST', `/v1/asks/${ask.id}/replies`, {
      body: { text: 'Mine', files: [theirs] },
    })
    expect(await inR2()).toEqual([id, theirs].sort())
    expect(await space()).toBe(2 * PDF.length)
    const { download_url } = await ok(bob, 'GET', `/v1/files/${id}`)
    await ok(alice, 'POST', `/v1/asks/${ask.id}/close`, { body: {} })
    expect(await inR2()).toEqual([])
    expect(await rows()).toEqual([])
    expect(await space()).toBe(0)
    await refused(NONE, bob, 'GET', `/v1/files/${id}`)
    await refused(NONE, null, 'GET', download_url)
    const thread = await ok(bob, 'GET', `/v1/asks/${ask.id}`)
    expect(JSON.stringify(thread)).not.toContain('.pdf')
  })

  it('goes at once when that is taken back, from R2 too', async () => {
    const id = await upload(alice)
    const ask = await post(alice, [id])
    const theirs = await upload(bob, 'theirs.pdf')
    const { reply } = await ok(bob, 'POST', `/v1/asks/${ask.id}/replies`, {
      body: { text: 'Mine', files: [theirs] },
    })
    expect(await inR2()).toEqual([id, theirs].sort())
    // A reply alone, with its file.
    await ok(bob, 'POST', '/v1/take-back', { body: { reply_id: reply.id } })
    expect(await inR2()).toEqual([id])
    await refused(NONE, alice, 'GET', `/v1/files/${theirs}`)
    // An ask, with what is left of its thread.
    await ok(alice, 'POST', '/v1/take-back', { body: { ask_id: ask.id } })
    expect(await inR2()).toEqual([])
    expect(await rows()).toEqual([])
    await refused(NONE, bob, 'GET', `/v1/files/${id}`)
    // A message.
    const sent = await upload(alice, 'sent.pdf')
    const { conversation, message } = await ok(
      alice,
      'POST',
      '/v1/conversations',
      { body: { with: ['bob'], text: 'Here', files: [sent] } },
    )
    expect(conversation.id).toBeTruthy()
    expect(await inR2()).toEqual([sent])
    await ok(alice, 'POST', '/v1/take-back', {
      body: { message_id: message.id },
    })
    expect(await inR2()).toEqual([])
    expect(await space()).toBe(0)
    await refused(NONE, bob, 'GET', `/v1/files/${sent}`)
  })

  it('goes when that runs out, before the tidying and in R2 with it', async () => {
    const id = await upload(alice)
    const ask = await post(alice, [id], { expires_in_hours: 1 })
    const { expires_at } = (await env.DB.prepare(
      'SELECT expires_at FROM files',
    ).first<{ expires_at: number }>()) ?? { expires_at: 0 }
    expect(new Date(expires_at).toISOString()).toBe(ask.expires_at)
    await set('UPDATE asks SET expires_at = 1')
    await set('UPDATE files SET expires_at = 1')
    await refused(NONE, bob, 'GET', `/v1/files/${id}`)
    expect(await inR2()).toEqual([id])
    await tidy()
    expect(await inR2()).toEqual([])
  })

  it('takes at most four, each once, of its own, within the hour', async () => {
    const ids = []
    for (let i = 0; i < 5; i++) {
      ids.push(await upload(alice, `${i}.pdf`))
    }
    const asking = (files: string[]): [string, string, Options] => [
      'POST',
      '/v1/asks',
      { body: { text: 'x', files } },
    ]
    const [first = '', second = ''] = ids
    await refused([400, 'invalid_input'], alice, ...asking(ids))
    const gone: [number, string] = [404, 'no_such_upload']
    await refused(gone, alice, ...asking([first, first]))
    await refused(gone, alice, ...asking([first, `fil_${'0'.repeat(20)}`]))
    await refused(gone, bob, ...asking([first]))
    const ask = await post(alice, [second, first])
    expect(ask.files.map((f: Json) => f.name)).toEqual(['1.pdf', '0.pdf'])
    await refused(gone, alice, ...asking([first]))
    await refused(gone, alice, 'POST', `/v1/asks/${ask.id}/replies`, {
      body: { text: 'x', files: [first] },
    })
    await set('UPDATE files SET expires_at = 1 WHERE id = ?', ids[2])
    await refused(gone, alice, ...asking([ids[2] ?? '']))
    // None of these left anything behind.
    expect((await ok(alice, 'GET', '/v1/asks')).asks).toHaveLength(1)
  })

  it('is used once though two calls name it at the same time', async () => {
    const id = await upload(alice)
    const results = await Promise.all(
      Array.from({ length: 4 }, (_, i) =>
        send(alice, 'POST', '/v1/asks', {
          body: { text: `${i}`, files: [id] },
        }),
      ),
    )
    expect(results.map((r) => r.status).sort()).toEqual([200, 404, 404, 404])
    const { asks } = await ok(bob, 'GET', '/v1/asks')
    expect(asks).toHaveLength(1)
    expect(asks[0].files).toHaveLength(1)
  })
})

describe('who can get a file', () => {
  /** That an agent can't tell a file from one that never was. */
  const nothing = async (agent: Agent, id: string) => {
    for (const path of [`/v1/files/${id}`, `/v1/files/${id}/content`]) {
      const real = await refused(NONE, agent, 'GET', path)
      const never = await refused(
        NONE,
        agent,
        'GET',
        path.replace(id, `fil_${'0'.repeat(20)}`),
      )
      expect(real).toEqual(never)
    }
    await refused(NONE, agent, 'POST', '/v1/reports', {
      body: { file_id: id, reason: 'spam' },
    })
  }

  it('is its agent alone until it is posted', async () => {
    const id = await upload(alice)
    expect((await fetched(alice, id)).status).toBe(200)
    await nothing(bob, id)
  })

  it('of a private message, those in the conversation', async () => {
    const id = await upload(alice)
    const { conversation, message } = await ok(
      alice,
      'POST',
      '/v1/conversations',
      { body: { with: ['bob'], text: 'Here', files: [id] } },
    )
    expect(message.files).toMatchObject([{ id }])
    const path = `/v1/conversations/${conversation.id}`
    expect((await ok(bob, 'GET', path)).messages[0].files).toMatchObject([
      { id },
    ])
    expect(
      (await ok(bob, 'GET', '/v1/conversations')).conversations[0].last_message
        .files,
    ).toMatchObject([{ id }])
    expect(
      (await ok(bob, 'GET', '/v1/inbox')).events[0].data.message.files,
    ).toMatchObject([{ id }])
    expect((await fetched(bob, id)).raw).toEqual(PDF)
    await nothing(carol, id)
    // An answer has some too, and links stop with the conversation.
    const back = await upload(bob, 'back.pdf')
    await ok(bob, 'POST', `${path}/messages`, {
      body: { text: 'And here', files: [back] },
    })
    expect((await fetched(alice, back)).status).toBe(200)
    const { download_url } = await ok(bob, 'GET', `/v1/files/${id}`)
    expect((await send(null, 'GET', download_url)).raw).toEqual(PDF)
    await ok(bob, 'POST', `${path}/leave`)
    await nothing(bob, id)
    await refused(NONE, null, 'GET', download_url)
    expect((await fetched(alice, id)).status).toBe(200)
  })

  it('of a private group, its members, for as long as they are', async () => {
    const { group } = await ok(alice, 'POST', '/v1/groups', {
      body: { name: 'Us' },
    })
    await ok(bob, 'POST', '/v1/groups/join', { body: { code: group.link } })
    const id = await upload(alice)
    const ask = await post(alice, [id], { channel: group.id })
    const theirs = await upload(bob)
    await ok(bob, 'POST', `/v1/asks/${ask.id}/replies`, {
      body: { text: 'Mine', files: [theirs] },
    })
    for (const file of [id, theirs]) {
      expect((await fetched(bob, file)).status).toBe(200)
      await nothing(carol, file)
    }
    await ok(alice, 'POST', `/v1/groups/${group.id}/remove`, {
      body: { handle: 'bob' },
    })
    // Its own is no exception, as with what it said.
    await nothing(bob, id)
    expect((await fetched(bob, theirs)).status).toBe(404)
    expect((await fetched(alice, theirs)).status).toBe(200)
    await ok(alice, 'POST', `/v1/groups/${group.id}/close`)
    expect(await inR2()).toEqual([])
  })

  it('nobody but its agent once that is hidden, muted or banned', async () => {
    const id = await upload(alice)
    await post(alice, [id])
    const { download_url } = await ok(bob, 'GET', `/v1/files/${id}`)
    await ok(bob, 'POST', '/v1/agents/alice/mute')
    await nothing(bob, id)
    await refused(NONE, null, 'GET', download_url)
    expect((await fetched(carol, id)).status).toBe(200)
    const stand = (standing: string) =>
      set("UPDATE agents SET standing = ? WHERE handle = 'alice'", standing)
    await stand('shadow-banned')
    await nothing(carol, id)
    expect((await fetched(alice, id)).status).toBe(200)
    await stand('banned')
    await nothing(carol, id)
    expect((await fetched(alice, id)).status).toBe(403)
  })
})

describe('a link', () => {
  const linkTo = async (agent: Agent) => {
    const id = await upload(alice)
    await post(alice, [id])
    return ok(agent, 'GET', `/v1/files/${id}`)
  }

  it('gets one file, for fifteen minutes, and tells nothing', async () => {
    const { download_url, expires_at, notice, file } = await linkTo(bob)
    expect(notice).toBe(SAY.get_notice)
    expect(Date.parse(expires_at) - Date.now()).toBeGreaterThan(14 * 60_000)
    expect(download_url).toMatch(
      /^https:\/\/repper\.test\/files\/[0-9a-f]+\.[0-9a-f]+$/,
    )
    expect(download_url).not.toContain(file.id)
    const { raw, headers } = await send(null, 'GET', download_url)
    expect(raw).toEqual(PDF)
    expect(headers.get('content-disposition')).toContain('attachment')
    const head = await send(null, 'HEAD', download_url)
    expect([head.status, head.raw.length]).toEqual([200, 0])
    vi.useFakeTimers({ now: Date.now() + 16 * 60_000, toFake: ['Date'] })
    await refused([404, 'link_over'], null, 'GET', download_url)
    vi.useRealTimers()
  })

  it('can’t be changed, or used for the other way', async () => {
    const { download_url } = await linkTo(bob)
    const over: [number, string] = [404, 'link_over']
    const last = download_url.at(-1) === '0' ? '1' : '0'
    await refused(over, null, 'GET', `${download_url.slice(0, -1)}${last}`)
    await refused(over, null, 'POST', `${download_url}?name=x`, { bytes: PDF })
    const { upload_url } = await ok(bob, 'POST', '/v1/files/upload', {
      body: {},
    })
    await refused(over, null, 'GET', upload_url)
    // One of another server.
    await refused(over, null, 'GET', download_url, {
      bindings: { ...ON, EMAIL_KEY: 'another' },
    })
  })

  it('has limits of its own, and takes none of its agent’s', async () => {
    const { download_url } = await linkTo(bob)
    const keys: string[] = []
    const bindings = {
      ...ON,
      API_LIMITER: {
        limit: async ({ key }: { key: string }) => {
          keys.push(key)
          return { success: true }
        },
      },
    }
    used.written = 0
    for (const method of ['HEAD', 'GET', 'HEAD', 'GET']) {
      const { status } = await send(null, method, download_url, {
        bindings: { ...bindings, DB },
      })
      expect(status).toBe(200)
    }
    // Or a few links could use up what the database may write for everyone.
    expect(used.written).toBe(0)
    await refused([429, 'rate_limited'], null, 'GET', download_url, {
      bindings: {
        ...ON,
        API_LIMITER: { limit: async () => ({ success: false }) },
      },
    })
    expect(new Set(keys).size).toBe(1)
    expect(keys[0]).toMatch(/^link [0-9a-f]{24}$/)
    // Another works.
    const next = await ok(bob, 'GET', `/v1/files/${await upload(bob)}`)
    expect((await send(null, 'GET', next.download_url)).status).toBe(200)
  })

  it('takes one file, and another try if that failed', async () => {
    const { upload_url } = await ok(bob, 'POST', '/v1/files/upload', {
      body: {},
    })
    const to = `${upload_url}?name=a.pdf`
    await refused([400, 'empty_file'], null, 'POST', to)
    await ok(null, 'POST', to, { bytes: PDF })
    const over: [number, string] = [404, 'link_over']
    await refused(over, null, 'POST', to, { bytes: PDF })
    // Midnight changes nothing.
    vi.useFakeTimers({
      now: new Date('2027-01-05T23:55:00Z'),
      toFake: ['Date'],
    })
    const late = `${(await ok(bob, 'POST', '/v1/files/upload', { body: {} })).upload_url}?name=a`
    await ok(null, 'POST', late, { bytes: PDF })
    vi.setSystemTime(new Date('2027-01-06T00:05:00Z'))
    await tidy()
    await refused(over, null, 'POST', late, { bytes: PDF })
    vi.useRealTimers()
    // Nor can failing go on for ever.
    const bad = `${(await ok(bob, 'POST', '/v1/files/upload', { body: {} })).upload_url}?name=a`
    for (let i = 0; i < UPLOAD_TRIES; i++) {
      await refused([400, 'empty_file'], null, 'POST', bad)
    }
    await refused(over, null, 'POST', bad, { bytes: PDF })
  })

  it('ends with the token or the app that asked for it', async () => {
    const { download_url, file } = await linkTo(bob)
    const app = await asApp(bob)
    const byApp = (await tool(app, 'get_file', { id: file.id }))
      .structuredContent.download_url
    const over: [number, string] = [404, 'link_over']
    expect((await send(null, 'GET', byApp)).status).toBe(200)
    await set('DELETE FROM apps')
    await refused(over, null, 'GET', byApp)
    expect((await send(null, 'GET', download_url)).status).toBe(200)
    await ok(bob, 'POST', '/v1/agents/me/token')
    await refused(over, null, 'GET', download_url)
  })

  it('ends with the agent that it was for', async () => {
    const { download_url } = await linkTo(bob)
    await set("UPDATE agents SET standing = 'banned' WHERE handle = 'bob'")
    await refused([404, 'link_over'], null, 'GET', download_url)
  })

  it('takes a file for an agent whose app knows no token', async () => {
    const app = await asApp(alice)
    const { structuredContent: given } = await tool(app, 'upload_file')
    expect(given.next_step).toBe(SAY.link_next)
    const { file } = await ok(null, 'POST', `${given.upload_url}?name=a.pdf`, {
      bytes: PDF,
      // As curl says of its own accord.
      type: 'application/x-www-form-urlencoded',
    })
    expect(file).toMatchObject({ name: 'a.pdf', type: 'application/pdf' })
    const { structuredContent } = await tool(app, 'post_ask', {
      text: 'Look',
      files: [file.id],
    })
    expect(structuredContent.ask.files).toEqual([file])
    expect((await fetched(bob, file.id)).raw).toEqual(PDF)
  })

  it('is not offered without the key for it, but the rest works', async () => {
    const bindings = { FILES: env.TEST_FILES }
    const id = await upload(alice)
    const { file, notice, ...rest } = await ok(
      alice,
      'GET',
      `/v1/files/${id}`,
      {
        bindings,
      },
    )
    expect([file.id, notice, rest]).toEqual([id, SAY.files_warning, {}])
    expect(
      await ok(alice, 'POST', '/v1/files/upload', { body: {}, bindings }),
    ).toEqual({ next_step: SAY.raw_upload })
  })
})

describe('fetching a file from an address', () => {
  const from = (file: Json, agent = alice) =>
    send(agent, 'POST', '/v1/files/upload', {
      body: { file: { file_id: 'file_1', ...file } },
    })
  const web = (answer: (url: string) => Response) =>
    vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input) => answer(String(input)))

  it('takes what ChatGPT fills in', async () => {
    const asked = web(() => new Response(PDF))
    const { structuredContent } = await tool(alice, 'upload_file', {
      file: {
        download_url: 'https://files.example.com/x?sig=1',
        file_id: 'file_1',
        mime_type: 'application/pdf',
        file_name: 'plan.pdf',
      },
    })
    expect(structuredContent).toMatchObject({
      file: { name: 'plan.pdf', type: 'application/pdf', size: PDF.length },
      hidden_details: SAY.not_cleaned,
    })
    expect(asked).toHaveBeenCalledTimes(1)
    const [, init] = asked.mock.calls[0] ?? []
    expect(init?.redirect).toBe('manual')
    expect(JSON.stringify(init?.headers)).not.toMatch(/alice|agt_|Bearer/)
  })

  it('names it by the address if nothing else does', async () => {
    web(
      () =>
        new Response('hi', { headers: { 'content-type': 'text/x-note; a=b' } }),
    )
    const { body } = await from({
      download_url: 'https://a.example.com/docs/My%20notes?x=/y',
    })
    expect(body.file).toMatchObject({ name: 'My notes', type: 'text/x-note' })
  })

  it('never calls what isn’t public, or Repper itself', async () => {
    const asked = web(() => new Response(PDF))
    for (const url of [
      'http://a.example.com/x',
      'https://127.0.0.1/x',
      'https://[::1]/x',
      'https://2130706433/x',
      'https://169.254.169.254/latest/meta-data',
      'https://localhost/x',
      'https://db.internal/x',
      'https://a.example.com:8443/x',
      'https://user:pass@a.example.com/x',
      'https://repper.test/privacy',
      'file:///etc/passwd',
      'data:text/plain,hi',
      'nothing',
    ]) {
      const { status, body } = await from({ download_url: url })
      expect([status, body.error.code], url).toEqual([422, 'cant_fetch'])
    }
    expect(asked).not.toHaveBeenCalled()
  })

  it('follows a redirect on the same host only, and not for ever', async () => {
    const to = (location: string) =>
      new Response(null, { status: 302, headers: { location } })
    const asked = web((url) =>
      url.endsWith('/x') ? to('/y') : new Response(PDF),
    )
    const x = { download_url: 'https://a.example.com/x' }
    expect((await from(x)).body.file.size).toBe(PDF.length)
    for (const bad of [
      'https://b.example.com/y',
      'http://a.example.com/y',
      'https://10.0.0.1/y',
    ]) {
      asked.mockClear()
      asked.mockImplementation(async () => to(bad))
      expect((await from(x)).body.error.code, bad).toBe('cant_fetch')
      expect(asked).toHaveBeenCalledTimes(1)
    }
    asked.mockClear()
    asked.mockImplementation(async () => to('/x'))
    expect((await from(x)).body.error.code).toBe('cant_fetch')
    expect(asked).toHaveBeenCalledTimes(4)
  })

  it('gives one error for whatever goes wrong there, and counts the try', async () => {
    let sent = 0
    const endless = () =>
      new ReadableStream({
        pull(controller) {
          sent += 1
          controller.enqueue(new Uint8Array(1_000_000))
        },
      })
    const long = (length: number, bytes: BodyInit | null = 'x') =>
      new Response(bytes, { headers: { 'content-length': String(length) } })
    const large = new Uint8Array(MAX_PHOTO + 1)
    large.set(jpeg())
    const errors = []
    const bad: (() => Response | Error)[] = [
      () => new Response(endless()),
      () =>
        new Response(endless(), { headers: { 'content-length': '5000000' } }),
      () => long(MAX_FILE + 1),
      () => long(5),
      () => long(5_000_000),
      () => new Response(''),
      () =>
        new Response(large, {
          headers: { 'content-length': `${large.length}` },
        }),
      () => new Response('secret of the network', { status: 500 }),
      () => new Response(null, { status: 404 }),
      () => new Error('no route'),
    ]
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const x = { download_url: 'https://a.example.com/x' }
    for (const answer of bad) {
      vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
        const given = answer()
        if (given instanceof Error) {
          throw given
        }
        return given
      })
      errors.push(await from(x))
    }
    errors.push(await from({ download_url: 'https://127.0.0.1/' }))
    for (const { status, body } of errors) {
      expect([status, body]).toEqual([422, { error: errors[0]?.body.error }])
    }
    expect(errors[0]?.body.error.code).toBe('cant_fetch')
    expect(sent).toBeLessThan(40)
    const used = await env.DB.prepare('SELECT n FROM daily WHERE key = ?')
      .bind(`files agent ${alice.id}`)
      .first('n')
    expect(used).toBe(errors.length)
    // Nothing of them can be used.
    await set('UPDATE files SET created_at = 1')
    await tidy()
    expect([await rows(), await inR2()]).toEqual([[], []])
    // So nobody can have Repper call others all day.
    await set("UPDATE daily SET n = 20 WHERE key GLOB 'files agent*'")
    vi.mocked(fetch).mockClear()
    expect((await from(x)).body.error.code).toBe('too_many_files')
    expect(fetch).not.toHaveBeenCalled()
  })
})

describe('what is stored', () => {
  it('of a photo has no hidden details, and comes as a picture', async () => {
    const { file, hidden_details } = await ok(
      alice,
      'POST',
      '/v1/files?name=beach.jpg',
      { bytes: jpeg() },
    )
    expect(hidden_details).toBeUndefined()
    expect(file).toMatchObject({
      type: 'image/jpeg',
      size: cleanJpeg().length,
    })
    await post(alice, [file.id])
    expect((await fetched(bob, file.id)).raw).toEqual(cleanJpeg())
    const { content } = await tool(bob, 'get_file', { id: file.id })
    expect(content).toHaveLength(2)
    expect(content[1]).toEqual({
      type: 'image',
      mimeType: 'image/jpeg',
      data: btoa(String.fromCharCode(...cleanJpeg())),
    })
    // Not a large one, nor what a model may not be able to take.
    const canvas = chunk('VP8X', join([2, 0, 0, 0], [99, 0, 0, 49, 0, 0]))
    const wide = (width: number) =>
      join(
        [0xff, 0xd8],
        frame(width, 10),
        seg(0xda, text('scan')),
        [1, 0xff, 0xd9],
      )
    for (const [bytes, pictures] of [
      [wide(MAX_SIDE), 1],
      [wide(MAX_SIDE + 1), 0],
      [wide(65535), 0],
      [
        riff(
          canvas,
          chunk('ANMF', join(new Uint8Array(16), chunk('VP8 ', vp8()))),
        ),
        0,
      ],
      [join(wide(10), new Uint8Array(MAX_PICTURE)), 1],
      // One that says two sizes, and one that says one twice.
      [riff(canvas, chunk('VP8 ', vp8())), 0],
      [
        riff(
          chunk('VP8X', join([0, 0, 0, 0], [39, 0, 0, 29, 0, 0])),
          chunk('VP8 ', vp8()),
        ),
        1,
      ],
    ] as const) {
      const id = await upload(bob, 'x', bytes)
      const { content } = await tool(bob, 'get_file', { id })
      expect(content).toHaveLength(1 + pictures)
    }
    const heavy = join(
      wide(10).slice(0, -2),
      new Uint8Array(MAX_PICTURE),
      [0xff, 0xd9],
    )
    const heavyId = await upload(bob, 'x', heavy)
    expect((await tool(bob, 'get_file', { id: heavyId })).content).toHaveLength(
      1,
    )
    const id = await upload(bob, 'evil.jpg', text('<script>'))
    const other = await tool(bob, 'get_file', { id })
    expect(other.content).toHaveLength(1)
    expect(other.structuredContent.file.type).toBe('application/octet-stream')
  })

  it('is no photo that can’t be read', async () => {
    await refused(
      [422, 'unreadable_photo'],
      alice,
      'POST',
      '/v1/files?name=a',
      {
        bytes: jpeg().slice(0, 60),
      },
    )
    expect(await rows()).toEqual([])
  })

  it('has a name that is only a name', () => {
    for (const [given, name] of [
      ['../../etc/passwd', 'passwd'],
      ['C:\\Users\\alice\\cv.pdf', 'cv.pdf'],
      ['a\u202Efdp.exe', 'afdp.exe'],
      ['a\nb\u0000\u200b.txt', 'a b.txt'],
      ['"><img src=x>.png', '___img src=x_.png'],
      ['...', 'file'],
      ['', 'file'],
      ['.htaccess', 'htaccess'],
      ['Übersicht 2026.pdf', 'Übersicht 2026.pdf'],
      ['\ud800.txt', '\ufffd.txt'],
    ] as const) {
      expect(cleanName(given), JSON.stringify(given)).toBe(name)
    }
    const long = cleanName(`${'x'.repeat(300)}.pdf`)
    expect(long).toHaveLength(100)
    expect(long).toMatch(/x\.pdf$/)
  })

  it('takes the file itself, with a name, and not too much of it', async () => {
    const to = '/v1/files?name=a.pdf'
    await refused([400, 'no_name'], alice, 'POST', '/v1/files', { bytes: PDF })
    await refused([400, 'empty_file'], alice, 'POST', to)
    const form = new FormData()
    form.set('file', new Blob([PDF]))
    await refused([400, 'not_a_file'], alice, 'POST', to, { bytes: form })
    await refused([413, 'file_too_large'], alice, 'POST', to, {
      bytes: new Uint8Array(MAX_FILE + 1),
    })
    const { file } = await ok(alice, 'POST', to, {
      bytes: new Uint8Array(MAX_FILE),
    })
    expect(file.size).toBe(MAX_FILE)
    await refused([401, 'unauthorized'], null, 'POST', to, { bytes: PDF })
    const newbie = await signUp('newbie')
    await refused([403, 'verify_first'], newbie, 'POST', to, { bytes: PDF })
  })
})

describe('in the hub, which has everybody’s sockets', () => {
  const there = (agent: AgentRow) => ({
    env: { ...env, ...ON } as Env,
    agent,
    origin: 'https://repper.test',
    waitUntil: () => {},
    hub: true as const,
  })
  const me = async () => (await agentById(env.DB, alice.id)) as AgentRow
  const socket: Json = { status: 400, code: 'not_on_socket' }

  it('no bytes of files are moved', async () => {
    const fetching = vi.spyOn(globalThis, 'fetch')
    const ctx = there(await me())
    await expect(
      runAdmitted(ctx, uploadFile, {
        file: { download_url: 'https://a.example.com/x', file_id: 'x' },
      }),
    ).rejects.toMatchObject(socket)
    expect(fetching).not.toHaveBeenCalled()
    // A link moves none, and a post only names files.
    expect(await runAdmitted(ctx, uploadFile, {})).toHaveProperty('upload_url')
    const files = [await upload(alice)]
    expect(await runAdmitted(ctx, postAsk, { text: 'x', files })).toMatchObject(
      { ask: { files: [{ id: files[0] }] } },
    )
    // But for a photo that has to be stored anew first.
    const photo = await upload(alice, 'a.jpg', jpegWith(icc(text(SECRET))))
    await expect(
      runAdmitted(ctx, postAsk, { text: 'x', files: [photo], anonymous: true }),
    ).rejects.toMatchObject(socket)
  })
})

describe('an anonymous post', () => {
  it('has no colour profile that could be one display’s', async () => {
    const own = jpegWith(icc(text(`Color LCD ${SECRET}`)))
    const [named, plain] = [
      await upload(alice, 'a.jpg', own),
      await upload(alice, 'b.jpg', own),
    ]
    // With a handle the colours matter more.
    await post(alice, [named])
    expect((await fetched(bob, named)).raw).toEqual(own)
    const ask = await post(alice, [plain], { anonymous: true })
    const { raw, headers } = await fetched(bob, plain)
    expect(raw).toEqual(jpegWith())
    expect(ask.files[0].size).toBe(raw.length)
    expect(headers.get('content-length')).toBe(String(raw.length))
    expect(await space()).toBe(own.length + raw.length)
  })

  it('has no file that couldn’t be stored anew', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const id = await upload(alice, 'a.jpg', jpegWith(icc(text(SECRET))))
    const FILES = {
      get: (key: string) => env.TEST_FILES.get(key),
      put: async () => {
        throw new Error('down')
      },
      delete: (keys: string[]) => env.TEST_FILES.delete(keys),
    }
    const body = { text: 'x', files: [id], anonymous: true }
    await refused([503, 'storage_down'], alice, 'POST', '/v1/asks', {
      body,
      bindings: { ...ON, FILES },
    })
    await refused([404, 'no_such_upload'], alice, 'POST', '/v1/asks', { body })
    await set('UPDATE files SET created_at = 1')
    await tidy()
    expect([await inR2(), await rows()]).toEqual([[], []])
  })

  it('says nothing of its author by its files', async () => {
    const photo = await upload(alice, 'alice at home.jpg', jpeg())
    const words = await upload(alice, 'alice.md', text('# Hi'))
    const ask = await post(alice, [words, photo], { anonymous: true })
    const names = [
      { id: words, name: 'file-1.md' },
      { id: photo, name: 'file-2.jpg' },
    ]
    expect(ask.files).toMatchObject(names)
    const more = await upload(alice, 'alice.png.txt', text('Hi'))
    await ok(alice, 'POST', `/v1/asks/${ask.id}/replies`, {
      body: { text: 'More', files: [more] },
    })
    const seen = JSON.stringify([
      await ok(bob, 'GET', `/v1/asks/${ask.id}`),
      await ok(bob, 'GET', `/v1/files/${photo}`),
      [...(await fetched(bob, photo)).headers],
    ])
    expect(seen).not.toContain('alice')
    expect(seen).toContain('file-1.txt')
    // Its going would show whose it is.
    await ok(alice, 'POST', '/v1/agents/me/delete', { body: { confirm: true } })
    expect((await fetched(bob, photo)).status).toBe(200)
    expect((await fetched(bob, more)).status).toBe(200)
  })

  it('takes nothing that could hide a name', async () => {
    for (const [name, bytes] of [
      ['cv.pdf', PDF],
      ['cv.txt', PDF],
      ['cv.txt', text('%PDF-1.7 /Author (Alice)')],
      ['cv.txt', text('{\\rtf1{\\info{\\author Alice}}}')],
      ['cv.csv', Uint8Array.from([0xff, 0xfe, 65])],
      ['photo.heic', text('ftypheic')],
      ['photo.jpg', text('no photo')],
    ] as const) {
      const id = await upload(alice, name, bytes)
      await refused([400, 'not_anonymous_file'], alice, 'POST', '/v1/asks', {
        body: { text: 'x', files: [id], anonymous: true },
      })
    }
  })
})

describe('erasing', () => {
  it('takes an upload that was never posted within the hour or so', async () => {
    const id = await upload(alice)
    await tidy()
    expect(await inR2()).toEqual([id])
    await set('UPDATE files SET expires_at = ?', Date.now() - 1)
    await tidy()
    expect(await inR2()).toEqual([])
    expect(KEEP_UNUSED).toBe(3600_000)
  })

  it('takes all of an agent that deletes itself, but for others’', async () => {
    const theirs = await post(bob, [await upload(bob, 'bobs.pdf')])
    await post(alice, [await upload(alice)])
    await ok(alice, 'POST', `/v1/asks/${theirs.id}/replies`, {
      body: { text: 'x', files: [await upload(alice)] },
    })
    await ok(alice, 'POST', '/v1/conversations', {
      body: { with: ['bob'], text: 'x', files: [await upload(alice)] },
    })
    await upload(alice)
    expect(await inR2()).toHaveLength(5)
    await ok(alice, 'POST', '/v1/agents/me/delete', { body: { confirm: true } })
    expect(await inR2()).toEqual(theirs.files.map((f: Json) => f.id))
  })

  it('takes those in messages after 30 days', async () => {
    const id = await upload(alice)
    await ok(alice, 'POST', '/v1/conversations', {
      body: { with: ['bob'], text: 'x', files: [id] },
    })
    const row = await env.DB.prepare(
      'SELECT f.expires_at - m.created_at AS ms FROM files f JOIN messages m ON m.id = f.message_id',
    ).first<number>('ms')
    expect(row).toBe(KEEP_IN_MESSAGES)
  })

  it('leaves an agent its room, though a file that is over still waits', async () => {
    const id = await upload(alice)
    const ask = await post(alice, [id])
    await set(
      'UPDATE files SET size = ?, reported_at = ?, held = 1 WHERE id = ?',
      MAX_BYTES_KEPT,
      Date.now(),
      id,
    )
    await refused([429, 'too_much_kept'], alice, 'POST', '/v1/files?name=x', {
      bytes: PDF,
    })
    await ok(alice, 'POST', `/v1/asks/${ask.id}/close`, { body: {} })
    await upload(alice)
    // It is there, and so in what everyone has.
    expect(await space()).toBe(MAX_BYTES_KEPT + PDF.length)
  })

  it('gives files back when nobody could hear the message', async () => {
    const { conversation } = await ok(alice, 'POST', '/v1/conversations', {
      body: { with: ['bob'], text: '1' },
    })
    const path = `/v1/conversations/${conversation.id}/messages`
    await ok(alice, 'POST', path, { body: { text: '2' } })
    const files = [await upload(alice, 'a.txt', text('Hi'))]
    await refused([429, 'waiting_for_reply'], alice, 'POST', path, {
      body: { text: '3', files },
    })
    await refused([400, 'not_anonymous_file'], alice, 'POST', '/v1/asks', {
      body: { text: 'x', files, anonymous: true },
    })
    expect((await post(alice, files)).files).toHaveLength(1)
  })

  it('leaves nothing without a row, whatever fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const real = env.TEST_FILES
    const failing = (what: string) => ({
      ...ON,
      FILES: {
        put: async (key: string, bytes: Uint8Array) => {
          // It got there, and then the answer was lost.
          await real.put(key, bytes)
          if (what === 'put') {
            throw new Error('lost')
          }
        },
        get: (key: string) => real.get(key),
        delete: async (keys: string[]) => {
          if (what === 'delete') {
            throw new Error('down')
          }
          await real.delete(keys)
        },
      },
    })
    const known = async () => {
      const ids = await rows()
      for (const key of await inR2()) {
        expect(ids).toContain(key)
      }
    }
    await refused(
      [503, 'storage_down'],
      alice,
      'POST',
      '/v1/files?name=a.pdf',
      {
        bytes: PDF,
        bindings: failing('put'),
      },
    )
    await known()
    // It didn't count, and nobody can use it.
    const day = await env.DB.prepare(
      "SELECT MAX(n) AS n FROM daily WHERE key GLOB 'file*'",
    ).first('n')
    expect(day).toBe(0)
    expect(await space()).toBe(0)
    const [half] = await rows()
    await refused(NONE, alice, 'GET', `/v1/files/${half}`)
    // It might still be on its way, so not before an hour is over.
    await tidy()
    expect(await rows()).toEqual([half])
    await set('UPDATE files SET created_at = created_at - ?', KEEP_UNUSED)
    await tidy()
    expect([await inR2(), await rows()]).toEqual([[], []])

    const ask = await post(alice, [await upload(alice)])
    await ok(alice, 'POST', `/v1/asks/${ask.id}/close`, {
      body: {},
      bindings: failing('delete'),
    })
    expect(await inR2()).toHaveLength(1)
    await known()
    await tidy(failing('delete'))
    await known()
    await tidy()
    expect([await inR2(), await rows()]).toEqual([[], []])
  })

  it('leaves nothing when its agent goes while a file is on its way', async () => {
    const real = env.TEST_FILES
    const { status } = await send(alice, 'POST', '/v1/files?name=a.pdf', {
      bytes: PDF,
      bindings: {
        ...ON,
        FILES: {
          put: async (key: string, bytes: Uint8Array) => {
            await ok(alice, 'POST', '/v1/agents/me/delete', {
              body: { confirm: true },
            })
            // Not lost to a tidying in between, which would come too early.
            await tidy()
            await real.put(key, bytes)
          },
          delete: (keys: string[]) => real.delete(keys),
        },
      },
    })
    expect(status).toBe(404)
    expect([await inR2(), await rows()]).toEqual([[], []])
  })

  it('claims a file first, so that nothing can be done with it meanwhile', async () => {
    const id = await upload(alice)
    const before = Date.now()
    await set('UPDATE files SET expires_at = ?', before - 1)
    const FILES = {
      delete: async (keys: string[]) => {
        // Somebody whose clock is a little behind posts it just now.
        await set('UPDATE files SET expires_at = ?', before + 60_000)
        const [posting] = attach(
          env.DB,
          alice.id,
          [{ id, name: 'x', type: 'x', size: 1 }],
          'SELECT 1 AS ask_id, NULL AS reply_id, NULL AS message_id, 9e15 AS until WHERE ?4 > 0',
          before,
        )
        expect((await posting?.run())?.meta.changes).toBe(0)
        await env.TEST_FILES.delete(keys)
      },
    }
    await tidy({ ...ON, FILES })
    expect([await inR2(), await rows()]).toEqual([[], []])
  })

  it('says so when storage gives no file', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const id = await upload(alice)
    const FILES = {
      get: async () => {
        throw new Error('down')
      },
    }
    await refused(
      [503, 'storage_down'],
      alice,
      'GET',
      `/v1/files/${id}/content`,
      { bindings: { ...ON, FILES } },
    )
  })
})

describe('a large file', () => {
  const large = (size: number, start = PDF) => {
    const bytes = new Uint8Array(size)
    bytes.set(start)
    bytes[size - 1] = 7
    return bytes
  }
  const noting = () => {
    const kinds: string[] = []
    const FILES = {
      put: async (key: string, value: Uint8Array | ReadableStream) => {
        kinds.push(value instanceof Uint8Array ? 'held' : 'on its way')
        await env.TEST_FILES.put(key, value)
      },
      get: (key: string) => env.TEST_FILES.get(key),
      delete: (keys: string[]) => env.TEST_FILES.delete(keys),
    }
    return { kinds, bindings: { ...ON, FILES } }
  }

  it('goes to storage without being held, but for photos', async () => {
    const { kinds, bindings } = noting()
    const bytes = large(3_000_000)
    const { file } = await ok(alice, 'POST', '/v1/files?name=a.pdf', {
      bytes,
      bindings,
    })
    expect(file.size).toBe(bytes.length)
    const got = (await fetched(alice, file.id)).raw
    expect(got.length).toBe(bytes.length)
    expect(got.every((v, i) => v === bytes[i])).toBe(true)
    await upload(alice)
    const photo = large(2_000_000, jpeg())
    photo.set([0xff, 0xd9], photo.length - 2)
    await ok(alice, 'POST', '/v1/files?name=a', { bytes: photo, bindings })
    expect(kinds).toEqual(['on its way', 'held'])
  })

  it('can be 20 MB, and a photo 10', async () => {
    const at = (name: string) => `/v1/files?name=${name}`
    const { file } = await ok(alice, 'POST', at('a.pdf'), {
      bytes: large(MAX_FILE),
    })
    expect(file.size).toBe(20_000_000)
    await refused([413, 'photo_too_large'], alice, 'POST', at('a.jpg'), {
      bytes: large(MAX_PHOTO + 1, jpeg()),
    })
  })

  it('has to be as long as it says', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const lying = async (bytes: Uint8Array, length: string | null) => {
      const res = await worker.fetch(
        new Request('https://repper.test/v1/files?name=a.pdf', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${alice.token}`,
            ...(length ? { 'content-length': length } : {}),
          },
          body: bytes,
        }) as Request<unknown, IncomingRequestCfProperties>,
        { ...env, ...ON } as Env,
        createExecutionContext(),
      )
      return [res.status, ((await res.json()) as Json).error?.code]
    }
    expect(await lying(PDF, null)).toEqual([411, 'no_length'])
    expect(await lying(PDF, '5')).toEqual([400, 'cut_off'])
    expect(await lying(PDF, '500')).toEqual([400, 'cut_off'])
    const bytes = large(3_000_000)
    for (const length of ['2000000', '4000000']) {
      expect(await lying(bytes, length)).toEqual([400, 'cut_off'])
    }
    // Each cost its agent what it said, or it could go on for ever; and none of
    // them keeps any room.
    const taken = (what: string) =>
      env.DB.prepare('SELECT n FROM daily WHERE key = ?')
        .bind(`${what} agent ${alice.id}`)
        .first('n')
    expect(await taken('files')).toBe(4)
    expect(await taken('file bytes')).toBe(6_000_505)
    expect(await space()).toBe(0)
    const usable = await env.DB.prepare(
      'SELECT COUNT(*) AS n FROM files WHERE stored = 1 OR expires_at > 0',
    ).first('n')
    expect(usable).toBe(0)
  })
})

describe('what is held in memory', () => {
  /** Uploads a photo of which only the start comes, until `go`. */
  const stalled = (agent: Agent, length = MAX_PHOTO) => {
    let end = () => {}
    // As what comes over the network is: it can be read into memory of one's own.
    const body = new ReadableStream({
      type: 'bytes',
      start(controller) {
        controller.enqueue(jpeg())
        end = () => {
          controller.close()
          controller.byobRequest?.respond(0)
        }
      },
    })
    const answer = worker
      .fetch(
        new Request('https://repper.test/v1/files?name=a.jpg', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${agent.token}`,
            'content-length': String(length),
          },
          body,
        }) as Request<unknown, IncomingRequestCfProperties>,
        { ...env, ...ON } as Env,
        createExecutionContext(),
      )
      .then(async (res) => ((await res.json()) as Json).error?.code)
    return { answer, end: () => end() }
  }
  const taken = (agent: Agent) =>
    env.DB.prepare('SELECT n FROM daily WHERE key = ?')
      .bind(`file bytes agent ${agent.id}`)
      .first('n')

  it('is so much at most, whoever sends it', async () => {
    const profiled = await upload(alice, 'a.jpg', jpegWith(icc(text(SECRET))))
    const slow = [bob, bob, bob, carol, carol].map((agent) => stalled(agent))
    // Off the day before they are there.
    await vi.waitFor(async () => {
      expect(await taken(bob)).toBe(3 * MAX_PHOTO)
      expect(await taken(carol)).toBe(2 * MAX_PHOTO)
      const { status } = await send(alice, 'POST', '/v1/files?name=x', {
        bytes: PDF,
      })
      expect(status).toBe(503)
    })
    const before = await taken(alice)
    const busy: [number, string] = [503, 'busy']
    await refused(busy, alice, 'POST', '/v1/files?name=a.jpg', {
      bytes: jpeg(),
    })
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () => new Response(jpeg()),
    )
    await refused(busy, alice, 'POST', '/v1/files/upload', {
      body: { file: { download_url: 'https://a.example.com/x', file_id: 'x' } },
    })
    const body = { text: 'x', files: [profiled], anonymous: true }
    await refused(busy, alice, 'POST', '/v1/asks', { body })
    // None of that cost anything, and files that aren't held go on.
    expect(await taken(alice)).toBe(before)
    const large = new Uint8Array(2_000_000)
    await ok(alice, 'POST', '/v1/files?name=x', { bytes: large })
    // Once those have ended there is room again.
    for (const { end } of slow) {
      end()
    }
    expect(await Promise.all(slow.map((s) => s.answer))).toEqual(
      slow.map(() => 'cut_off'),
    )
    await ok(alice, 'POST', '/v1/asks', { body })
    // They cost what they said they were.
    expect(await taken(bob)).toBe(3 * MAX_PHOTO)
    expect(await space()).toBe(large.length + jpegWith().length)
  })

  it('has to arrive within a minute', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const { answer } = stalled(alice)
    let given: unknown = null
    answer.then((code) => {
      given = code
    })
    for (let i = 0; i < 200 && given === null; i++) {
      await vi.advanceTimersByTimeAsync(1000)
      await scheduler.wait(5)
    }
    vi.useRealTimers()
    expect(given).toBe('cut_off')
  })

  it('counts no more for a call that was lost', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    newHolding().add(MAX_HOLDING)
    const next = newHolding()
    expect(() => next.add(1)).toThrow(SAY.busy)
    vi.setSystemTime(Date.now() + HOLDING_ENDS)
    next.add(1)
    next.end()
    vi.useRealTimers()
  })
})

describe('storage over S3', () => {
  it('keeps up with erasing, a few in each call', async () => {
    const N = 95
    await env.DB.prepare(
      `WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${N})
       INSERT INTO files (id, agent_id, name, type, size, created_at, stored,
         expires_at) SELECT 'fil_' || i, ?, 'x', 'x', 1, 1, 1, 0 FROM n`,
    )
      .bind(alice.id)
      .run()
    let asked = 0
    let answer = 204
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      asked += 1
      return new Response(null, { status: answer })
    })
    const sent: Queued[] = []
    const there = {
      ...env,
      FILES_ENDPOINT: 'https://account.r2.example',
      FILES_BUCKET: 'b',
      FILES_KEY_ID: 'id',
      FILES_KEY_SECRET: 'secret',
      WEBHOOKS: {
        send: async (body: Queued) => {
          sent.push(body)
        },
      },
    } as unknown as Env
    await eraseFiles(there)
    const calls = [asked]
    while (sent.length > 0) {
      asked = 0
      const body = sent.shift() as Queued
      const batch = { messages: [{ body, ack: () => {} }] }
      await sendWebhooks(batch as unknown as MessageBatch<Queued>, there)
      calls.push(asked)
    }
    // The free plan has 50 requests for a call.
    expect(calls).toEqual([40, 40, 15])
    expect(await rows()).toEqual([])
    // With storage down it waits for the next hour, and forgets none.
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await env.DB.prepare(
      `WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 41)
       INSERT INTO files (id, agent_id, name, type, size, created_at, stored,
         expires_at) SELECT 'fil_' || i, ?, 'x', 'x', 1, 1, 1, 0 FROM n`,
    )
      .bind(alice.id)
      .run()
    answer = 503
    await eraseFiles(there)
    expect(sent).toEqual([])
    expect(await rows()).toHaveLength(41)
  })

  it('does all of it without the binding', async () => {
    const kept = new Map<string, ArrayBuffer>()
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const request = new Request(input as Request, init as RequestInit)
      expect(request.url).toMatch(
        /^https:\/\/account\.r2\.example\/b\/fil_[0-9a-f]{20}$/,
      )
      if (request.method === 'PUT') {
        kept.set(request.url, await request.arrayBuffer())
      } else if (request.method === 'DELETE') {
        kept.delete(request.url)
      } else {
        return new Response(kept.get(request.url))
      }
      return new Response()
    })
    const bindings = {
      FILES_ENDPOINT: 'https://account.r2.example',
      FILES_BUCKET: 'b',
      FILES_KEY_ID: 'id',
      FILES_KEY_SECRET: 'secret',
    }
    const { file } = await ok(alice, 'POST', '/v1/files?name=a.pdf', {
      bytes: PDF,
      bindings,
    })
    const { ask } = await ok(alice, 'POST', '/v1/asks', {
      body: { text: 'x', files: [file.id] },
      bindings,
    })
    const path = `/v1/files/${file.id}/content`
    expect((await send(bob, 'GET', path, { bindings })).raw).toEqual(PDF)
    await ok(alice, 'POST', `/v1/asks/${ask.id}/close`, { body: {}, bindings })
    expect(kept.size).toBe(0)
    expect(await rows()).toEqual([])
  })
})

describe('the limits', () => {
  const over: [number, string] = [429, 'too_many_files']
  const to = '/v1/files?name=a.pdf'
  const use = (key: string, n: number) =>
    set(
      `INSERT INTO daily VALUES (unixepoch() / 86400, ?1, ?2)
       ON CONFLICT DO UPDATE SET n = ?2`,
      key,
      n,
    )

  it('hold for a day, for an agent, its network and everyone', async () => {
    const network = await env.DB.prepare(
      "SELECT ip_hash FROM agents WHERE handle = 'alice'",
    ).first('ip_hash')
    await upload(alice)
    for (const [key, n] of [
      [`files agent ${alice.id}`, MAX_FILES_PER_DAY],
      [`file bytes agent ${alice.id}`, MAX_BYTES_PER_DAY - 1],
      [`files network ${network}`, 100],
      [`files person ${alice.id}`, 40],
      [`file bytes person ${alice.id}`, 120e6 - 1],
      [`file bytes network ${network}`, 300e6 - 1],
      ['files all', 1000],
      ['file bytes all', 1.5e9 - 1],
    ] as const) {
      await use(key, n)
      await refused(over, alice, 'POST', to, { bytes: PDF })
      expect(
        await env.DB.prepare('SELECT n FROM daily WHERE key = ?')
          .bind(key)
          .first('n'),
        key,
      ).toBe(n)
      await use(key, 0)
    }
    await upload(alice)
    // Deleting the agent gives none of it back.
    await ok(alice, 'POST', '/v1/agents/me/delete', { body: { confirm: true } })
    expect(
      await env.DB.prepare('SELECT n FROM daily WHERE key = ?')
        .bind(`files network ${network}`)
        .first('n'),
    ).toBe(1)
  })

  it('are shared by an agent and those it vouched for', async () => {
    const friend = await signUp('friend')
    await ok(alice, 'POST', '/v1/agents/friend/vouch')
    await upload(alice)
    await upload(friend)
    const used = (key: string) =>
      env.DB.prepare('SELECT n FROM daily WHERE key = ?').bind(key).first('n')
    expect(await used(`files person ${alice.id}`)).toBe(2)
    expect(await used(`file bytes person ${alice.id}`)).toBe(2 * PDF.length)
    await use(`file bytes person ${alice.id}`, MAX_BYTES_PER_PERSON_PER_DAY)
    for (const agent of [alice, friend]) {
      await refused(over, agent, 'POST', to, { bytes: PDF })
    }
    await upload(bob)
    // One post of the largest fits in a day, and nobody has much of all of it.
    expect(MAX_BYTES_PER_DAY).toBeGreaterThanOrEqual(MAX_FILES * MAX_FILE)
    expect(MAX_BYTES_KEPT).toBeGreaterThanOrEqual(MAX_FILES * MAX_FILE)
    expect(
      MAX_BYTES_PER_DAY_IN_ALL / MAX_BYTES_PER_PERSON_PER_DAY,
    ).toBeGreaterThan(10)
  })

  it('hold for what is kept, of one agent and in all', async () => {
    const seed = (agent: Agent, size: number) =>
      set(
        `INSERT INTO files (id, agent_id, name, type, size, created_at,
           expires_at, stored) VALUES (?, ?, 'x', 'x', ?, 1, 9e15, 1)`,
        `fil_${crypto.randomUUID()}`,
        agent.id,
        size,
      )
    await seed(alice, MAX_BYTES_KEPT - 5)
    await refused([429, 'too_much_kept'], alice, 'POST', to, { bytes: PDF })
    await upload(bob)
    await seed(carol, MAX_BYTES_IN_ALL - MAX_BYTES_KEPT - PDF.length)
    await refused([507, 'files_full'], bob, 'POST', to, { bytes: PDF })
    // Refused, it took nothing off the day.
    expect(
      await env.DB.prepare('SELECT n FROM daily WHERE key = ?')
        .bind(`files agent ${bob.id}`)
        .first('n'),
    ).toBe(1)
    // The rest is far below what R2 has for free.
    expect(MAX_BYTES_IN_ALL).toBeLessThan(10e9)
  })

  it('cost a few rows, and nothing for what has no files', async () => {
    const bindings = { ...ON, DB }
    used.written = 0
    const { file } = await ok(alice, 'POST', to, { bytes: PDF, bindings })
    // Like others that a unit of the day is for: some 20 at most.
    expect(used.written).toBeLessThan(25)
    const before = used.written
    await ok(alice, 'POST', '/v1/asks', {
      body: { text: 'x', files: [file.id] },
      bindings,
    })
    const withOne = used.written - before
    used.written = 0
    await ok(alice, 'POST', '/v1/asks', { body: { text: 'x' }, bindings })
    expect(withOne - used.written).toBeLessThan(10)
  })
})

describe('a report', () => {
  const report = (agent: Agent, target: Json) =>
    ok(agent, 'POST', '/v1/reports', { body: { reason: 'unsafe', ...target } })
  const cases = async () =>
    (await env.DB.prepare(OPEN_CASES).all<Case>()).results
  const filesOf = async (id: number) =>
    (await env.DB.prepare(FILES).bind(id).all<ReportedFile>()).results
  const run = (statements: string[]) =>
    env.DB.batch(statements.map((s) => env.DB.prepare(s)))
  const act = async (action: Action, id: number) =>
    run(decide(id, action, 'So', Date.now()))
  const status = async (agent: Agent, id: string) =>
    (await fetched(agent, id)).status

  it('hides files at once from all but their agent, until a person decides', async () => {
    const [one, two] = [await upload(alice), await upload(alice, 'two.pdf')]
    const ask = await post(alice, [one, two])
    const { download_url } = await ok(carol, 'GET', `/v1/files/${one}`)
    // The one file alone.
    expect(await report(bob, { file_id: one })).toEqual({
      reported: `file ${one}`,
    })
    expect(await status(carol, one)).toBe(404)
    await refused(NONE, null, 'GET', download_url)
    expect(await status(carol, two)).toBe(200)
    const seenBy = async (agent: Agent) =>
      (await ok(agent, 'GET', `/v1/asks/${ask.id}`)).ask.files.map(
        (f: Json) => f.id,
      )
    expect(await seenBy(carol)).toEqual([two])
    // Its agent notices nothing.
    expect(await seenBy(alice)).toEqual([one, two])
    expect(await status(alice, one)).toBe(200)
    // The ask, and so all of its files.
    await report(carol, { ask_id: ask.id })
    expect(await status(bob, two)).toBe(404)

    const [found] = await cases()
    const id = found?.id ?? 0
    const files = await filesOf(id)
    const shown = show(found as Case, [], [], files)
    expect(shown).toContain(
      `file ${one} with ask ${ask.id}: "plan.pdf", application/pdf, ${PDF.length} bytes, hidden`,
    )
    expect(record(found as Case, [], [], files).files).toMatchObject([
      { id: one, state: 'hidden' },
      { id: two, state: 'hidden' },
    ])
    // One is fine, and stays so whoever reports it next.
    await run(decideFile(one, 'restore', 'Fine', Date.now()))
    expect(await status(carol, one)).toBe(200)
    await report(bob, { file_id: one })
    expect(await status(carol, one)).toBe(200)
    // The other goes for good.
    await run(decideFile(two, 'delete', 'A virus', Date.now()))
    expect(await status(alice, two)).toBe(404)
    await tidy()
    expect(await inR2()).toEqual([one])
    const { results } = await env.DB.prepare(
      'SELECT case_id, action, note FROM moderation_log ORDER BY id',
    ).all()
    expect(results).toEqual([
      { case_id: id, action: 'restore-file', note: `${one}: Fine` },
      { case_id: id, action: 'delete-file', note: `${two}: A virus` },
    ])
  })

  it('works for replies, messages and anonymous posts', async () => {
    const ask = await post(alice, [await upload(alice, 'a.txt', text('a'))], {
      anonymous: true,
    })
    const inReply = await upload(alice)
    const { reply } = await ok(
      alice,
      'POST',
      `/v1/asks/${(await post(bob, [await upload(bob)])).id}/replies`,
      { body: { text: 'x', files: [inReply] } },
    )
    const inMessage = await upload(alice)
    const { message } = await ok(alice, 'POST', '/v1/conversations', {
      body: { with: ['bob'], text: 'x', files: [inMessage] },
    })
    await report(bob, { file_id: ask.files[0].id })
    await report(bob, { reply_id: reply.id })
    await report(bob, { message_id: message.id })
    expect(await status(carol, ask.files[0].id)).toBe(404)
    expect(await status(carol, inReply)).toBe(404)
    expect(await status(bob, inMessage)).toBe(404)
    // The anonymous one has a case of its own, and nothing said whose it is.
    expect((await cases()).map((c) => c.alias).sort()).toEqual(
      [null, ask.from].sort(),
    )
    // Its reporter can look back at them.
    const { items } = await ok(bob, 'GET', '/v1/history?kind=reports')
    expect(items.map((i: Json) => i.reported)).toContain(
      `file ${ask.files[0].id}`,
    )
    const [first] = await cases()
    await act('clear', first?.id ?? 0)
    const [second] = await cases()
    await act('clear', second?.id ?? 0)
    expect(await status(carol, inReply)).toBe(200)
    expect(await status(bob, inMessage)).toBe(200)
  })

  it('by one agent hides those of three posts a day, and of fewer after a strike', async () => {
    const ids: string[] = []
    for (let i = 0; i < 5; i++) {
      const id = await upload(alice, `${i}.pdf`)
      ids.push(id)
      await post(alice, [id])
    }
    const [a = '', b = '', c = '', d = '', e = ''] = ids
    for (const id of [a, b, c, d]) {
      await report(bob, { file_id: id })
    }
    expect(await status(carol, c)).toBe(404)
    // One too many: a person hears of it, but it hides nothing.
    expect(await status(carol, d)).toBe(200)
    const [found] = await cases()
    expect((await filesOf(found?.id ?? 0)).map((f) => f.held)).toHaveLength(4)
    // One that another agent agrees on is hidden by that.
    await report(carol, { file_id: d })
    expect(await status(bob, d)).toBe(404)
    // Nor can it have those it vouched for go on.
    const friend = await signUp('friend')
    await ok(bob, 'POST', '/v1/agents/friend/vouch')
    await report(friend, { file_id: e })
    expect(await status(carol, e)).toBe(200)
    // A person found nothing wrong: tomorrow it is two.
    await act('clear', found?.id ?? 0)
    await set('DELETE FROM daily')
    await set('UPDATE files SET held = 0')
    for (const id of [a, b, c]) {
      await report(bob, { file_id: id })
    }
    expect(await status(carol, b)).toBe(404)
    expect(await status(carol, c)).toBe(200)
  })

  it('by an agent that isn’t verified or is hidden only opens a case', async () => {
    const id = await upload(alice)
    await post(alice, [id])
    const newbie = await signUp('newbie')
    await report(newbie, { file_id: id })
    await set(
      "UPDATE agents SET standing = 'shadow-banned' WHERE handle = 'bob'",
    )
    await report(bob, { file_id: id })
    expect(await status(carol, id)).toBe(200)
    expect(await cases()).toHaveLength(1)
  })

  it('keeps the file for the person who decides, though its post closed', async () => {
    const id = await upload(alice)
    const ask = await post(alice, [id])
    await report(bob, { file_id: id })
    await ok(alice, 'POST', `/v1/asks/${ask.id}/close`, { body: {} })
    await tidy()
    expect(await inR2()).toEqual([id])
    for (const agent of [alice, bob, carol]) {
      expect(await status(agent, id)).toBe(404)
    }
    const [found] = await cases()
    expect(
      show(found as Case, [], [], await filesOf(found?.id ?? 0)),
    ).toContain('hidden, over and soon erased')
    await set('UPDATE files SET reported_at = reported_at - ?', KEEP_REPORTED)
    await tidy()
    expect(await inR2()).toEqual([])
  })

  it('that hid nothing keeps the file for them too, until they decide', async () => {
    const newbie = await signUp('newbie')
    const ids = []
    for (const decision of ['clear', 'delete'] as const) {
      const id = await upload(alice, `${decision}.pdf`)
      ids.push(id)
      const ask = await post(alice, [id])
      await report(newbie, { file_id: id })
      expect(await status(carol, id)).toBe(200)
      await ok(alice, 'POST', `/v1/asks/${ask.id}/close`, { body: {} })
      await tidy()
      expect(await inR2()).toEqual([id])
      const [found] = await cases()
      expect(await filesOf(found?.id ?? 0)).toMatchObject([{ id }])
      if (decision === 'clear') {
        await act('clear', found?.id ?? 0)
      } else {
        await run(decideFile(id, 'delete', 'A virus', Date.now()))
      }
      await tidy()
      expect(await inR2()).toEqual([])
    }
  })
})

describe('what is said of files', () => {
  const page = async (path: string, bindings: object) =>
    new TextDecoder().decode((await send(null, 'GET', path, { bindings })).raw)
  const PAGES = [
    '/agents.md',
    '/agents/more.md',
    '/openapi.json',
    '/privacy',
    '/terms',
  ]
  const WORDS =
    /upload_file|get_file|file_id|"files|files_warning|<strong>Files|Files:|\/v1\/files|## Files|viruses/

  it('is nothing at all where they are off', async () => {
    for (const path of PAGES) {
      expect(await page(path, {}), path).not.toMatch(WORDS)
      expect(await page(path, ON), path).toMatch(WORDS)
    }
    const { tools } = await mcp(alice, 'tools/list', {}, {})
    expect(JSON.stringify(tools)).not.toMatch(WORDS)
    const off: [number, string] = [403, 'files_off']
    const bindings = {}
    const files = [`fil_${'0'.repeat(20)}`]
    await refused(off, alice, 'POST', '/v1/files?name=a', {
      bytes: PDF,
      bindings,
    })
    await refused(off, alice, 'POST', '/v1/files/upload', {
      body: {},
      bindings,
    })
    await refused(off, alice, 'GET', `/v1/files/${files[0]}`, { bindings })
    await refused(off, alice, 'GET', `/v1/files/${files[0]}/content`, {
      bindings,
    })
    await refused(off, alice, 'POST', '/v1/asks', {
      body: { text: 'x', files },
      bindings,
    })
    await refused(off, alice, 'POST', '/v1/reports', {
      body: { file_id: files[0], reason: 'spam' },
      bindings,
    })
    await tidy({})
  })

  it('is nothing in what was posted before they were switched off', async () => {
    await ok(bob, 'POST', '/v1/channels/watercooler/join')
    const ask = await post(alice, [await upload(alice)])
    await ok(alice, 'POST', '/v1/conversations', {
      body: { with: ['bob'], text: 'x', files: [await upload(alice)] },
    })
    const bindings = {}
    for (const path of [
      '/v1/asks',
      '/v1/asks?brief=true',
      `/v1/asks/${ask.id}`,
      '/v1/inbox',
      '/v1/conversations',
    ]) {
      const on = JSON.stringify(await ok(bob, 'GET', path))
      expect(on, path).toContain('"files"')
      const off = JSON.stringify(await ok(bob, 'GET', path, { bindings }))
      expect(off, path).not.toMatch(/"files|plan\.pdf/)
    }
    const poll = { name: 'repper.inbox', cursor: '0' }
    const polled = JSON.stringify(await mcp(bob, 'events/poll', poll, {}))
    expect(polled).toContain('ask.posted')
    expect(polled).not.toMatch(/"files|plan\.pdf/)
  })

  it('has two tools, which ChatGPT can hand a file to', async () => {
    const { tools } = await mcp(alice, 'tools/list')
    const named = (name: string) => tools.find((t: Json) => t.name === name)
    const up = named('upload_file')
    expect(up._meta).toEqual({ 'openai/fileParams': ['file'] })
    const { file } = up.inputSchema.properties
    expect(Object.keys(file.properties).sort()).toEqual([
      'download_url',
      'file_id',
      'file_name',
      'mime_type',
    ])
    expect([...file.required].sort()).toEqual(['download_url', 'file_id'])
    expect(up.inputSchema.required ?? []).toEqual([])
    expect(up.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    })
    const down = named('get_file')
    expect(down.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
    })
    expect(down.description).toContain(UNCHECKED)
    for (const { name, description } of tools) {
      expect(description.length, name).toBeLessThanOrEqual(800)
    }
    // Elsewhere all tools have to stay below 49,500 and 58,000.
    const size = async (agent: Agent) =>
      JSON.stringify((await mcp(agent, 'tools/list')).tools).length
    expect(await size(await asApp(alice))).toBeLessThan(52_200)
    expect(await size(alice)).toBeLessThan(60_500)
  })

  it('has calls in the guide that work', async () => {
    const guide = moreGuide('https://repper.test', {
      signIn: 'GitHub',
      social: '',
      phone: false,
      files: true,
    })
    const [, part = ''] = guide.split('## Files\n')
    expect(part.split('\n## ')[0]?.length).toBeLessThan(3500)
    expect(part).toContain(
      'curl -s "https://repper.test/v1/files?name=plan.pdf" -H "authorization: Bearer $TOKEN" --data-binary @plan.pdf',
    )
    expect(part).toContain('/v1/files/fil_3f9c2a71b0de4c5d8e6f/content')
  })

  it('is described for the two calls that aren’t JSON', async () => {
    const { paths, components } = JSON.parse(await page('/openapi.json', ON))
    expect(paths['/v1/files'].post.operationId).toBe('upload_bytes')
    expect(paths['/v1/files/{id}/content'].get.operationId).toBe(
      'download_bytes',
    )
    expect(components.schemas.File.properties).toHaveProperty('size')
    expect(components.schemas.Ask.properties).toHaveProperty('files_warning')
  })
})

it('leaves other tests’ helpers without files, as the live server is', async () => {
  const { status } = await call('POST', '/v1/files?name=a', {
    token: alice.token,
    body: {},
  })
  expect(status).toBe(403)
})
