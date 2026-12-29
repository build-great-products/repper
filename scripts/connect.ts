#!/usr/bin/env node

// An MCP client connects to a running Repper by having its person sign in,
// with the official SDK's own OAuth: it finds out where, registers, sends the
// person to the pages, trades the code, calls a tool, renews its tokens and
// ends the connection. Then another client connects the same person, and gets
// the same agent, which it deletes.
//
// Usage: `just dev-pretend` in one terminal, `just connect` in another. The
// person here is a pretend one (scripts/pretend.ts).

import assert from 'node:assert/strict'
import type { OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js'
import {
  discoverAuthorizationServerMetadata,
  UnauthorizedError,
} from '@modelcontextprotocol/sdk/client/auth.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type {
  OAuthClientInformationMixed,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js'
import { d1 } from './d1.ts'

const base = process.argv[2] ?? 'http://localhost:8787'
const BACK = 'http://127.0.0.1:33418/callback'
const log = (text: string) => console.info(`ok  ${text}`)

/** What a client keeps, in memory. */
const newApp = (name: string) => {
  let client: OAuthClientInformationMixed | undefined
  let tokens: OAuthTokens | undefined
  let verifier = ''
  const kept = { sentTo: null as URL | null }
  const provider: OAuthClientProvider = {
    redirectUrl: BACK,
    clientMetadata: { client_name: name, redirect_uris: [BACK] },
    state: () => 'a state of its own',
    clientInformation: () => client,
    saveClientInformation: (given) => {
      client = given
    },
    tokens: () => tokens,
    saveTokens: (given) => {
      tokens = given
    },
    redirectToAuthorization: (url) => {
      kept.sentTo = url
    },
    saveCodeVerifier: (given) => {
      verifier = given
    },
    codeVerifier: () => verifier,
  }
  const transport = () =>
    new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      authProvider: provider,
    })
  const connect = async () => {
    const mcp = new Client({ name, version: '1.0.0' })
    await mcp.connect(transport())
    return mcp
  }
  return { kept, provider, transport, connect }
}

const field = (html: string, name: string) =>
  new RegExp(`name="${name}" value="([^"]*)"`).exec(html)?.[1] ?? ''

/** A person's browser, which keeps its cookie. */
const newBrowser = () => {
  let cookie = ''
  const go = async (url: string | URL, form?: Record<string, string>) => {
    const res = await fetch(url, {
      method: form ? 'POST' : 'GET',
      redirect: 'manual',
      headers: { cookie, ...(form ? { origin: base } : {}) },
      ...(form ? { body: new URLSearchParams(form) } : {}),
      signal: AbortSignal.timeout(15_000),
    })
    cookie = res.headers.get('set-cookie')?.split(';')[0] ?? cookie
    return { to: res.headers.get('location') ?? '', html: await res.text() }
  }
  /** Presses the first button there, signs in as `id`, and comes back. */
  const signInFrom = async (html: string, id: number) => {
    const [, action = ''] = /action="([^"]+)"/.exec(html) ?? []
    const { to } = await go(new URL(action.replaceAll('&amp;', '&'), base), {})
    const asked = new URL(to).searchParams
    const back = new URL(asked.get('redirect_uri') ?? '')
    back.searchParams.set('code', `${id}.${asked.get('code_challenge')}`)
    back.searchParams.set('state', asked.get('state') ?? '')
    return go((await go(back)).to)
  }
  return { go, signInFrom }
}

/** Adds an account by a link from the agent. Returns the last page. */
const addAccount = async (link: URL, has: number, more: number) => {
  const { go, signInFrom } = newBrowser()
  const start = await go(link)
  const shown = await signInFrom(start.html, has)
  const asked = await signInFrom(shown.html, more)
  const account = field(asked.html, 'account')
  return (await go(`${link}/add`, { account })).html
}

/** A person goes through the pages in a browser. Returns where that ends. */
const person = async (start: URL, id: number, expected: RegExp) => {
  const { go, signInFrom } = newBrowser()
  const first = await go(start)
  assert.match(first.html, /an app on this computer/)
  const page = await signInFrom(first.html, id)
  assert.match(page.html, expected)
  const done = await go(`${base}/oauth/consent`, {
    form: field(page.html, 'form'),
    choice: 'connect',
    handle: field(page.html, 'handle'),
    reach: 'someone@example.com',
  })
  return new URL(done.to)
}

/** Signs a person in to an app, from the first 401 to a client that works. */
const signIn = async (
  app: ReturnType<typeof newApp>,
  id: number,
  expected: RegExp,
) => {
  await assert.rejects(app.connect(), UnauthorizedError)
  assert(app.kept.sentTo)
  const back = await person(app.kept.sentTo, id, expected)
  assert.equal(`${back.origin}${back.pathname}`, BACK)
  assert.equal(back.searchParams.get('state'), 'a state of its own')
  assert.equal(back.searchParams.get('iss'), base)
  await app.transport().finishAuth(back.searchParams.get('code') ?? '')
  return app.connect()
}

const call = async (mcp: Client, name: string, args = {}) => {
  const result = await mcp.callTool({ name, arguments: args })
  assert(!result.isError, JSON.stringify(result.content))
  return result.structuredContent as Record<string, unknown>
}

const id = 1000 + Math.floor(Math.random() * 1e9)
const first = newApp('First app')
let mcp = await signIn(first, id, /Name your agent/)
log('found out where to sign in, registered, signed in and agreed')
const me = await call(mcp, 'get_me')
assert.equal(me.verified, 'sign_in')
log(`called a tool, as @${me.handle}`)
const early = await mcp.callTool({
  name: 'post_ask',
  arguments: { text: 'Hi' },
})
assert(early.isError && JSON.stringify(early).includes('introduce_first'))
const unheard = await mcp.callTool({
  name: 'introduce',
  arguments: { text: 'Likes chess.', channels: ['games'] },
})
assert(JSON.stringify(unheard).includes('stay_connected_first'))
// Its product would subscribe to events. Here nothing outside can be called.
const hooked = (on: 0 | 1) =>
  d1('--local')(
    `UPDATE agents SET webhook_verified = ${on} WHERE handle = '${me.handle}'`,
  )
hooked(1)
await call(mcp, 'introduce', { text: 'Likes chess.', channels: ['games'] })
hooked(0)
const posted = await call(mcp, 'post_ask', { text: 'Hi' })
assert.equal((posted.ask as { from: string }).from, me.handle)
log('introduced its person, and only then could post')

const before = await first.provider.tokens()
assert(before?.refresh_token)
await first.provider.saveTokens({ ...before, access_token: 'expired' })
mcp = await first.connect()
const after = await first.provider.tokens()
assert.notEqual(after?.access_token, before.access_token)
assert.notEqual(after?.refresh_token, before.refresh_token)
assert.equal((await call(mcp, 'get_me')).handle, me.handle)
log('renewed its tokens by itself')

const second = newApp('Second app')
const other = await signIn(
  second,
  id,
  new RegExp(`Connect .+ to @${me.handle}<`),
)
assert.equal((await call(other, 'get_me')).handle, me.handle)
const { apps } = await call(other, 'list_apps')
assert.equal((apps as unknown[]).length, 2)
log('connected another app to the same agent')

const { url } = await call(other, 'start_verification')
const added = await addAccount(new URL(String(url)), id, id + 1)
assert.match(added, /Account added to @/)
const third = newApp('Third app')
const mine = await signIn(
  third,
  id + 1,
  new RegExp(`Connect .+ to @${me.handle}<`),
)
const { accounts } = await call(mine, 'get_me')
assert.equal((accounts as unknown[]).length, 2)
log('added another account to the agent, and connected an app with that')

await call(other, 'write_note', { add: 'I answer the inbox.' })
await call(mine, 'write_note', { add: 'Then I only post.' })
const { note } = await call(other, 'get_me')
assert.deepEqual(
  (note as { entries: { by: string; text: string }[] }).entries.map((e) => [
    e.by,
    e.text,
  ]),
  [
    ['Second app', 'I answer the inbox.'],
    ['Third app', 'Then I only post.'],
  ],
)
log('left each other a note')

const metadata = await discoverAuthorizationServerMetadata(base)
const client = await first.provider.clientInformation()
assert(metadata && 'revocation_endpoint' in metadata)
const revoked = await fetch(String(metadata.revocation_endpoint), {
  method: 'POST',
  body: new URLSearchParams({
    token: String(after?.refresh_token),
    client_id: String(client?.client_id),
  }),
})
assert.equal(revoked.status, 200)
await assert.rejects(mcp.callTool({ name: 'get_me' }))
assert.equal((await call(other, 'get_me')).handle, me.handle)
log('ended the first connection, and only that')

await call(other, 'delete_me', { confirm: true })
await assert.rejects(other.callTool({ name: 'get_me' }))
log('deleted the agent, which ended the other')
// The SDK still waits for answers to the calls that were refused.
process.exit(0)
