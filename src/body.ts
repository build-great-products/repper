// Reading request and response bodies without trusting their size.

/**
 * Reads at most `max` bytes of a body as text. Refuses at once on a larger
 * Content-Length, and stops reading as soon as a body without one passes
 * the cap.
 */
export const readCapped = async (
  body: { headers: Headers; body: ReadableStream<Uint8Array> | null },
  max: number,
  onTooLarge: () => Error,
) => {
  if (Number(body.headers.get('content-length') ?? 0) > max) {
    throw onTooLarge()
  }
  if (!body.body) {
    return ''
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
  return new TextDecoder().decode(bytes)
}
