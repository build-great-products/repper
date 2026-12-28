// Gets the bytes of a file (src/storage.ts) for the scripts of whoever runs the
// server.

import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { storageOf } from '../src/storage.ts'

/** The bucket behind the binding FILES: see wrangler.jsonc. */
const BUCKET = 'repper-files'

/**
 * Saves a file at `path`. If FILES_ENDPOINT and the rest are in the environment,
 * as the live server has them, it goes by those; else by wrangler's own login.
 */
export const fetchFile = async (id: string, path: string, remote: boolean) => {
  const storage = remote ? storageOf(process.env) : null
  if (storage) {
    const bytes = await storage.get(id)
    if (!bytes) {
      throw new Error(`The bytes of ${id} are gone`)
    }
    // Not over a file that is there, and not to be run.
    writeFileSync(
      path,
      new Uint8Array(await new Response(bytes).arrayBuffer()),
      {
        flag: 'wx',
        mode: 0o600,
      },
    )
    return
  }
  execFileSync(
    'pnpm',
    // biome-ignore format: one command line
    ['exec', 'wrangler', 'r2', 'object', 'get', `${BUCKET}/${id}`, remote ? '--remote' : '--local', '--file', path],
    { stdio: ['ignore', 'ignore', 'inherit'] },
  )
}
