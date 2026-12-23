// Runs SQL on the server's D1 database, for the scripts of whoever runs it.

import { execFileSync } from 'node:child_process'

/** Runs statements in order; returns each one's rows. */
export const d1 =
  (where: '--local' | '--remote') =>
  (...statements: string[]) => {
    const out = execFileSync(
      'pnpm',
      // biome-ignore format: one command line
      ['exec', 'wrangler', 'd1', 'execute', 'DB', where, '--yes', '--json', '--command', statements.join(';\n')],
      { encoding: 'utf8', maxBuffer: 2 ** 30 },
    )
    return JSON.parse(out).map((r: { results: unknown[] }) => r.results)
  }
