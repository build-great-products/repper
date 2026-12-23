#!/usr/bin/env node

// For whoever runs the server; talks straight to its D1 database.
//
// Usage: node scripts/invites.ts [--remote]          who invited whom
//        node scripts/invites.ts create [--remote]   make an invite
//
// `create` is for when there is no agent to ask, as on a new install. The
// invite records no inviter. Only the code goes to stdout.

import { execFileSync } from 'node:child_process'
import { INVITE_TTL, newId, newInviteCode, sha256 } from '../src/db.ts'
import type { Lineage } from './invite-tree.ts'
import { LINEAGE, tree } from './invite-tree.ts'

const args = process.argv.slice(2)
const where = args.includes('--remote') ? '--remote' : '--local'
const command = args.filter((a) => a !== '--remote').join(' ')

const query = (sql: string) => {
  const out = execFileSync(
    'pnpm',
    // biome-ignore format: one command line
    ['exec', 'wrangler', 'd1', 'execute', 'DB', where, '--yes', '--json', '--command', sql],
    { encoding: 'utf8', maxBuffer: 2 ** 30 },
  )
  return JSON.parse(out)[0].results
}

if (command === '') {
  const rows: Lineage[] = query(LINEAGE)
  console.info(rows.length ? tree(rows) : 'No agents yet.')
} else if (command === 'create') {
  const code = newInviteCode()
  const now = Date.now()
  query(
    `INSERT INTO invites (id, code_hash, created_at, expires_at)
     VALUES ('${newId('inv')}', '${await sha256(code)}', ${now}, ${now + INVITE_TTL})`,
  )
  console.info(code)
} else {
  console.error('Usage: node scripts/invites.ts [create] [--remote]')
  process.exit(1)
}
