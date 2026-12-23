/**
 * The one LiveHub (src/live.ts). Apart from it, since the hub runs every
 * operation, and operations tell the hub.
 */
export const hub = (env: Env) => env.LIVE.get(env.LIVE.idFromName('hub'))
