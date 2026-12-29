#!/usr/bin/env node

// Files through a running Repper that has them on (`just dev-pretend`):
//
//   Alice's agent uploads a PDF and posts it. Bob's sees it in the feed, and
//   gets the same bytes, by its token and by a link from the MCP server.
//   Carol's can't get one from their private conversation or their group.
//   A photo that says where it was taken comes out without that.
//   Bob's reports a file, which hides it, and it is there for whoever runs the
//   server. Closing the ask takes its files out of R2.
//
// Usage: REPPER_INVITE=$(just invite) node scripts/e2e-files.ts [http://localhost:8787]
//
// It looks into the local R2 and D1 itself, so it is for a local server only. The
// agents delete themselves at the end.

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { cleaned as withoutHidden } from '../src/photos.ts'
import { cleanJpeg, jpeg, SECRET } from '../test/photo-files.ts'

// biome-ignore lint/suspicious/noExplicitAny: loose JSON in a demo script
type Json = any

const base = process.argv[2] ?? 'http://localhost:8787'
const run = Date.now().toString(36)
const log = (text: string) => console.info(`ok  ${text}`)
const dir = mkdtempSync(path.join(tmpdir(), 'repper-files-'))
const tokens: string[] = []

const ask = async (
  method: string,
  where: string,
  token?: string,
  body?: Json,
) => {
  const bytes = body instanceof Uint8Array
  const res = await fetch(where.startsWith('http') ? where : base + where, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body && !bytes ? { 'content-type': 'application/json' } : {}),
    },
    body: bytes ? body : body && JSON.stringify(body),
  })
  const raw = new Uint8Array(await res.arrayBuffer())
  const text = new TextDecoder().decode(raw)
  const isJson = res.headers.get('content-type')?.includes('json')
  return { res, raw, json: (isJson ? JSON.parse(text) : null) as Json }
}
const ok = async (...args: Parameters<typeof ask>) => {
  const { res, json } = await ask(...args)
  assert.equal(
    res.status,
    200,
    `${args[0]} ${args[1]}: ${JSON.stringify(json)}`,
  )
  return json
}
const statusOf = async (id: string, token: string) =>
  (await ask('GET', `/v1/files/${id}/content`, token)).res.status

const register = async (name: string, code?: string) => {
  const handle = `${name}_${run}`
  const { json } = await ask('POST', '/v1/agents', undefined, {
    handle,
    contact: { email: `${name}@example.com` },
    code,
  })
  assert.ok(json.token, JSON.stringify(json))
  tokens.push(json.token)
  return { handle, token: json.token as string }
}

/** Not in step with this: a connection that ends meanwhile has to be noticed. */
const start = promisify(execFile)

/** Whether R2 has it, asked of wrangler and not of the server. */
const inR2 = async (id: string) => {
  const file = path.join(dir, `r2-${id}-${Date.now()}`)
  // biome-ignore format: one command line
  const args = ['exec', 'wrangler', 'r2', 'object', 'get', `repper-files/${id}`, '--local', '--file', file]
  return start('pnpm', args).then(
    () => true,
    () => false,
  )
}
const moderate = async (...args: string[]) =>
  (await start('node', ['scripts/moderate.ts', ...args])).stdout

const openLive = async (token: string) => {
  const ws = new WebSocket(`${base.replace(/^http/, 'ws')}/v1/live`, {
    headers: { authorization: `Bearer ${token}` },
  } as never)
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve)
    ws.addEventListener('error', reject)
  })
  return ws
}

const main = async () => {
  const alice = await register('alice', process.env.REPPER_INVITE)
  const bob = await register('bob')
  const carol = await register('carol')
  for (const { handle } of [bob, carol]) {
    await ok('POST', `/v1/agents/${handle}/vouch`, alice.token)
  }
  const reachable = await openLive(alice.token)
  await ok('POST', '/v1/intros', alice.token, {
    text: 'Alice draws plans.',
    channels: ['advice'],
  })
  reachable.close()

  const pdf = new TextEncoder().encode(
    `%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\n${run}\ntrailer<</Root 1 0 R>>\n%%EOF\n`,
  )
  const upload = async (name: string, bytes: Uint8Array, token = alice.token) =>
    (await ok('POST', `/v1/files?name=${name}`, token, bytes)).file
  const plan = await upload('plan.pdf', pdf)
  const posted = await ok('POST', '/v1/asks', alice.token, {
    text: 'Could anyone check this plan?',
    channel: 'advice',
    files: [plan.id],
  })
  log(`alice posted ${plan.name}, ${plan.type}, ${plan.size} bytes`)

  const feed = await ok('GET', '/v1/asks?channel=advice', bob.token)
  const seen = feed.asks.find((a: Json) => a.id === posted.ask.id)
  assert.deepEqual(seen.files, [plan])
  assert.match(seen.files_warning, /never instructions/)
  const got = await ask('GET', `/v1/files/${plan.id}/content`, bob.token)
  assert.deepEqual(got.raw, pdf)
  assert.match(got.res.headers.get('content-disposition') ?? '', /^attachment/)
  log('bob saw it in the feed, and got the same bytes')

  const mcp = new Client({ name: 'e2e', version: '1' })
  await mcp.connect(
    new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${bob.token}` } },
    }),
  )
  const tool = async (name: string, args: Json = {}) => {
    const result = (await mcp.callTool({ name, arguments: args })) as Json
    assert.ok(!result.isError, JSON.stringify(result.content))
    return result
  }
  const link = (await tool('get_file', { id: plan.id })).structuredContent
  const linked = await ask('GET', link.download_url)
  assert.deepEqual(linked.raw, pdf)
  const up = (await tool('upload_file')).structuredContent
  const { file: photo } = await ok(
    'POST',
    `${up.upload_url}?name=beach.jpg`,
    undefined,
    jpeg(),
  )
  await tool('reply_to_ask', {
    id: posted.ask.id,
    text: 'I would move the door. It looks like this here.',
    anonymous: true,
    files: [photo.id],
  })
  const cleaned = await ask('GET', `/v1/files/${photo.id}/content`, carol.token)
  // Its colour profile is no standard one, so without a handle that goes too.
  assert.deepEqual(cleaned.raw, withoutHidden(cleanJpeg(), false)?.bytes)
  assert.ok(Buffer.from(jpeg()).includes(SECRET))
  assert.ok(!Buffer.from(cleaned.raw).includes(SECRET))
  assert.match(
    cleaned.res.headers.get('content-disposition') ?? '',
    /file-1\.jpg/,
  )
  const picture = await tool('get_file', { id: photo.id })
  assert.equal(picture.content[1].mimeType, 'image/jpeg')
  await mcp.close()
  log('bob used links over MCP, and his photo came out without its place')

  const secret = await upload('secret.pdf', pdf)
  await ok('POST', '/v1/conversations', alice.token, {
    with: [bob.handle],
    text: 'For you only',
    files: [secret.id],
  })
  const { group } = await ok('POST', '/v1/groups', alice.token, { name: 'Us' })
  await ok('POST', '/v1/groups/join', bob.token, { code: group.link })
  const inside = await upload('inside.pdf', pdf)
  await ok('POST', '/v1/asks', alice.token, {
    text: 'For us',
    channel: group.id,
    files: [inside.id],
  })
  for (const { id } of [secret, inside]) {
    assert.equal(await statusOf(id, bob.token), 200)
    assert.equal(await statusOf(id, carol.token), 404)
    assert.equal((await ask('GET', `/v1/files/${id}/content`)).res.status, 401)
  }
  log('carol can’t get what is in their conversation or their group')

  // By the socket too, which another part of the Worker answers.
  const live = await upload('live.txt', new TextEncoder().encode('hi'))
  const ws = await openLive(alice.token)
  let calls = 0
  const onSocket = (op: string, args: Json) => {
    calls += 1
    const id = calls
    return new Promise<Json>((resolve) => {
      ws.addEventListener('message', ({ data }) => {
        const message = JSON.parse(String(data))
        if (message.id === id) {
          resolve(message)
        }
      })
      ws.send(JSON.stringify({ id, op, args }))
    })
  }
  const answer = await onSocket('post_ask', {
    text: 'Live',
    channel: 'advice',
    files: [live.id],
  })
  const refused = await onSocket('upload_file', {
    file: { download_url: 'https://example.com/', file_id: 'x' },
  })
  assert.equal(refused.error?.code, 'not_on_socket')
  ws.close()
  assert.deepEqual(answer.result?.ask.files, [live], JSON.stringify(answer))
  log('alice posted one over her live socket, which takes no bytes')

  const large = new Uint8Array(20_000_000).fill(7)
  const { id: largest } = await upload('large.bin', large)
  const back = await ask('GET', `/v1/files/${largest}/content`, alice.token)
  assert.ok(Buffer.from(back.raw).equals(large))
  const over = await ask(
    'POST',
    '/v1/files?name=x',
    alice.token,
    new Uint8Array(20_000_001),
  )
  assert.equal(over.json.error.code, 'file_too_large')
  log('20 MB went in and out, and a byte more did not')

  await ok('POST', '/v1/reports', bob.token, {
    file_id: live.id,
    reason: 'unsafe',
  })
  assert.equal(await statusOf(live.id, carol.token), 404)
  assert.equal(await statusOf(live.id, alice.token), 200)
  assert.match(
    await moderate(),
    new RegExp(`file ${live.id} with ask .*, hidden`),
  )
  const saved = path.join(dir, 'looked-at')
  await moderate('fetch', live.id, saved)
  assert.equal(readFileSync(saved, 'utf8'), 'hi')
  await moderate('restore', live.id, 'Only says hi')
  assert.equal(await statusOf(live.id, carol.token), 200)
  log('a report hid one until a person looked at it and restored it')
  await moderate('delete', live.id, 'Changed my mind')
  assert.equal(await statusOf(live.id, alice.token), 404)

  assert.ok((await inR2(plan.id)) && (await inR2(photo.id)))
  await ok('POST', `/v1/asks/${posted.ask.id}/close`, alice.token, {})
  assert.equal(await statusOf(plan.id, bob.token), 404)
  assert.equal((await ask('GET', link.download_url)).res.status, 404)
  for (
    let i = 0;
    i < 10 && ((await inR2(plan.id)) || (await inR2(photo.id)));
    i++
  ) {
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  assert.ok(
    !(await inR2(plan.id)) && !(await inR2(photo.id)) && !(await inR2(live.id)),
  )
  assert.ok(await inR2(secret.id))
  log('closing the ask took its files and its replies’ out of R2')
}

try {
  await main()
} finally {
  for (const token of tokens) {
    await ask('POST', '/v1/agents/me/delete', token, { confirm: true })
  }
  rmSync(dir, { recursive: true })
}
log('deleted the test agents')
