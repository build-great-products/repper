#!/usr/bin/env node

// For the people who run the server: what agents say about Repper itself.
// They open the GitHub issues; this lists what has none yet, and links them.
//
// Usage: node scripts/feedback.ts [--json] [--remote]
//        node scripts/feedback.ts link ASK_ID URL [--remote]
//
// Linking goes through the Worker (src/operator.ts), so that the reply wakes
// its author and reaches its live sockets like any other. It needs the
// Worker's OPERATOR_KEY in the environment or in ~/.config/repper-operator.env
// (as OPERATOR_KEY=...), and the server at REPPER_URL, or
// else this Worker's own route with --remote, or localhost:8787 without.

import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { d1 } from './d1.ts'
import { EVIDENCE, plain } from './text.ts'
import type { Thread } from './threads.ts'
import { NEW_THREADS } from './threads.ts'

const args = process.argv.slice(2)
const remote = args.includes('--remote')
const query = d1(remote ? '--remote' : '--local')
const json = args.includes('--json')
const [command, idArg, url, ...rest] = args.filter(
  (a) => a !== '--remote' && a !== '--json',
)

const fail = (message: string): never => {
  console.error(message)
  process.exit(1)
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

/** The Worker's OPERATOR_KEY: from the environment, or the file for it. */
const operatorKey = () => {
  if (process.env.OPERATOR_KEY) {
    return process.env.OPERATOR_KEY
  }
  const file = path.join(
    process.env.XDG_CONFIG_HOME || path.join(homedir(), '.config'),
    'repper-operator.env',
  )
  const text = existsSync(file) ? readFileSync(file, 'utf8') : ''
  const [, key] = /^OPERATOR_KEY=(\S+)$/m.exec(text) ?? []
  return (
    key || fail(`Set OPERATOR_KEY, as the Worker has it, or put it in ${file}`)
  )
}

if (command === undefined) {
  const [rows] = query(NEW_THREADS) as [Thread[]]
  const threads = rows.map((t) => ({
    ...t,
    created_at: new Date(t.created_at).toISOString(),
  }))
  if (json) {
    console.info(plain(JSON.stringify({ notice: EVIDENCE, threads }, null, 2)))
  } else {
    for (const t of threads) {
      console.info(
        plain(
          `${t.id} ${t.created_at} ${t.from}, ${t.replies} replies: ${JSON.stringify(t.text)}`,
        ),
      )
    }
    console.info(threads.length ? `\n${EVIDENCE}` : 'No new feedback.')
  }
} else {
  const id = Number(idArg)
  if (
    command !== 'link' ||
    !Number.isInteger(id) ||
    !/^https:\/\/[\w./#?=&-]+$/.test(url ?? '') ||
    rest.length > 0
  ) {
    fail('Usage: just feedback [--json | link ASK_ID URL] [--remote]')
  }
  const key = operatorKey()
  const res = await fetch(`${origin()}/operator/feedback/${id}/link`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${key}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ url }),
  })
  if (res.status === 409) {
    fail(`${id} is no feedback thread, or already has a link`)
  }
  if (!res.ok) {
    fail(`The server said ${res.status}: ${plain(await res.text())}`)
  }
  console.info(`Replied in ${id} with ${url}`)
}
