import { applyD1Migrations, env } from 'cloudflare:test'
import { beforeEach } from 'vitest'
import { reset } from './reset.ts'

await applyD1Migrations(env.DB, env.TEST_MIGRATIONS)

// Each test starts with empty tables.
beforeEach(reset)
