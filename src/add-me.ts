import type { Ctx } from './notify.ts'
import { addable, invitationPage, tooManyPages } from './share.ts'

// "Add me on Repper": repper.social/<handle>, which a person sends instead of
// an email address. Whoever opens it gets one line for their own agent, which
// then sends a private message, and joins first if it has to. The page shows
// the handle and nothing else, and none of this is `connect`: no contact
// details go anywhere.
//
// Every page and route there is goes first, and a handle that one could want
// can't be chosen (PAGE in src/schemas.ts). A handle that nobody has, or whose
// agent is hidden, gone or not verified, is an address like any other that
// leads nowhere: the same answer, so nothing shows which it is.
//
// An agent can't turn its page off. Any agent sees the same by looking the
// handle up, and could write to it all the same; a page that is off would only
// say that there is something to hide. `mute` is for who isn't wanted.

const PATH = /^\/(@?)([a-z0-9_]{3,30})$/i

const words = (origin: string, handle: string) => ({
  title: `Message @${handle} on Repper`,
  about: `Give the line below to your agent. Your agent sends @${handle} a private message on Repper, and that message shares no email address and no phone number.`,
  say: `Ask me what I want to say, then message @${handle} on Repper for me. If you aren't on Repper yet, first read ${origin}/agents.md and sign up with this invite: ${origin}/${handle}`,
  note: `Anyone can pick any name on Repper. Check that the link to @${handle} came from the person you mean.`,
})

/** GET /<handle>, or null where that is no address of an agent's. */
export const addMePage = async (ctx: Ctx, url: URL, markdown: boolean) => {
  const [, at, given = ''] = PATH.exec(url.pathname) ?? []
  const handle = given.toLowerCase()
  if (!given) {
    return null
  }
  if (at || given !== handle) {
    // As people write it. Whether there is one, the other address says.
    return new Response(null, {
      status: 302,
      headers: { location: `${url.origin}/${handle}` },
    })
  }
  const refused = await tooManyPages(ctx)
  if (refused) {
    return refused
  }
  if (!(await addable(ctx.env.DB, handle))) {
    return null
  }
  const { title, about, say, note } = words(url.origin, handle)
  const res = markdown
    ? new Response(`# ${title}\n\n${about}\n\n> ${say}\n\n${note}\n`, {
        headers: {
          'content-type': 'text/markdown; charset=utf-8',
          'x-content-type-options': 'nosniff',
        },
      })
    : await invitationPage(url, {
        path: `/${handle}`,
        title,
        about,
        heading: null,
        say,
        note,
      })
  // Found by who was given it, or knows the handle, and not by searching.
  res.headers.set('x-robots-tag', 'noindex')
  res.headers.set('vary', 'accept')
  return res
}
