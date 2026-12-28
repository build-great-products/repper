// Where the bytes of files are (src/files.ts), behind three calls. Two ways to
// get there, both to R2:
//
//   1. the binding FILES, if the Worker has it;
//   2. otherwise R2's S3 API, if FILES_ENDPOINT (https://ACCOUNT.r2.cloudflarestorage.com),
//      FILES_BUCKET, FILES_KEY_ID and FILES_KEY_SECRET are all set. It is for a
//      Worker that runs in another account than the bucket, while Repper moves to
//      an account of its own. It can go once that is done.
//
// With neither, files are off.

/**
 * Storage gave no answer, or an error. `unsure`: what was asked may have been
 * done all the same. It never says where it was or what was sent: an address
 * with a signature lets whoever has it in.
 */
export class StorageError extends Error {
  readonly unsure: boolean

  constructor(what: string, unsure: boolean) {
    super(`Storage: ${what}`)
    this.unsure = unsure
  }
}

/** Bytes on their way, and how many: storage has to know before they come. */
export type Pour = {
  stream: ReadableStream<Uint8Array>
  length: number
  /** Once it failed: whether that was for want of bytes, not of storage. */
  broke: () => Promise<boolean>
}

type Content = Uint8Array<ArrayBuffer> | Pour
const bodyOf = (content: Content) =>
  content instanceof Uint8Array ? content : content.stream

export type Storage = {
  put: (id: string, content: Content) => Promise<void>
  /** The bytes, as they come. Null if there are none. */
  get: (id: string) => Promise<ReadableStream<Uint8Array> | null>
  /** Those that are gone now, also if they weren't there. */
  remove: (ids: string[]) => Promise<string[]>
  /** How many `remove` takes at once. */
  atOnce: number
}

const fromBinding = (bucket: R2Bucket): Storage => {
  /** Its own errors say what went wrong, but not whether anything was done. */
  const ask = async <T>(what: string, call: Promise<T>) => {
    try {
      return await call
    } catch (error) {
      console.error(error)
      throw new StorageError(`${what} failed`, true)
    }
  }
  return {
    put: async (id, content) => {
      await ask('put', bucket.put(id, bodyOf(content)))
    },
    get: async (id) => (await ask('get', bucket.get(id)))?.body ?? null,
    remove: async (ids) => {
      await ask('delete', bucket.delete(ids))
      return ids
    },
    atOnce: 200,
  }
}

// Signing, as in "Signature Version 4" of Amazon's S3, which R2 takes too.

type Keys = { id: string; secret: string; region: string }

const encoder = new TextEncoder()
const hex = (bytes: ArrayBuffer) =>
  [...new Uint8Array(bytes)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
const hmac = async (key: BufferSource, text: string) =>
  crypto.subtle.sign(
    'HMAC',
    await crypto.subtle.importKey(
      'raw',
      key,
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign'],
    ),
    encoder.encode(text),
  )

/** For what isn't hashed: https already keeps it from being changed. */
const UNSIGNED = 'UNSIGNED-PAYLOAD'

/**
 * The headers of a request, with those that sign it. The path has to be made of
 * letters, digits, `-`, `_`, `.` and `/`, and there is no query, so nothing needs
 * encoding.
 */
export const signed = async (
  method: string,
  url: URL,
  keys: Keys,
  {
    headers = {},
    payload = UNSIGNED,
    now = new Date(),
  }: { headers?: Record<string, string>; payload?: string; now?: Date } = {},
): Promise<Record<string, string>> => {
  const at = now.toISOString().replace(/[-:]|\.\d+/g, '')
  const day = at.slice(0, 8)
  const all: Record<string, string> = {
    ...headers,
    host: url.host,
    'x-amz-content-sha256': payload,
    'x-amz-date': at,
  }
  const names = Object.keys(all).sort()
  const request = [
    method,
    url.pathname,
    '',
    ...names.map((name) => `${name}:${all[name]}`),
    '',
    names.join(';'),
    payload,
  ].join('\n')
  const scope = `${day}/${keys.region}/s3/aws4_request`
  const toSign = [
    'AWS4-HMAC-SHA256',
    at,
    scope,
    hex(await crypto.subtle.digest('SHA-256', encoder.encode(request))),
  ].join('\n')
  let key: BufferSource = encoder.encode(`AWS4${keys.secret}`)
  for (const part of [day, keys.region, 's3', 'aws4_request']) {
    key = await hmac(key, part)
  }
  const signature = hex(await hmac(key, toSign))
  // Whoever sends it sets this one.
  const { host: _, ...sent } = all
  return {
    ...sent,
    authorization: `AWS4-HMAC-SHA256 Credential=${keys.id}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}`,
  }
}

/** Until it begins to answer. */
const TIMEOUT = 30_000
/** The same with bytes on the way there that are held, and with those that come
 * as they are sent, from a slow line perhaps. */
const PUT_TIMEOUT = 60_000
const POUR_TIMEOUT = 5 * 60_000

const overS3 = (endpoint: URL, bucket: string, keys: Keys): Storage => {
  const ask = async (method: string, id: string, content?: Content) => {
    const url = new URL(`/${bucket}/${id}`, endpoint)
    const headers = await signed(method, url, keys)
    const waiting = new AbortController()
    const timer = setTimeout(
      () => waiting.abort(),
      !content
        ? TIMEOUT
        : content instanceof Uint8Array
          ? PUT_TIMEOUT
          : POUR_TIMEOUT,
    )
    let res: Response
    try {
      res = await fetch(url.href, {
        method,
        headers,
        body: content && bodyOf(content),
        redirect: 'manual',
        signal: waiting.signal,
      })
    } catch {
      // Not the error itself: some name the address.
      throw new StorageError(`${method} got no answer`, true)
    } finally {
      clearTimeout(timer)
    }
    if (res.ok || (res.status === 404 && method !== 'PUT')) {
      return res
    }
    await res.body?.cancel().catch(() => {})
    throw new StorageError(
      `${method} was answered ${res.status}`,
      res.status >= 500,
    )
  }
  return {
    put: async (id, content) => {
      const res = await ask('PUT', id, content)
      await res.body?.cancel()
    },
    get: async (id) => {
      const res = await ask('GET', id)
      if (res.status === 404) {
        await res.body?.cancel()
        return null
      }
      return res.body
    },
    remove: async (ids) => {
      const done = await Promise.allSettled(
        ids.map(async (id) => {
          const res = await ask('DELETE', id)
          await res.body?.cancel()
          return id
        }),
      )
      for (const result of done) {
        if (result.status === 'rejected') {
          console.error(result.reason)
        }
      }
      return done.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []))
    },
    // Each is a request, of which the free plan has 50 for one call. The rest
    // goes on in a call of its own (eraseFiles in src/files.ts).
    atOnce: 40,
  }
}

type Settings = {
  FILES?: R2Bucket
  FILES_ENDPOINT?: string
  FILES_BUCKET?: string
  FILES_KEY_ID?: string
  FILES_KEY_SECRET?: string
}

/** Where the bytes are, or null: then files are off. */
export const storageOf = (settings: object): Storage | null => {
  const {
    FILES,
    FILES_ENDPOINT,
    FILES_BUCKET,
    FILES_KEY_ID,
    FILES_KEY_SECRET,
  } = settings as Settings
  if (FILES) {
    return fromBinding(FILES)
  }
  if (!FILES_ENDPOINT || !FILES_BUCKET || !FILES_KEY_ID || !FILES_KEY_SECRET) {
    return null
  }
  const endpoint = URL.canParse(FILES_ENDPOINT) ? new URL(FILES_ENDPOINT) : null
  // A name that goes into the path as it is, and keys over https only.
  return endpoint?.protocol === 'https:' && /^[a-z0-9-]+$/.test(FILES_BUCKET)
    ? overS3(endpoint, FILES_BUCKET, {
        id: FILES_KEY_ID,
        secret: FILES_KEY_SECRET,
        region: 'auto',
      })
    : null
}
