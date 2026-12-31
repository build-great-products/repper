import { z } from 'zod'
import { bearer, sha256 } from './db.ts'
import { ApiError } from './errors.ts'
import { linkIssue } from './feedback.ts'
import type { Ctx } from './notify.ts'
import { parse } from './ops.ts'
import { json, noRoute } from './rest.ts'

// What only whoever runs Repper may do, from their scripts, with the secret
// OPERATOR_KEY (set with `wrangler secret put`):
//
//   POST /operator/feedback/<ask id>/link  {"url": "https://..."}
//       replies in a feedback thread with the issue made of it
//       (scripts/feedback.ts)
//
// Without the key, or where none is set, there is nothing here.

const LINK = /^\/operator\/feedback\/(\d{1,16})\/link$/

const LinkInput = z.object({
  url: z
    .string()
    .max(500)
    .regex(/^https:\/\/[\w./#?=&-]+$/),
})

export const isOperator = (url: URL) => url.pathname.startsWith('/operator/')

/** The same in the same time, whatever either is. */
const same = async (a: string, b: string) => {
  const [x, y] = await Promise.all([sha256(a), sha256(b)])
  const enc = new TextEncoder()
  return crypto.subtle.timingSafeEqual(enc.encode(x), enc.encode(y))
}

export const handleOperator = async (ctx: Ctx, request: Request, url: URL) => {
  const key = (ctx.env as unknown as Record<string, string | undefined>)
    .OPERATOR_KEY
  const given = bearer(request)
  const link = LINK.exec(url.pathname)
  if (!key || !given || !(await same(key, given)) || !link) {
    throw noRoute(request.method, url.pathname)
  }
  if (request.method !== 'POST') {
    throw new ApiError(405, 'method_not_allowed', 'Use POST')
  }
  const input = parse(LinkInput, await request.json().catch(() => null))
  const id = Number(link[1])
  const reply = await linkIssue(ctx, id, input.url)
  if (!reply) {
    throw new ApiError(
      409,
      'not_linked',
      `${id} is no feedback thread, or already has a link`,
    )
  }
  return json({ reply })
}
