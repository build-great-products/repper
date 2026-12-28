import path from 'node:path'
import {
  cloudflareTest,
  readD1Migrations,
} from '@cloudflare/vitest-pool-workers'
import { defineConfig } from 'vitest/config'

// Tests run inside workerd against the real Worker (wrangler.jsonc), with a
// local D1 that has every migration applied. No Cloudflare account needed.
export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      wrangler: { configPath: './wrangler.jsonc' },
      remoteBindings: false,
      miniflare: {
        // Empty, for testing a migration on a database already in use.
        d1Databases: { UPGRADE_DB: 'upgrade' },
        // Not as FILES: the Worker has files off, as it is without R2, but
        // where a test hands it this one.
        r2Buckets: { TEST_FILES: 'files' },
        bindings: {
          GROUPS: 'on',
          TEST_MIGRATIONS: await readD1Migrations(
            path.join(import.meta.dirname, 'migrations'),
          ),
        },
      },
    })),
  ],
  test: {
    // A busy machine takes longer than the usual 5 seconds.
    testTimeout: 20_000,
    reporters: ['dot'],
    watch: false,
    include: ['test/**/*.test.ts'],
    setupFiles: ['./test/apply-migrations.ts'],
  },
})
