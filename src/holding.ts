import { ApiError } from './errors.ts'
import { SAY } from './say.ts'

// How many bytes of files this isolate has in memory. It serves many calls at
// once, in 128 MB, and what goes past that is ended with all of them. So a call
// says what it is about to hold before it does, and is refused if that is too much.

/** What all calls here may hold together: on its way to storage it is there twice. */
export const MAX_HOLDING = 50_000_000
/** A call that was cut off may never let go, so after this it counts no more. No
 * call holds anything for longer. */
export const HOLDING_ENDS = 3 * 60_000

const held = new Map<symbol, { bytes: number; until: number }>()

export type Holding = {
  /** Counts so many more bytes, or refuses them. Before they are there. */
  add: (bytes: number) => void
  /** Lets go of all of them. */
  end: () => void
}

export const newHolding = (): Holding => {
  const mine: symbol[] = []
  return {
    add: (bytes) => {
      const now = Date.now()
      let all = bytes
      for (const [key, one] of held) {
        if (one.until <= now) {
          held.delete(key)
        } else {
          all += one.bytes
        }
      }
      if (all > MAX_HOLDING) {
        throw new ApiError(503, 'busy', SAY.busy)
      }
      const key = Symbol()
      mine.push(key)
      held.set(key, { bytes, until: now + HOLDING_ENDS })
    },
    end: () => {
      for (const key of mine) {
        held.delete(key)
      }
    },
  }
}
