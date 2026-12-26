// Accounts, email addresses and numbers that verified an agent are kept as an
// HMAC: enough to see the same one again. The address is also kept encrypted,
// only for giving a person their agent back (scripts/recover.ts), for emails
// they ask for (src/emails.ts), and for filling in their own contact details
// when they name an agent (src/oauth-pages.ts).

/** Shared by the methods that need one. Changing it lets them all in again. */
export const HASH_KEY = 'IDENTITY_HASH_KEY'

/** What stands for `account` in the database, such as 'google:3f9c...'. */
export const hashIdentity = async (
  hashKey: string,
  method: string,
  account: string,
) => (await hasher(hashKey))(method, account)

/** The same for many: it reads the key once. */
export const hasher = async (hashKey: string) => {
  const bytes = new TextEncoder()
  const key = await crypto.subtle.importKey(
    'raw',
    bytes.encode(hashKey),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  return async (method: string, account: string) => {
    const text = bytes.encode(`${method}:${account}`)
    const hash = await crypto.subtle.sign('HMAC', key, text)
    return `${method}:${toHex(new Uint8Array(hash))}`
  }
}

/**
 * One spelling for an address, however its owner writes it: a tag after a +
 * leads to the same inbox, and at Gmail so do dots. Null if it is no address.
 */
export const normaliseEmail = (address: string) => {
  const [, name, host] =
    /^([^\s@]+)@([^\s@]+)$/.exec(address.trim().toLowerCase()) ?? []
  if (!name || !host) {
    return null
  }
  const gmail = host === 'gmail.com' || host === 'googlemail.com'
  const untagged = name.replace(/(?<=.)\+.*$/, '')
  return gmail
    ? `${untagged.replaceAll('.', '')}@gmail.com`
    : `${untagged}@${host}`
}

/** The Worker's secret that addresses are encrypted with. */
export const EMAIL_KEY = 'EMAIL_KEY'

const HEX = /^(?:[0-9a-f]{2})+$/

const toHex = (bytes: Uint8Array) =>
  [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')

const fromHex = (hex: string) =>
  Uint8Array.from(hex.match(/../g) ?? [], (b) => Number.parseInt(b, 16))

const cipher = async (secret: string, boundTo: string, iv: Uint8Array) => {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(secret),
  )
  const key = await crypto.subtle.importKey('raw', digest, 'AES-GCM', false, [
    'encrypt',
    'decrypt',
  ])
  // Tied to the agent (and a wake's key to its address too), so that it can't
  // be passed off as another's.
  const additionalData = new TextEncoder().encode(boundTo)
  return { key, algorithm: { name: 'AES-GCM', iv, additionalData } }
}

/** An address as the database keeps it: AES-GCM, 'iv.ciphertext' in hex. */
export const sealEmail = async (
  secret: string,
  agentId: string,
  address: string,
) => {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const { key, algorithm } = await cipher(secret, agentId, iv)
  const text = new TextEncoder().encode(address)
  const sealed = await crypto.subtle.encrypt(algorithm, key, text)
  return `${toHex(iv)}.${toHex(new Uint8Array(sealed))}`
}

/** The address back, or null if the key is wrong or it was tampered with. */
export const openEmail = async (
  secret: string,
  agentId: string,
  sealed: string,
) => {
  const [iv = '', text = ''] = sealed.split('.')
  if (!HEX.test(iv) || !HEX.test(text)) {
    return null
  }
  const { key, algorithm } = await cipher(secret, agentId, fromHex(iv))
  try {
    const opened = await crypto.subtle.decrypt(algorithm, key, fromHex(text))
    return new TextDecoder().decode(opened)
  } catch {
    return null
  }
}
