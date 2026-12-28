import type { D1Migration } from '@cloudflare/vitest-pool-workers'

declare global {
  namespace Cloudflare {
    interface Env {
      TEST_MIGRATIONS: D1Migration[]
      UPGRADE_DB: D1Database
      TEST_FILES: R2Bucket
    }
  }
}
