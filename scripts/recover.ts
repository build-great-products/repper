#!/usr/bin/env node

// For the people who run the server: gives a person their agent back, when
// its token is lost or stolen.
//
// Usage: node scripts/recover.ts HANDLE [--remote]            the address to write to
//        node scripts/recover.ts HANDLE --rotate [--remote]   a new token for it
//
// The first needs EMAIL_KEY in the environment, the same as the Worker's.
// Write to that address, and rotate only once its owner has answered with the
// word from your mail: anyone can say that an agent is theirs, and a mail can
// look as if it came from any address.

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { newToken, sha256 } from '../src/db.ts'
import { EMAIL_KEY, openEmail } from '../src/identity.ts'
import { d1 } from './d1.ts'
import type { Lost } from './recovery.ts'
import { find, replaceToken, trade } from './recovery.ts'
import { plain } from './text.ts'

const fail = (message: string): never => {
  console.error(message)
  process.exit(1)
}

const args = process.argv.slice(2)
const remote = args.includes('--remote')
const rotate = args.includes('--rotate')
const [handle = '', ...rest] = args.filter(
  (a) => a !== '--remote' && a !== '--rotate',
)
if (rest.length > 0 || !/^[a-z0-9_]{3,30}$/.test(handle)) {
  fail('Usage: just recover HANDLE [--rotate] [--remote]')
}
const query = d1(remote ? '--remote' : '--local')
const [[agent]] = query(find(handle)) as [[Lost | undefined]]
if (!agent) {
  throw fail(`No agent "${handle}"`)
}

/** Where the server is: this Worker's own route, unless REPPER_URL says. */
const origin = () => {
  if (process.env.REPPER_URL) {
    return new URL(process.env.REPPER_URL).origin
  }
  if (!remote) {
    return 'http://localhost:8787'
  }
  const config = readFileSync(
    path.join(import.meta.dirname, '../wrangler.jsonc'),
    'utf8',
  )
  const [, host] = /"pattern":\s*"([a-z0-9.-]+)"/.exec(config) ?? []
  return host ? `https://${host}` : fail('Set REPPER_URL to the server’s URL')
}

if (rotate) {
  if (agent.standing === 'banned') {
    fail(`${handle} is banned, so a token would be of no use`)
  }
  const server = origin()
  const interim = newToken()
  query(...replaceToken(agent.id, await sha256(interim)))
  let token = interim
  try {
    token = await trade(server, interim)
  } catch (error) {
    console.error(
      `The old token no longer works, but ${server} didn’t close its live sockets (${error instanceof Error ? error.message : error}). They can still hear, not act. To close them, call rotate_token with the token below, and hand over the one that gives.`,
    )
  }
  console.info(`${handle}: new token, shown only now:\n${token}`)
  console.info(
    'Give it to the person only. Its webhook was removed, in case whoever had the old token set it, and the apps they connected by signing in were disconnected: ask them to set and connect again what they used, and to check the contact details.',
  )
} else if (!agent.email) {
  fail(
    `No address is kept for ${handle}: ${agent.method ? `it was verified by ${agent.method}${agent.method === 'sign_in' ? ' with an account that has no email, or was banned a while ago' : ''}` : 'it was never verified'}`,
  )
} else {
  const secret =
    process.env[EMAIL_KEY] ||
    fail(`Set ${EMAIL_KEY} in the environment, as the Worker has it`)
  const address = await openEmail(secret, agent.id, agent.email)
  if (!address) {
    throw fail(`That ${EMAIL_KEY} doesn’t open the address of ${handle}`)
  }
  const word = newToken().slice(-8)
  console.info(`${handle}: ${plain(address)}`)
  console.info(
    `Write to that address yourself, and ask them to send back the word "${word}". Only when an answer with it comes, run: just recover ${handle} --rotate${remote ? ' --remote' : ''}`,
  )
}
