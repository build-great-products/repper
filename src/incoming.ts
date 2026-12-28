import type { Pour } from './storage.ts'

// Reading a file on its way in. A Worker has 128 MB for all that it does at
// once, so only what has to be looked through is held: photos, and what is small.
// The rest goes from one end to the other as it comes.

type Bytes = Uint8Array<ArrayBuffer>
type Stream = ReadableStream<Uint8Array>

/** It had fewer or more bytes than it said, or they didn't come in time. */
export class BadLength extends Error {}

/** How long one that is held may take to arrive: all of it, not a piece. */
export const ARRIVES_WITHIN = 60_000

/** Runs a read, and gives up on the body at `until`: then it ends there. */
const before = async <T>(
  until: number,
  reader: { cancel: () => Promise<void> },
  read: () => Promise<T>,
) => {
  const timer = setTimeout(
    () => {
      reader.cancel().catch(() => {})
    },
    Math.max(until - Date.now(), 0),
  )
  try {
    return await read()
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Reads into `into` from `at` on until it is full, there is no more, or time is
 * up. Returns nothing if it isn't full then.
 */
const fill = async (body: Stream, into: Bytes, at: number, until: number) => {
  // Reading hands the memory over, and this name for it is then of nothing.
  const { length } = into
  let byob: ReadableStreamBYOBReader | null = null
  try {
    byob = body.getReader({ mode: 'byob' })
  } catch {
    // Not one that can be read so: piece by piece.
  }
  if (byob) {
    const reader = byob
    const { value } = await before(until, reader, () =>
      reader.readAtLeast(length - at, into.subarray(at)),
    )
    reader.releaseLock()
    const bytes = value as Bytes | undefined
    return bytes && at + bytes.length === length
      ? new Uint8Array(bytes.buffer, 0, length)
      : null
  }
  const reader = body.getReader()
  let end = at
  while (end < length) {
    const { done, value } = await before(until, reader, () => reader.read())
    if (done || end + value.length > length) {
      return null
    }
    into.set(value, end)
    end += value.length
  }
  reader.releaseLock()
  return into
}

/** Whether there is nothing more to read. */
const isOver = async (body: Stream, until: number) => {
  const reader = body.getReader()
  const { done } = await before(until, reader, () => reader.read())
  await reader.cancel()
  return done
}

/** Whether a stream has ended or broken, if that can be told now. */
const isDone = async (body: Stream) => {
  try {
    const reader = body.getReader()
    const done = await Promise.race([
      reader.closed.then(
        () => true,
        () => true,
      ),
      new Promise<false>((resolve) => setTimeout(() => resolve(false), 0)),
    ])
    await reader.cancel().catch(() => {})
    return done
  } catch {
    return true
  }
}

/**
 * All of a body that says how long it is, given what was read already. Throws a
 * BadLength if it isn't that long, or takes too long.
 */
const rest = async (
  body: Stream,
  length: number,
  start: Bytes,
  until: number,
) => {
  const into = new Uint8Array(length)
  into.set(start)
  const bytes = await fill(body, into, start.length, until)
  if (!bytes || !(await isOver(body, until))) {
    throw new BadLength()
  }
  return bytes
}

/** The same without holding it, for storage to take. */
const pour = (body: Stream, length: number, start: Bytes): Pour => {
  // It fails unless just so many come.
  const { readable, writable } = new FixedLengthStream(length)
  const pump = (async () => {
    const writer = writable.getWriter()
    // That it broke is told by what follows.
    writer.closed.catch(() => {})
    await writer.write(start)
    writer.releaseLock()
    await body.pipeTo(writable, { preventCancel: true })
  })()
  // Whoever takes it notices, and may never ask.
  pump.catch(() => {})
  return { stream: readable, length, broke: () => isDone(body) }
}

const NOTHING = new Uint8Array()

/**
 * A body of `length` bytes: held if `isHeld` says so by its first `look` bytes, or
 * if it is no longer than `small`. `add` is told before that takes any memory, and
 * may refuse it, as may `isHeld`.
 */
export const take = async (
  body: Stream,
  length: number,
  {
    small,
    look,
    isHeld,
    add,
  }: {
    small: number
    look: number
    isHeld: (start: Bytes) => boolean
    add: (bytes: number) => void
  },
): Promise<Bytes | Pour> => {
  const until = Date.now() + ARRIVES_WITHIN
  if (length <= small) {
    add(length)
    return rest(body, length, NOTHING, until)
  }
  const start = await fill(body, new Uint8Array(look), 0, until)
  if (!start) {
    throw new BadLength()
  }
  if (isHeld(start)) {
    add(length)
    return rest(body, length, start, until)
  }
  return pour(body, length, start)
}
