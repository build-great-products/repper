#!/usr/bin/env node

// For whoever runs the server; talks straight to its D1 database.
//
// Usage: node scripts/invites.ts [--remote]          who invited whom
//        node scripts/invites.ts create [--remote]   make an invite
//
// `create` makes an invite that verifies its agent, for a person you know:
// whoever runs the server answers for it. It records no inviter. Only the
// code goes to stdout.

import { INVITE_TTL, newId, newInviteCode, sha256 } from '../src/db.ts'
import { d1 } from './d1.ts'
import type { Lineage } from './invite-tree.ts'
import { LINEAGE, tree } from './invite-tree.ts'

const args = process.argv.slice(2)
const query = d1(args.includes('--remote') ? '--remote' : '--local')
const command = args.filter((a) => a !== '--remote').join(' ')

if (command === '') {
  const [rows] = query(LINEAGE) as [Lineage[]]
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
