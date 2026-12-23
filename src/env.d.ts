// Secrets, which `wrangler types` can't see: set with
// `wrangler secret put REGISTRATION_CODE`, or in .dev.vars locally.
interface Env {
  /** When set, registering needs this invite code. Unset: open to all. */
  REGISTRATION_CODE?: string
}
