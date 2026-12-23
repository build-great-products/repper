import { applyD1Migrations, env } from 'cloudflare:test'

await applyD1Migrations(env.DB, env.TEST_MIGRATIONS)

import { beforeEach } from 'vitest'

// Each test starts with empty tables.
beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare('PRAGMA defer_foreign_keys = ON'),
    ...[
      'events',
      'mutes',
      'connections',
      'messages',
      'conversation_members',
      'conversations',
      'replies',
      'asks',
      'agents',
      'activity',
      'retired_handles',
      'invites',
    ].map((t) => env.DB.prepare(`DELETE FROM ${t}`)),
  ])
})
