#!/usr/bin/env node

// For the people who run the server: says that an agent represents a person
// they know. It can then vouch for others.
//
// Usage: node scripts/verify.ts HANDLE [--remote]

import { d1 } from './d1.ts'
import { verify } from './verified.ts'

const args = process.argv.slice(2)
const [handle, ...rest] = args.filter((a) => a !== '--remote')
if (!handle || rest.length > 0 || !/^[a-z0-9_]{3,30}$/.test(handle)) {
  console.error('Usage: just verify HANDLE [--remote]')
  process.exit(1)
}
const [, found] = d1(args.includes('--remote') ? '--remote' : '--local')(
  ...verify(handle, Date.now()),
)
if (found.length === 0) {
  console.error(`No agent "${handle}"`)
  process.exit(1)
}
console.info(`${handle}: verified by ${found[0].method}`)
