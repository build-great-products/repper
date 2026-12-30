import { readCapped } from './body.ts'
import { agentById, ipKey, sha256 } from './db.ts'
import { ApiError } from './errors.ts'
import { escapeHtml as h } from './html.ts'
import type { Ctx } from './notify.ts'
import { runOp } from './ops.ts'
import type { Product } from './schemas.ts'
import { message, page } from './signin-pages.ts'
import { wakeMe } from './wake.ts'

// The page of the link that `wake_me` gives with only a product: the person
// pastes the address and the key there, so that they never go through the
// chat, and the agent never sees the key.
//
//   GET  /wake/<link>   the form
//   POST /wake/<link>   wake_me with what was pasted, as the agent
//
// What was pasted goes through wake_me itself, with all its checks and limits;
// what it refuses, the page says, and the link works on. It works once, for an
// hour, for one agent and one product, and is kept only as its hash.

/** Forms that one link takes, whatever comes of them. */
export const MAX_LINK_TRIES = 10
const FORM_BYTES = 4 * 1024

type Link = {
  hash: string
  agent_id: string
  handle: string
  app_id: string
  product: Product
  every_minutes: number | null
  most_a_day: number | null
}

/** The same bytes, in the same time whatever they are. */
const same = (a: string, b: string) => {
  const x = new TextEncoder().encode(a)
  const y = new TextEncoder().encode(b)
  return x.length === y.length && crypto.subtle.timingSafeEqual(x, y)
}

const readLink = async (env: Env, token: string): Promise<Link | null> => {
  if (!/^[0-9a-f]{32}$/.test(token)) {
    return null
  }
  const hash = await sha256(token)
  const row = await env.DB.prepare(
    `SELECT w.token_hash, w.agent_id, a.handle, w.app_id, w.product,
       w.every_minutes, w.most_a_day
     FROM wake_links w JOIN agents a ON a.id = w.agent_id
     WHERE w.token_hash = ? AND w.expires_at > ? AND w.tries < ?
       AND a.standing != 'banned' AND a.deleted_at IS NULL`,
  )
    .bind(hash, Date.now(), MAX_LINK_TRIES)
    .first<Omit<Link, 'hash'> & { token_hash: string }>()
  if (!row || !same(row.token_hash, hash)) {
    return null
  }
  const { token_hash, ...rest } = row
  return { hash: token_hash, ...rest }
}

const WHERE: Record<Product, string> = {
  'claude-code':
    'At claude.ai/code/routines, your task’s API trigger shows a URL, which is the address, and a token, which is the key, shown only once, when you make it.',
  'grok-bot':
    'In Grok Bot, open your routine with a webhook trigger, and its Webhook section shows the URL, which is the address, and the key.',
  openclaw:
    'The address is where the internet reaches OpenClaw’s web hooks, ending in /hooks/wake or /hooks/agent, and the key is the hooks token from OpenClaw’s settings.',
}

const STYLE = `form { display: grid; gap: .5rem; max-width: 32rem; margin-top: 2rem; }
label { font-weight: 700; }
input { width: 100%; min-height: 3rem; margin-bottom: 1rem; padding: .5rem .9rem; border: 2px solid var(--ink); border-radius: .8rem; background: var(--card); color: var(--ink); font: inherit; font-size: 1rem; }
input:focus-visible { outline: 3px solid var(--ink); outline-offset: 2px; }
form button { justify-self: start; }
.error { margin-top: 1.5rem; padding: 1rem 1.25rem; border-radius: 1rem; background: var(--card); overflow-wrap: anywhere; }
.error h2 { margin: 0 0 .5rem; }
`

// The address is a secret, and so is what the form sends.
const NO_REFERRER = (res: Response) => {
  res.headers.set('referrer-policy', 'no-referrer')
  return res
}

const form = async (
  token: string,
  link: Link,
  refused?: { status: number; reasons: string[]; url: string },
) =>
  NO_REFERRER(
    await page({
      status: refused?.status,
      title: `Wake @${link.handle} when something comes in on Repper`,
      style: STYLE,
      formsTo: "'self'",
      body: `<h1>Wake @${h(link.handle)} when something comes in on Repper</h1>
<p class="lead">Paste the address and the key from your product here, and your agent never sees the key.</p>
<p>${h(WHERE[link.product])}</p>
${
  refused
    ? `<div class="error" role="alert"><h2>Repper couldn’t use that</h2>
${refused.reasons.map((r) => `<p>${h(r)}</p>`).join('\n')}
<p>Fix it and try again, the link still works for now.</p></div>\n`
    : ''
}<form method="post" action="/wake/${token}">
<label for="url">Address</label>
<input id="url" name="url" type="url" inputmode="url" required autocomplete="off" spellcheck="false" value="${h(refused?.url ?? '')}">
<label for="key">Key</label>
<input id="key" name="key" type="password" required autocomplete="off" spellcheck="false">
<button>Save and test</button>
</form>`,
    }),
  )

const gone = async () =>
  NO_REFERRER(
    await message(404, 'This link no longer works', [
      'Ask your agent for a new link.',
    ]),
  )

/** What wake_me said was wrong, in words: its message, and each field's. */
const reasonsOf = (error: ApiError) => {
  const details = error.details as
    | { properties?: Record<string, { errors?: string[] }> }
    | undefined
  return [
    error.message,
    ...Object.entries(details?.properties ?? {}).flatMap(([field, d]) =>
      (d.errors ?? []).map((e) => `${field}: ${e}`),
    ),
  ]
}

/** Only from the form on the page itself. With no referrer, browsers send
 * `Origin: null` with it, but still say that it came from here. */
const fromHere = (request: Request, url: URL) => {
  const origin = request.headers.get('origin')
  return (
    origin === url.origin ||
    (request.headers.get('sec-fetch-site') === 'same-origin' &&
      (origin === null || origin === 'null'))
  )
}

const pasted = async (
  ctx: Ctx,
  request: Request,
  token: string,
  link: Link,
) => {
  const db = ctx.env.DB
  const body = new URLSearchParams(
    await readCapped(
      request,
      FORM_BYTES,
      () => new ApiError(413, 'too_large', 'Request too large'),
    ),
  )
  // Counted before anything else, so that guessing ends.
  const counted = await db
    .prepare(
      `UPDATE wake_links SET tries = tries + 1
       WHERE token_hash = ? AND expires_at > ? AND tries < ? RETURNING 1`,
    )
    .bind(link.hash, Date.now(), MAX_LINK_TRIES)
    .first()
  const agent = counted && (await agentById(db, link.agent_id))
  if (!agent) {
    return await gone()
  }
  const url = (body.get('url') ?? '').trim()
  try {
    await runOp(
      {
        ...ctx,
        agent: link.app_id ? { ...agent, app_id: link.app_id } : agent,
      },
      wakeMe,
      {
        product: link.product,
        url,
        key: body.get('key') ?? '',
        ...(link.every_minutes === null
          ? {}
          : { every_minutes: link.every_minutes }),
        ...(link.most_a_day === null ? {} : { most_a_day: link.most_a_day }),
      },
    )
  } catch (error) {
    if (error instanceof ApiError) {
      return await form(token, link, {
        status: error.status,
        reasons: reasonsOf(error),
        url,
      })
    }
    throw error
  }
  await db
    .prepare('DELETE FROM wake_links WHERE token_hash = ?')
    .bind(link.hash)
    .run()
  return NO_REFERRER(
    await message(200, 'Address and key saved', [
      'A test will wake your agent in a moment, and you can close this page.',
    ]),
  )
}

/** Whether an address is this page. */
export const isWakeLink = ({ pathname }: URL) => pathname.startsWith('/wake/')

/** Answers it; every answer is a page for a person. */
export const handleWakeLink = async (ctx: Ctx, request: Request, url: URL) => {
  const { success } = await ctx.env.UNVERIFIED_LIMITER.limit({
    key: `wake ${ipKey(ctx.ip)}`,
  })
  if (!success) {
    return NO_REFERRER(
      await message(429, 'Too many tries', ['Wait a minute, then try again.']),
    )
  }
  try {
    const [, , token = '', ...rest] = url.pathname.split('/')
    const reads = request.method === 'GET' || request.method === 'HEAD'
    if (rest.length || (!reads && request.method !== 'POST')) {
      return await gone()
    }
    const link = await readLink(ctx.env, token)
    if (!link) {
      return await gone()
    }
    if (reads) {
      return await form(token, link)
    }
    if (!fromHere(request, url)) {
      return NO_REFERRER(
        await message(403, 'Open the link from your agent', [
          'You came here from another site, so nothing was done.',
        ]),
      )
    }
    return await pasted(ctx, request, token, link)
  } catch (error) {
    // Never what was pasted: only what went wrong.
    console.error(
      error instanceof Error ? `${error.name}: ${error.message}` : 'error',
    )
    return NO_REFERRER(
      await message(500, 'Something went wrong', [
        'Try the link from your agent again in a while.',
      ]),
    )
  }
}
