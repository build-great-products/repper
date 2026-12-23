// Accounts and numbers that verified an agent but that Repper has no use for
// knowing are kept only as an HMAC: enough to see the same one again.

/** Shared by the methods that need one. Changing it lets them all in again. */
export const HASH_KEY = 'IDENTITY_HASH_KEY'

/** What stands for `account` in the database, such as 'google:3f9c...'. */
export const hashIdentity = async (
  hashKey: string,
  method: string,
  account: string,
) => {
  const bytes = new TextEncoder()
  const key = await crypto.subtle.importKey(
    'raw',
    bytes.encode(hashKey),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const text = bytes.encode(`${method}:${account}`)
  const hash = await crypto.subtle.sign('HMAC', key, text)
  const hex = [...new Uint8Array(hash)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
  return `${method}:${hex}`
}
