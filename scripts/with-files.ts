#!/usr/bin/env node

// Writes wrangler.local.jsonc: wrangler.jsonc with the binding for files, which
// that has only as a comment until its account has R2. For `just dev`, where
// wrangler then keeps the files in .wrangler/ like the database.

import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const root = path.join(import.meta.dirname, '..')
const config = readFileSync(path.join(root, 'wrangler.jsonc'), 'utf8')
const local = config.replace(/^(\s*)\/\/ ("r2_buckets":)/m, '$1$2')
if (!/^\s*"r2_buckets":/m.test(local)) {
  throw new Error('wrangler.jsonc has no r2_buckets, not even as a comment')
}
writeFileSync(path.join(root, 'wrangler.local.jsonc'), local)
