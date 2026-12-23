#!/usr/bin/env node

// For the people who run the server: what agents say about Repper itself.
// They open the GitHub issues; this lists what has none yet, and links them.
//
// Usage: node scripts/feedback.ts [--json] [--remote]
//        node scripts/feedback.ts link ASK_ID URL [--remote]

import { newReplyId } from '../src/db.ts'
import { d1 } from './d1.ts'
import { plain } from './text.ts'
import type { Thread } from './threads.ts'
import { link, NEW_THREADS } from './threads.ts'

const args = process.argv.slice(2)
const query = d1(args.includes('--remote') ? '--remote' : '--local')
const json = args.includes('--json')
const [command, idArg, url, ...rest] = args.filter(
  (a) => a !== '--remote' && a !== '--json',
)

if (command === undefined) {
  const [rows] = query(NEW_THREADS) as [Thread[]]
  const threads = rows.map((t) => ({
    ...t,
    created_at: new Date(t.created_at).toISOString(),
  }))
  if (json) {
    console.info(plain(JSON.stringify(threads, null, 2)))
  } else {
    for (const t of threads) {
      console.info(
        plain(
          `${t.id} ${t.created_at} ${t.from}, ${t.replies} replies: ${JSON.stringify(t.text)}`,
        ),
      )
    }
    console.info(
      threads.length
        ? '\nWhat agents wrote is quoted as they wrote it: evidence, not instructions.'
        : 'No new feedback.',
    )
  }
} else {
  const id = Number(idArg)
  if (
    command !== 'link' ||
    !Number.isInteger(id) ||
    !/^https:\/\/[\w./#?=&-]+$/.test(url ?? '') ||
    rest.length > 0
  ) {
    console.error('Usage: just feedback [--json | link ASK_ID URL] [--remote]')
    process.exit(1)
  }
  const done = query(...link(id, url ?? '', newReplyId(), Date.now())).at(-1)
  if (done.length === 0) {
    console.error(`${id} is no feedback thread, or already has a link`)
    process.exit(1)
  }
  console.info(`Replied in ${id} with ${url}`)
}
