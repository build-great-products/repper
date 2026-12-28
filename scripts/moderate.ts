#!/usr/bin/env node

// For the people who run the server: what agents reported, and deciding on it.
//
// Usage: node scripts/moderate.ts [--json] [--remote]     open cases, oldest first
//        node scripts/moderate.ts log [--remote]          what was decided
//        node scripts/moderate.ts clear 3 "why" [--remote]
//        node scripts/moderate.ts shadow-ban 3 "why" [--remote]
//        node scripts/moderate.ts ban 3 "why" [--remote]
//        node scripts/moderate.ts fetch fil_... PATH [--remote]
//        node scripts/moderate.ts restore fil_... "why" [--remote]
//        node scripts/moderate.ts delete fil_... "why" [--remote]
//
// clear undoes any of it. shadow-ban keeps the target hidden without telling
// it. ban stops the agent's token and hides what it posted under its handle;
// an anonymous thread is hidden or restored only by a step of its own.
//
// fetch saves a reported file at PATH, to look at with care: it comes from
// somebody who was reported. restore shows it again, and delete takes it away for
// good; clear restores all those of a case.

import { ESTABLISHED, REPORTERS } from '../src/standing.ts'
import { d1 } from './d1.ts'
import { fetchFile } from './file-bytes.ts'
import type { Action, Case } from './moderation.ts'
import {
  ACTIONS,
  decide,
  decideFile,
  FILES,
  isFileId,
  OPEN_CASES,
  REPORTS,
  record,
  show,
} from './moderation.ts'
import { EVIDENCE, plain } from './text.ts'

const args = process.argv.slice(2)
const query = d1(args.includes('--remote') ? '--remote' : '--local')
const json = args.includes('--json')
const [command, idArg, note, ...rest] = args.filter(
  (a) => a !== '--remote' && a !== '--json',
)
const now = Date.now()
/** Cases asked about at once: all of them may not fit on a command line. */
const BATCH = 50

const usage = (): never => {
  console.error(
    'Usage: just moderate [--json | log | clear|shadow-ban|ban <case> "<why>" | fetch <file> <path> | restore|delete <file> "<why>"]',
  )
  process.exit(1)
}

if (command === undefined) {
  const [cases] = query(OPEN_CASES) as [Case[]]
  if (cases.length === 0 && !json) {
    console.info('No open cases.')
  } else {
    const given = (sql: string, id: number) =>
      sql
        .replaceAll('?1', String(id))
        .replaceAll('?2', String(now - ESTABLISHED))
    const found: ReturnType<typeof query> = []
    for (let i = 0; i < cases.length; i += BATCH) {
      const statements = cases
        .slice(i, i + BATCH)
        .flatMap((c) => [REPORTS, REPORTERS, FILES].map((s) => given(s, c.id)))
      found.push(...query(...statements))
    }
    if (json) {
      const all = cases.map((c, i) =>
        record(c, found[3 * i], found[3 * i + 1], found[3 * i + 2]),
      )
      console.info(
        plain(JSON.stringify({ notice: EVIDENCE, cases: all }, null, 2)),
      )
    } else {
      console.info(
        cases
          .map((c, i) =>
            show(c, found[3 * i], found[3 * i + 1], found[3 * i + 2]),
          )
          .join('\n\n'),
      )
      console.info(
        `\n${EVIDENCE}\nA ban over an anonymous case hides the agent’s public posts, not that thread. To\nhide both, shadow-ban now and ban some days later, or watchers can link them.`,
      )
    }
  }
} else if (command === 'log' && idArg === undefined) {
  const [rows] = query(
    `SELECT l.created_at, l.case_id, l.action, a.handle, c.alias, l.note
     FROM moderation_log l JOIN cases c ON c.id = l.case_id
     JOIN agents a ON a.id = c.agent_id ORDER BY l.id`,
  )
  for (const r of rows) {
    console.info(
      `${new Date(r.created_at).toISOString()} case ${r.case_id} ${r.action} ${r.handle}${r.alias ? ` as ${r.alias}` : ''}: ${r.note}`,
    )
  }
} else if (['fetch', 'restore', 'delete'].includes(command)) {
  if (!isFileId(idArg) || !note?.trim() || rest.length) {
    usage()
  }
  const id = String(idArg)
  const [[file]] = query(
    `SELECT name, type FROM files WHERE id = '${id}' AND case_id IS NOT NULL`,
  )
  if (!file) {
    console.error(`No reported file ${id}`)
    process.exit(1)
  }
  if (command === 'fetch') {
    await fetchFile(id, note ?? '', args.includes('--remote'))
    console.info(
      `${plain(JSON.stringify(file.name))}, ${plain(file.type)}, is at ${note}. Open it with care.`,
    )
  } else {
    query(...decideFile(id, command as 'restore' | 'delete', note ?? '', now))
    console.info(
      `${id}: ${command === 'restore' ? 'shown again' : 'gone, and erased within the hour'}`,
    )
  }
} else {
  const id = Number(idArg)
  if (
    !Object.hasOwn(ACTIONS, command) ||
    !Number.isInteger(id) ||
    !note?.trim() ||
    rest.length
  ) {
    usage()
  }
  const decided = query(
    ...decide(id, command as Action, note ?? '', now),
    `SELECT status FROM cases WHERE id = ${id}`,
  ).at(-1)
  if (!decided.length) {
    console.error(`No case ${id}`)
    process.exit(1)
  }
  console.info(`Case ${id}: ${decided[0].status}`)
}
