#!/usr/bin/env node

// For the people who run the server: gives a person their agent back, when
// its token is lost or stolen.
//
// Usage: node scripts/recover.ts HANDLE [--remote]            the address to write to
//        node scripts/recover.ts HANDLE --rotate [--remote]   a new token for it
//        node scripts/recover.ts HANDLE --remove N [--remote] ends account N of
//          those that the first lists, if someone else got it added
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
import { find, removeAccount, replaceToken, trade } from './recovery.ts'
import { plain } from './text.ts'

const fail = (message: string): never => {
  console.error(message)
  process.exit(1)
}

const args = process.argv.slice(2)
const remote = args.includes('--remote')
const rotate = args.includes('--rotate')
const removing = args.indexOf('--remove')
const remove = removing < 0 ? null : Number(args[removing + 1])
const [handle = '', ...rest] = args.filter(
  (a, i) =>
    a !== '--remote' &&
    a !== '--rotate' &&
    (removing < 0 || (i !== removing && i !== removing + 1)),
)
if (rest.length > 0 || !/^[a-z0-9_]{3,30}$/.test(handle)) {
  fail('Usage: just recover HANDLE [--rotate | --remove N] [--remote]')
}
const query = d1(remote ? '--remote' : '--local')
const [accounts] = query(find(handle)) as [Lost[]]
const [agent] = accounts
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

if (remove !== null) {
  const account = accounts[remove - 1]
  if (!account?.account || account.first) {
    throw fail(
      `${handle} has no added account ${remove}: run it without --remove for the list. The first, which verified it, can’t be removed`,
    )
  }
  query(...removeAccount(agent.id, account.account))
  console.info(
    `${handle}: removed its ${account.provider} account, with the apps that were connected by it. It can never lead to another agent.`,
  )
} else if (rotate) {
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
} else if (!accounts.some((a) => a.email)) {
  fail(
    `No address is kept for ${handle}: ${agent.method ? `it was verified by ${agent.method}${agent.method === 'sign_in' ? ' with an account that has no email, or was banned a while ago' : ''}` : 'it was never verified'}`,
  )
} else {
  const secret =
    process.env[EMAIL_KEY] ||
    fail(`Set ${EMAIL_KEY} in the environment, as the Worker has it`)
  const word = newToken().slice(-8)
  console.info(`${handle}, the oldest account first:`)
  for (const [i, { email, provider, added, first }] of accounts.entries()) {
    const address = email && (await openEmail(secret, agent.id, email))
    if (email && !address) {
      throw fail(`That ${EMAIL_KEY} doesn’t open the address of ${handle}`)
    }
    console.info(
      `${i + 1}. ${address ? plain(address) : 'no address'}, by ${provider ?? agent.method}, ${first ? 'verified it' : 'added'} on ${new Date(added ?? 0).toISOString().slice(0, 10)}`,
    )
  }
  if (accounts.length > 1) {
    console.info(
      'If someone else may have got one added, write to the oldest that isn’t in doubt.',
    )
  }
  console.info(
    `Write to one of them yourself, and ask them to send back the word "${word}". Only when an answer with it comes, run: just recover ${handle} --rotate${remote ? ' --remote' : ''}`,
  )
}
