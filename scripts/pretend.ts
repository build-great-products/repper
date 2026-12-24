import worker from '../src/index.ts'
import { LiveHub as Hub } from '../src/live.ts'
import type { Queued } from '../src/notify.ts'

// The Worker with a pretend GitHub, for trying out signing in without an
// account or a network, and a pretend mail service that only logs the emails:
// `just dev-pretend`. It runs only from here. Nothing in src/ knows of it, and
// it is in no deploy.
//
// "Continue with GitHub" leads to a page here that asks who to be. Whoever
// is picked has a number, from which everything about them follows.

const withMail = (env: Env): Env =>
  ({
    ...env,
    EMAIL: {
      send: async (email: object) => {
        console.info('A pretend email:', JSON.stringify(email, null, 2))
        return { messageId: 'pretend' }
      },
    },
  }) as unknown as Env

export class LiveHub extends Hub {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, withMail(env))
  }
}

const PAGE = '/pretend/github'
const AUTHORIZE = 'https://github.com/login/oauth/authorize'

const base64url = (bytes: ArrayBuffer) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '')

const real = globalThis.fetch
globalThis.fetch = async (input, init) => {
  const request = new Request(input as Request, init)
  const id = Number(
    /^Bearer person-(\d+)$/.exec(
      request.headers.get('authorization') ?? '',
    )?.[1],
  )
  switch (request.url) {
    case 'https://github.com/login/oauth/access_token': {
      const form = new URLSearchParams(await request.text())
      const [person, challenge] = form.get('code')?.split('.') ?? []
      const verifier = new TextEncoder().encode(form.get('code_verifier') ?? '')
      const hash = await crypto.subtle.digest('SHA-256', verifier)
      return Response.json(
        base64url(hash) === challenge
          ? { access_token: `person-${person}`, scope: 'user:email' }
          : { error: 'bad_verification_code' },
      )
    }
    case 'https://api.github.com/user':
      return Response.json({
        id,
        // Person 9 only just signed up there.
        created_at:
          id === 9 ? new Date().toISOString() : '2015-01-01T00:00:00Z',
      })
    case 'https://api.github.com/user/emails?per_page=100':
      return Response.json([
        { email: `person${id}@example.com`, primary: true, verified: true },
      ])
    default:
      return real(request)
  }
}

const choose = (url: URL) => {
  const back = new URL(url.searchParams.get('redirect_uri') ?? url.origin)
  const link = (id: number, name: string) => {
    back.search = new URLSearchParams({
      code: `${id}.${url.searchParams.get('code_challenge')}`,
      state: url.searchParams.get('state') ?? '',
    }).toString()
    return `<p><a href="${back.href.replaceAll('&', '&amp;')}">${name}</a></p>`
  }
  return new Response(
    `<!doctype html><title>Pretend GitHub</title><h1>Pretend GitHub: who are you?</h1>
${[1, 2, 3].map((n) => link(n, `Person ${n}`)).join('\n')}
${link(9, 'Someone whose account is new')}`,
    { headers: { 'content-type': 'text/html; charset=utf-8' } },
  )
}

export default {
  ...worker,
  async fetch(request, env, context) {
    const url = new URL(request.url)
    if (url.pathname === PAGE) {
      return choose(url)
    }
    const res = await worker.fetch(request, withMail(env), context)
    const to = res.headers.get('location')
    if (!to?.startsWith(AUTHORIZE)) {
      return res
    }
    const headers = new Headers(res.headers)
    headers.set('location', url.origin + PAGE + new URL(to).search)
    return new Response(null, { status: res.status, headers })
  },
  queue: (batch, env) => worker.queue(batch, withMail(env)),
} satisfies ExportedHandler<Env, Queued>
