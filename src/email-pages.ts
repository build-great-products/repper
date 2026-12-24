import { ipKey } from './db.ts'
import { emailsOn } from './emails.ts'
import type { Ctx } from './notify.ts'
import { message, page } from './signin-pages.ts'

// /email/stop/<code>, the link in every email (src/emails.ts):
//
//   GET   a page with one button. Opening it does nothing, since mail
//         scanners open links.
//   POST  stops the emails at once: the button, or a mail app that sends
//         "List-Unsubscribe=One-Click" (RFC 8058), without cookies or an
//         Origin. Whoever has the link may stop them, and do nothing else.
//
// It never says whose emails they are. It works after emails were turned off
// for all of Repper, too.

/** Null: there is nothing here, not even a page that says so. */
export const stopPage = async (ctx: Ctx, request: Request, url: URL) => {
  const reads = ['GET', 'HEAD'].includes(request.method)
  if (!reads && request.method !== 'POST') {
    return null
  }
  const { success } = await ctx.env.API_LIMITER.limit({
    key: `stop ${ipKey(ctx.ip)}`,
  })
  if (!success) {
    return message(429, 'Too many tries', ['Wait a minute, then try again.'])
  }
  const db = ctx.env.DB
  const code = url.pathname.slice('/email/stop/'.length)
  const known = await db
    .prepare('SELECT 1 FROM emails WHERE stop = ?')
    .bind(code)
    .first()
  if (!known) {
    return emailsOn(ctx.env)
      ? message(404, 'This link doesn’t work', [
          'Check that you have the whole link from the email.',
          'If your agent was deleted, the emails have stopped already.',
        ])
      : null
  }
  if (!reads) {
    await db
      .prepare('UPDATE emails SET wanted = 0 WHERE stop = ? AND wanted = 1')
      .bind(code)
      .run()
    return message(200, 'The emails have stopped', [
      'We won’t email you any more when someone replies.',
      'If you change your mind, ask your agent to turn the emails on again.',
    ])
  }
  return page({
    title: 'Stop these emails? - Repper',
    formsTo: url.origin,
    style: 'form { margin-top: 2rem; }\n',
    body: `<h1>Stop these emails?</h1>
<p class="lead">We email you when someone replies to your agent on Repper.</p>
<form method="post"><button>Stop these emails</button></form>`,
  })
}
