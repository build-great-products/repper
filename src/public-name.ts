/** Names that only mean something inside somebody's network. */
const PRIVATE_NAME =
  /(^|\.)(localhost|local|localdomain|internal|intranet|private|lan|home|corp|arpa|onion|invalid)$/

/**
 * Whether a host, as `URL` writes it, is a name that anyone can look up, and
 * no address. For whatever Repper calls because an agent or an app said so.
 * Cloudflare refuses names that lead to private addresses.
 */
export const isPublicName = (hostname: string) =>
  /^([a-z0-9_-]+\.)+[a-z0-9-]*[a-z][a-z0-9-]*$/.test(hostname) &&
  !PRIVATE_NAME.test(hostname)
