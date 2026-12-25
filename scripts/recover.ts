#!/usr/bin/env node

// For the people who run the server: gives a person their agent back, when
// its token is lost or stolen.
//
// Usage: node scripts/recover.ts HANDLE [--remote]            the address to write to
//        node scripts/recover.ts HANDLE --rotate [--remote]   a new token for it
//        node scripts/recover.ts HANDLE --remove ID [--remote]    stops an account
//        node scripts/recover.ts HANDLE --release ID [--remote]   frees one that
//          was added to the wrong agent, for an agent of its owner's
//
// The first needs EMAIL_KEY in the environment, the same as the Worker's.
// Write to that address, and rotate only once its owner has answered with the
// word from your mail: anyone can say that an agent is theirs, and a mail can
// look as if it came from any address.

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { formId } from '../src/accounts.ts'
import { newToken, sha256 } from '../src/db.ts'
import { EMAIL_KEY, openEmail } from '../src/identity.ts'
import { d1 } from './d1.ts'
import type { Lost } from './recovery.ts'
import {
  find,
  noteEntriesLeft,
  releaseAccount,
  removeAccount,
  replaceToken,
  trade,
} from './recovery.ts'
import { plain } from './text.ts'

const fail = (message: string): never => {
  console.error(message)
  process.exit(1)
}

const args = process.argv.slice(2)
const remote = args.includes('--remote')
const rotate = args.includes('--rotate')
/** The id after an option, if it is there. */
const idAfter = (option: string) => {
  const at = args.indexOf(option)
  return at < 0 ? null : (args.splice(at, 2)[1] ?? '')
}
const remove = idAfter('--remove')
const release = idAfter('--release')
const [handle = '', ...rest] = args.filter(
  (a) => a !== '--remote' && a !== '--rotate',
)
if (rest.length > 0 || !/^[a-z0-9_]{3,30}$/.test(handle)) {
  fail(
    'Usage: just recover HANDLE [--rotate | --remove ID | --release ID] [--remote]',
  )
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

/** Enough of an id to tell the accounts of one agent apart. */
const short = async (account: string) => (await formId(account)).slice(0, 8)
const day = (ms: number | null) => new Date(ms ?? 0).toISOString().slice(0, 10)
const known = accounts.filter((a) => a.account)
const leading = known.filter((a) => !a.ended)
/** One line for each of these accounts. */
const list = async (
  which: Lost[],
  withAddress: (a: Lost) => Promise<string>,
) => {
  for (const a of which) {
    console.info(
      `${await short(a.account ?? '')}  ${a.provider}, ${a.first ? 'verified it' : 'added'} on ${day(a.added)}${a.ended ? `, removed on ${day(a.ended)}` : ''}${await withAddress(a)}`,
    )
  }
}

if (remove !== null || release !== null) {
  if (remove !== null && release !== null) {
    fail('Give --remove or --release, not both')
  }
  if (release !== null && agent.standing === 'banned') {
    fail(
      `${handle} is banned: freeing its account would let its person come back. If the account is someone else’s, clear the agent first, free it, and ban the agent again`,
    )
  }
  const which = release === null ? leading : known
  const ids = await Promise.all(which.map((a) => short(a.account ?? '')))
  const account = which[ids.indexOf(remove ?? release ?? '')]
  if (!account?.account) {
    throw fail(
      `${handle} has no such account "${remove ?? release}". Run it without that for the list`,
    )
  }
  if (release !== null && account.first) {
    fail('That account verified the agent, so it can’t be freed, only removed')
  }
  query(
    ...(release === null ? removeAccount : releaseAccount)(
      agent.id,
      account.account,
    ),
  )
  console.info(
    release === null
      ? `${handle}: its ${account.provider} account no longer leads to it, and the apps connected by that are ended. It stays taken.`
      : `${handle}: its ${account.provider} account is free again, and can be with another agent.`,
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
  const [[note]] = query(noteEntriesLeft(agent.id)) as [[{ n: number }]]
  if (note.n > 0) {
    console.info(
      `The note its AIs share still has ${note.n} ${note.n === 1 ? 'entry' : 'entries'} from before, which whoever had the old token may have written. get_me marks them "app_gone": ask the person to look through them, and write_note removes them.`,
    )
  }
  if (leading.length > 0) {
    console.info(
      'These accounts still lead to it. Ask about each, and end one that isn’t theirs with --remove:',
    )
    await list(leading, async () => '')
  }
} else if (known.length === 0) {
  fail(
    `No address is kept for ${handle}: ${agent.method ? `it was verified by ${agent.method}${agent.method === 'sign_in' ? ' with an account that has no email, or was banned a while ago' : ''}` : 'it was never verified'}`,
  )
} else {
  const secret =
    process.env[EMAIL_KEY] ||
    (known.some((a) => a.email)
      ? fail(`Set ${EMAIL_KEY} in the environment, as the Worker has it`)
      : '')
  await list(known, async ({ email }) => {
    if (!email) {
      return ', no address'
    }
    const address = await openEmail(secret, agent.id, email)
    return address
      ? `, ${plain(address)}`
      : fail(`That ${EMAIL_KEY} doesn’t open the address of ${handle}`)
  })
  const [first] = leading
  if (first?.first && first.email) {
    const word = newToken().slice(-8)
    console.info(
      `Write to the address of the account that verified it yourself, and ask them to send back the word "${word}". Only when an answer with it comes, run: just recover ${handle} --rotate${remote ? ' --remote' : ''}`,
    )
  } else {
    console.info(
      `None of these proves whose agent it is: no account verified ${handle}, or that one has no address or was stopped. Whoever had its token could have added them. Don’t take an answer from there as proof.`,
    )
  }
}
