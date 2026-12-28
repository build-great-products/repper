import { afterEach, describe, expect, it, vi } from 'vitest'
import { StorageError, signed, storageOf } from '../src/storage.ts'

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

// From "Signature Calculations for the Authorization Header", with the example
// keys that Amazon publishes there.
const KEYS = {
  id: 'AKIAIOSFODNN7EXAMPLE',
  secret: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
  region: 'us-east-1',
}
const now = new Date('2013-05-24T00:00:00Z')

describe('signing', () => {
  it('gives what Amazon says for getting an object', async () => {
    const headers = await signed(
      'GET',
      new URL('https://examplebucket.s3.amazonaws.com/test.txt'),
      KEYS,
      {
        headers: { range: 'bytes=0-9' },
        payload:
          'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
        now,
      },
    )
    expect(headers.authorization).toBe(
      'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41',
    )
    expect(headers['x-amz-date']).toBe('20130524T000000Z')
  })
})

const SETTINGS = {
  FILES_ENDPOINT: 'https://account.r2.example',
  FILES_BUCKET: 'some-files',
  FILES_KEY_ID: 'key-id',
  FILES_KEY_SECRET: 'hush-hush',
}

describe('storage over S3', () => {
  const answering = (answer: (request: Request) => Response) => {
    const asked: Request[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const request = new Request(input as Request, init as RequestInit)
      asked.push(request.clone() as Request)
      return answer(request)
    })
    const storage = storageOf(SETTINGS)
    if (!storage) {
      throw new Error('off')
    }
    return { asked, storage }
  }

  it('stores, gets and deletes, each signed', async () => {
    const kept = new Map<string, ArrayBuffer>()
    const { asked, storage } = answering(() => new Response())
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const request = new Request(input as Request, init as RequestInit)
      asked.push(request)
      if (request.method === 'PUT') {
        kept.set(request.url, await request.arrayBuffer())
        return new Response()
      }
      if (request.method === 'DELETE') {
        kept.delete(request.url)
        return new Response(null, { status: 204 })
      }
      const found = kept.get(request.url)
      return new Response(found ?? '<Error/>', { status: found ? 200 : 404 })
    })
    await storage.put('fil_1', Uint8Array.from([1, 2, 3]))
    const bytes = await new Response(await storage.get('fil_1')).arrayBuffer()
    expect([...new Uint8Array(bytes)]).toEqual([1, 2, 3])
    expect(await storage.get('fil_2')).toBeNull()
    expect(await storage.remove(['fil_1', 'fil_2'])).toEqual(['fil_1', 'fil_2'])
    expect(kept.size).toBe(0)
    expect(asked[0]?.url).toBe('https://account.r2.example/some-files/fil_1')
    for (const request of asked) {
      expect(request.headers.get('authorization')).toMatch(
        /^AWS4-HMAC-SHA256 Credential=key-id\/\d{8}\/auto\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/,
      )
      expect(request.headers.get('x-amz-content-sha256')).toBe(
        'UNSIGNED-PAYLOAD',
      )
      expect(JSON.stringify([...request.headers])).not.toContain('hush-hush')
    }
  })

  it('says when it failed, and nothing of the keys or the address', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    let status = 403
    const { storage } = answering(() => new Response('why', { status }))
    const errors: unknown[] = []
    const note = (error: unknown) => {
      errors.push(error)
    }
    await storage.put('fil_1', new Uint8Array(1)).catch(note)
    await storage.get('fil_1').catch(note)
    expect(await storage.remove(['fil_1'])).toEqual([])
    status = 503
    await storage.put('fil_1', new Uint8Array(1)).catch(note)
    vi.mocked(fetch).mockRejectedValue(
      new Error('https://account.r2.example/some-files/fil_1 is away'),
    )
    await storage.put('fil_1', new Uint8Array(1)).catch(note)
    expect(errors.every((e) => e instanceof StorageError)).toBe(true)
    // Refused outright, or perhaps done all the same.
    expect(errors.map((e) => (e as StorageError).unsure)).toEqual([
      false,
      false,
      true,
      true,
    ])
    const said = [...errors, ...logged.mock.calls.flat()].map(
      (e) => `${(e as Error).stack}`,
    )
    expect(said.join()).not.toMatch(/r2\.example|hush|key-id|Signature/)
  })

  it('waits for an answer only so long', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      (_, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('x')))
        }),
    )
    const storage = storageOf(SETTINGS)
    const givesUp = async (ms: number, call?: Promise<unknown>) => {
      const failed = call?.catch((error: unknown) => error)
      // It is signed first.
      await vi.waitFor(() => expect(fetch).toHaveBeenCalled())
      await vi.advanceTimersByTimeAsync(ms)
      expect(await failed).toMatchObject({ unsure: true })
      vi.mocked(fetch).mockClear()
    }
    await givesUp(31_000, storage?.get('fil_1'))
    await givesUp(61_000, storage?.put('fil_1', new Uint8Array(1)))
    // Longer with a large file on a slow line.
    const slow = {
      stream: new ReadableStream<Uint8Array>(),
      length: 1,
      broke: async () => false,
    }
    await givesUp(301_000, storage?.put('fil_1', slow))
  })
})

describe('storage', () => {
  it('is off unless all of it is set, and only over https', () => {
    expect(storageOf({})).toBeNull()
    for (const name of Object.keys(SETTINGS)) {
      expect(storageOf({ ...SETTINGS, [name]: undefined }), name).toBeNull()
    }
    for (const bad of [
      { FILES_ENDPOINT: 'http://account.r2.example' },
      { FILES_ENDPOINT: 'account' },
      { FILES_BUCKET: '../other' },
    ]) {
      expect(storageOf({ ...SETTINGS, ...bad })).toBeNull()
    }
    expect(storageOf(SETTINGS)).not.toBeNull()
  })

  it('goes by the binding if there is one', async () => {
    const fetched = vi.spyOn(globalThis, 'fetch')
    const get = vi.fn(async () => null)
    const storage = storageOf({ ...SETTINGS, FILES: { get } })
    expect(await storage?.get('fil_1')).toBeNull()
    expect(get).toHaveBeenCalledWith('fil_1')
    expect(fetched).not.toHaveBeenCalled()
  })
})
