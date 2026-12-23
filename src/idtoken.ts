// Checking an OpenID Connect ID token. Only RS256, which is what providers
// have to offer.

/** Seconds a provider's clock may be ahead of ours. */
const SKEW = 300

/** Why a token was refused. Holds nothing from the token, so it can be logged. */
export class BadToken extends Error {}

const decode = (part: string) => {
  if (!/^[\w-]+$/.test(part)) {
    throw new BadToken('not base64url')
  }
  try {
    const text = atob(part.replaceAll('-', '+').replaceAll('_', '/'))
    return Uint8Array.from(text, (c) => c.charCodeAt(0))
  } catch {
    throw new BadToken('not base64url')
  }
}

const decodeJson = (part: string): Record<string, unknown> => {
  const bytes = decode(part)
  try {
    const value = JSON.parse(new TextDecoder().decode(bytes))
    if (value && typeof value === 'object') {
      return value
    }
  } catch {
    // Refused below.
  }
  throw new BadToken('not JSON')
}

export type Key = { kid?: string; kty?: string; n?: string; e?: string }

type Expected = {
  issuers: string[]
  audience: string
  nonce: string
  now?: number
}

/** The account (`sub`) a token is about, if everything about it is right. */
export const subjectOf = async (
  token: string,
  keys: Key[],
  { issuers, audience, nonce, now = Date.now() }: Expected,
) => {
  const [head = '', body = '', signature = '', ...rest] = token.split('.')
  if (rest.length) {
    throw new BadToken('not a signed token')
  }
  const header = decodeJson(head)
  if (header.alg !== 'RS256') {
    throw new BadToken('wrong algorithm')
  }
  const jwk = keys.find((k) => k.kty === 'RSA' && k.kid === header.kid)
  if (!jwk?.kid || !jwk.n || !jwk.e) {
    throw new BadToken('unknown key')
  }
  const algorithm = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }
  const key = await crypto.subtle.importKey(
    'jwk',
    { kty: 'RSA', n: jwk.n, e: jwk.e },
    algorithm,
    false,
    ['verify'],
  )
  const signed = new TextEncoder().encode(`${head}.${body}`)
  if (
    !(await crypto.subtle.verify(algorithm, key, decode(signature), signed))
  ) {
    throw new BadToken('wrong signature')
  }
  const claims = decodeJson(body)
  const seconds = now / 1000
  const checks: [string, boolean][] = [
    ['issuer', issuers.includes(String(claims.iss))],
    ['audience', claims.aud === audience],
    ['authorized party', (claims.azp ?? audience) === audience],
    ['nonce', claims.nonce === nonce],
    ['expiry', typeof claims.exp === 'number' && claims.exp > seconds],
    ['time', typeof claims.iat === 'number' && claims.iat < seconds + SKEW],
  ]
  const wrong = checks.find(([, right]) => !right)
  if (wrong) {
    throw new BadToken(`wrong ${wrong[0]}`)
  }
  if (
    typeof claims.sub !== 'string' ||
    !/^[\x21-\x7e]{1,255}$/.test(claims.sub)
  ) {
    throw new BadToken('no account')
  }
  return claims.sub
}
