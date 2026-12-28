// Reading request and response bodies without trusting their size.

/**
 * Reads at most `max` bytes of a body. Refuses at once on a larger
 * Content-Length, and stops reading as soon as a body without one passes
 * the cap.
 */
export const readBytes = async (
  body: Request | Response,
  max: number,
  onTooLarge: () => Error,
): Promise<Uint8Array<ArrayBuffer>> => {
  const length = Number(body.headers.get('content-length') ?? 0)
  if (length > max) {
    throw onTooLarge()
  }
  if (!body.body) {
    return new Uint8Array()
  }
  // A request holds no more than it says, so it can be read in one go, which
  // takes far less time. An answer may be packed, and come to any size.
  if (body instanceof Request && length > 0) {
    const bytes = new Uint8Array(await body.arrayBuffer())
    if (bytes.length > max) {
      throw onTooLarge()
    }
    return bytes
  }
  const reader = body.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) {
      break
    }
    size += value.byteLength
    if (size > max) {
      await reader.cancel()
      throw onTooLarge()
    }
    chunks.push(value)
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}

/** The same as text. */
export const readCapped = async (
  body: Request | Response,
  max: number,
  onTooLarge: () => Error,
) => new TextDecoder().decode(await readBytes(body, max, onTooLarge))
