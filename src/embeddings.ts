// Text embeddings for similarity matching. Production uses Workers AI; the
// "local" embedder hashes words and letter trigrams so the Worker runs
// offline in development. Each request stores the model it was embedded
// with, and only requests embedded by the same model are compared.

export type Embedder = {
  model: string
  /** Cosine similarity at or above which two requests are a match. */
  threshold: number
  embed: (text: string) => Promise<number[]>
}

const WORKERS_AI_MODEL = '@cf/baai/bge-small-en-v1.5'

const workersAi = (ai: Ai): Embedder => ({
  model: WORKERS_AI_MODEL,
  threshold: 0.72,
  embed: async (text) => {
    const out = (await ai.run(WORKERS_AI_MODEL, { text: [text] })) as {
      data?: number[][]
    }
    const vector = out.data?.[0]
    if (!vector) {
      throw new Error('Workers AI returned no embedding')
    }
    return normalise(vector)
  },
})

const DIMENSIONS = 256

// FNV-1a, enough to spread tokens over the buckets.
const bucket = (token: string) => {
  let h = 0x811c9dc5
  for (let i = 0; i < token.length; i++) {
    h ^= token.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0) % DIMENSIONS
}

export const localEmbedder: Embedder = {
  model: 'local-trigram-256',
  threshold: 0.35,
  embed: async (text) => {
    const vector = new Array<number>(DIMENSIONS).fill(0)
    const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
    for (const word of words) {
      vector[bucket(word)] = (vector[bucket(word)] ?? 0) + 1
      const padded = ` ${word} `
      for (let i = 0; i + 3 <= padded.length; i++) {
        const tri = bucket(padded.slice(i, i + 3))
        vector[tri] = (vector[tri] ?? 0) + 0.5
      }
    }
    return normalise(vector)
  },
}

export const embedderFor = (env: Env): Embedder =>
  env.EMBEDDER === 'local' ? localEmbedder : workersAi(env.AI)

const normalise = (v: number[]) => {
  const length = Math.hypot(...v) || 1
  return v.map((x) => Math.round((x / length) * 1e5) / 1e5)
}

/** Cosine similarity of two unit vectors. */
export const similarity = (a: ArrayLike<number>, b: ArrayLike<number>) => {
  let sum = 0
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    sum += (a[i] ?? 0) * (b[i] ?? 0)
  }
  return sum
}
