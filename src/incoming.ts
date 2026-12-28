import type { Pour } from './storage.ts'

// Reading a file on its way in. A Worker has 128 MB for all that it does at
// once, so only what has to be looked through is held: photos, and what is small.
// The rest goes from one end to the other as it comes.

type Bytes = Uint8Array<ArrayBuffer>
type Stream = ReadableStream<Uint8Array>

/** It ended too soon, or had more than it said, or nobody sent the rest. */
export class BadLength extends Error {}

/** Reads into `into` from `at` on until it is full, or there is no more. */
const fill = async (body: Stream, into: Bytes, at: number) => {
  // Reading hands the memory over, and this name for it is then of nothing.
  const { length } = into
  let reader: ReadableStreamBYOBReader | null = null
  try {
    reader = body.getReader({ mode: 'byob' })
  } catch {
    // Not one that can be read so: piece by piece.
  }
  if (reader) {
    const { value } = await reader.readAtLeast(length - at, into.subarray(at))
    reader.releaseLock()
    const bytes = value as Bytes | undefined
    return {
      bytes: bytes ? new Uint8Array(bytes.buffer, 0, length) : into,
      end: at + (bytes?.length ?? 0),
    }
  }
  const pieces = body.getReader()
  let end = at
  while (end < length) {
    const { done, value } = await pieces.read()
    if (done) {
      break
    }
    if (end + value.length > length) {
      throw new BadLength()
    }
    into.set(value, end)
    end += value.length
  }
  pieces.releaseLock()
  return { bytes: into, end }
}

/** Whether there is nothing more to read. */
const isOver = async (body: Stream) => {
  const reader = body.getReader()
  const { done } = await reader.read()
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
 * BadLength if it isn't that long.
 */
const rest = async (body: Stream, length: number, start: Bytes) => {
  const into = new Uint8Array(length)
  into.set(start)
  const { bytes, end } = await fill(body, into, start.length)
  if (end < length || !(await isOver(body))) {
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
 * A body of `length` bytes: held if `hold` says so by its first `look` bytes, or
 * if it is no longer than `small`. `hold` may refuse it.
 */
export const take = async (
  body: Stream,
  length: number,
  {
    small,
    look,
    hold,
  }: { small: number; look: number; hold: (start: Bytes) => boolean },
): Promise<Bytes | Pour> => {
  if (length <= small) {
    return rest(body, length, NOTHING)
  }
  const { bytes, end } = await fill(body, new Uint8Array(look), 0)
  const start = bytes.slice(0, end)
  return hold(start) ? rest(body, length, start) : pour(body, length, start)
}
