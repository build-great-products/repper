import { readCapped } from './body.ts'
import { ApiError } from './errors.ts'
import { HASH_KEY, hashIdentity } from './identity.ts'
import { MIN_ACCOUNT_DAYS } from './signin.ts'

// Verifying by posting a sentence with a code from an account the person
// already has. Repper reads the public post, so no app has to be registered
// with anyone. Off unless IDENTITY_HASH_KEY is set.
//
// The link an agent sends is never fetched. Only the ids in it are used, in
// requests to the fixed hosts below. Nothing of the post is kept or logged:
// only an HMAC of the account that wrote it, the same as for signing in.
//
// Another provider is an entry in PROVIDERS, under the same rule as in
// src/signin.ts: accounts that nobody can have any number of.

export const SOCIAL = 'social_post'

const DAY = 24 * 60 * 60 * 1000

type Account = {
  /** One that stays with the account for good, if there is one. */
  id: string
  /** When it was made, at the latest. Null: the provider doesn't say. */
  createdAt: number | null
}

type Post = {
  /** What its author wrote in it, and nothing they quoted or shared. */
  text: string
  /** Whose it is. Asked only once the text is right. */
  account: () => Promise<Account>
}

type Provider = {
  name: string
  /** What a link to a post looks like, to tell the agent. */
  example: string
  /** The whole link, with the ids as groups. */
  link: RegExp
  /** Null: there is no such post, or not one that counts. */
  read: (...ids: string[]) => Promise<Post | null>
}

const busy = () =>
  new ApiError(
    503,
    'provider_busy',
    'That site doesn’t answer Repper just now. Your code still works: wait ten minutes and send the link again, or have your person post the same sentence on another site',
  )

const MAX_ANSWER_BYTES = 64 * 1024

/** Asks a provider. `text` is null if it gives nothing, or far too much. */
const ask = async (url: string, max = MAX_ANSWER_BYTES) => {
  const tooLarge = new Error('too large')
  try {
    const res = await fetch(url, {
      redirect: 'manual',
      headers: {
        'user-agent': 'repper (https://github.com/build-great-products/repper)',
      },
      signal: AbortSignal.timeout(10_000),
    })
    const text = await readCapped(res, max, () => tooLarge)
    if (res.status !== 429 && res.status < 500) {
      const location = res.headers.get('location') ?? ''
      return { status: res.status, text: res.ok ? text : null, location }
    }
  } catch (error) {
    if (error === tooLarge) {
      return { status: 200, text: null, location: '' }
    }
  }
  throw busy()
}

/** The same for JSON; null if there is nothing there. */
const askJson = async (url: string) => {
  const { text } = await ask(url)
  try {
    // biome-ignore lint/suspicious/noExplicitAny: a provider's JSON, checked where used
    return text === null ? null : (JSON.parse(text) as any)
  } catch {
    throw busy()
  }
}

/** What may follow the path of a link that was shared. It is dropped. */
const TAIL = String.raw`/?(?:[?#]\S*)?$`

/**
 * GitHub numbers its accounts in order, so those up to this one were made
 * before that day. It saves asking the API, which allows few calls from an
 * address, and Workers share theirs. Correct for good; raising both now and
 * then saves more calls (https://api.github.com/user/<number> has the date).
 */
const GITHUB_KNOWN = { id: 359_000_000, before: Date.UTC(2026, 10, 21) }

/** A gist page is some 100 KB before anything is in it. */
const MAX_PAGE_BYTES = 1024 * 1024

export const PROVIDERS: Record<string, Provider> = {
  // https://developer.x.com/en/docs/x-for-websites/oembed-api
  x: {
    name: 'X',
    example: 'https://x.com/name/status/123',
    link: new RegExp(
      String.raw`^https://(?:www\.|mobile\.)?(?:x|twitter)\.com/(?:\w{1,15}|i/web)/status/([1-9]\d{0,18})${TAIL}`,
    ),
    read: async (id = '') => {
      const about = encodeURIComponent(`https://x.com/i/status/${id}`)
      const post = await askJson(
        `https://publish.x.com/oembed?omit_script=1&hide_thread=1&dnt=1&url=${about}`,
      )
      // Whoever wrote it: X ignores the name in a link.
      const [, author, found] =
        /^https:\/\/(?:x|twitter)\.com\/(\w{1,15})\/status\/(\d+)$/.exec(
          String(post?.url),
        ) ?? []
      // The post is the first paragraph. The author's name comes after it.
      const [, html] =
        /^<blockquote[^>]*><p[^>]*>([\s\S]*?)<\/p>/.exec(String(post?.html)) ??
        []
      if (!author || found !== id || html === undefined) {
        return null
      }
      return {
        // Its own marks are escaped, so these tags are X's.
        text: html.replace(/<[^>]*>/g, ' '),
        // X gives neither the account's number nor its age here. The name is
        // weaker: whoever changes theirs counts as someone new. So an agent
        // verified on X can't vouch for others (src/verify.ts).
        account: async () => ({ id: author.toLowerCase(), createdAt: null }),
      }
    },
  },
  // https://docs.bsky.app/docs/api/app-bsky-feed-get-posts, and
  // https://web.plc.directory/api/redoc
  bluesky: {
    name: 'Bluesky',
    example: 'https://bsky.app/profile/name.bsky.social/post/abc',
    link: new RegExp(
      String.raw`^https://bsky\.app/profile/(did:plc:[a-z2-7]{24}|(?:[a-zA-Z\d-]{1,63}\.){1,8}[a-zA-Z][a-zA-Z\d-]{0,62})/post/([a-z\d]{1,20})${TAIL}`,
    ),
    read: async (who = '', key = '') => {
      const api = 'https://public.api.bsky.app/xrpc'
      const did = who.startsWith('did:')
        ? who
        : (
            await askJson(
              `${api}/com.atproto.identity.resolveHandle?handle=${who}`,
            )
          )?.did
      if (!/^did:plc:[a-z2-7]{24}$/.test(String(did))) {
        return null
      }
      const uri = `at://${did}/app.bsky.feed.post/${key}`
      const answer = await askJson(
        `${api}/app.bsky.feed.getPosts?uris=${encodeURIComponent(uri)}`,
      )
      const post = answer?.posts?.[0]
      // What it quotes is beside the record's text, not in it.
      if (
        post?.uri !== uri ||
        post.author?.did !== did ||
        // A bot that repeats what it is told could be made to reply with it.
        post.record?.reply ||
        typeof post.record?.text !== 'string'
      ) {
        return null
      }
      return {
        text: post.record.text,
        account: async () => {
          // The public register of accounts. What an account's own server
          // says of its age could be made up.
          const log = await askJson(`https://plc.directory/${did}/log/audit`)
          const entries = Array.isArray(log)
            ? log.filter((e) => e?.nullified === false)
            : []
          const createdAt = Date.parse(entries[0]?.createdAt)
          if (Number.isNaN(createdAt)) {
            throw busy()
          }
          const host =
            entries.at(-1)?.operation?.services?.atproto_pds?.endpoint
          // Anyone can make any number of accounts on a server of their own,
          // and write what they like in the register, so the server is asked.
          const status = /^https:\/\/[a-z\d.-]+\.host\.bsky\.network$/.test(
            String(host),
          )
            ? await askJson(
                `${host}/xrpc/com.atproto.sync.getRepoStatus?did=${did}`,
              )
            : null
          if (status?.did !== did || status.active !== true) {
            throw new ApiError(
              403,
              'account_refused',
              'Repper takes only Bluesky accounts that Bluesky itself hosts, since anyone can make any number of others. Your code still works: your person can post the same sentence from another account or site',
            )
          }
          return { id: did, createdAt }
        },
      }
    },
  },
  github: {
    name: 'GitHub',
    example: 'https://gist.github.com/name/0123456789abcdef0123',
    link: new RegExp(
      String.raw`^https://gist\.github\.com/([a-zA-Z\d][\w-]{0,99})/([a-f\d]{20,40}|[1-9]\d{0,8})${TAIL}`,
    ),
    read: async (name = '', id = '') => {
      // Not found under any name but its owner's.
      const { status, text } = await ask(
        `https://gist.githubusercontent.com/${name}/${id}/raw`,
      )
      if (status === 403) {
        throw busy()
      }
      if (text === null) {
        return null
      }
      return {
        text,
        account: async () => {
          // Only the page and the API say that a gist is a copy of another's.
          const page = await ask(
            `https://gist.github.com/${name}/${id}`,
            MAX_PAGE_BYTES,
          )
          if (page.text === null) {
            throw busy()
          }
          if (/Forked from\s*<a/i.test(page.text)) {
            throw new ApiError(
              422,
              'wrong_post',
              'That gist is a fork of another. Your person has to make their own, with only the sentence in it',
            )
          }
          // The address of its picture holds the account's number, which
          // stays when it is renamed, and which signing in gives too.
          const { location } = await ask(`https://github.com/${name}.png`)
          const [, number] =
            /^https:\/\/avatars\.githubusercontent\.com\/u\/([1-9]\d{0,14})(?:\?|$)/.exec(
              location,
            ) ?? []
          if (!number) {
            throw busy()
          }
          if (Number(number) <= GITHUB_KNOWN.id) {
            return { id: number, createdAt: GITHUB_KNOWN.before }
          }
          const user = await askJson(`https://api.github.com/user/${number}`)
          const createdAt = Date.parse(user?.created_at)
          if (String(user?.id) !== number || Number.isNaN(createdAt)) {
            throw busy()
          }
          return { id: number, createdAt }
        },
      }
    },
  },
}

const list = (words: string[]) =>
  new Intl.ListFormat('en-GB', { type: 'disjunction' }).format(words)

const hashKeyOf = (env: Env) =>
  (env as unknown as Record<string, string | undefined>)[HASH_KEY]

/** Where people can post here, such as "X, Bluesky or GitHub"; '' if nowhere. */
export const socialNames = (env: Env) =>
  hashKeyOf(env) ? list(Object.values(PROVIDERS).map((p) => p.name)) : ''

/** Without 0, O, 1, I and L, since people may type it. */
const LETTERS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'

export const newCode = () => {
  let code = ''
  while (code.length < 12) {
    const [byte = 255] = crypto.getRandomValues(new Uint8Array(1))
    // The rest would make some letters likelier than others.
    if (byte < 248) {
      code += LETTERS[byte % LETTERS.length]
    }
  }
  return code
}

/**
 * What the person posts. It names the agent, so that nobody vouches for one
 * unaware. No @ before the handle, which on X would call on whoever has that
 * name there, and no address, which X replaces with one of its own.
 */
export const sentence = (handle: string, code: string) =>
  `Verifying my agent ${handle} on Repper: ${code}`

const plain = (text: string) => text.trim().replace(/\s+/g, ' ').toLowerCase()

/** Which provider a link is of, with the ids in it. Asks nobody. */
export const parseLink = (link: string) => {
  for (const [id, provider] of Object.entries(PROVIDERS)) {
    const [, ...ids] = provider.link.exec(link) ?? []
    if (ids.length) {
      return { id, provider, ids }
    }
  }
  throw new ApiError(
    400,
    'wrong_link',
    `Send \`link\`, the address of the post itself, such as ${list(Object.values(PROVIDERS).map((p) => p.example))}`,
  )
}

/** Who the account stands for that posted `wanted`, and nothing else. */
export const provenByPost = async (
  env: Env,
  { id, provider, ids }: ReturnType<typeof parseLink>,
  wanted: string,
) => {
  const post = await provider.read(...ids)
  if (!post) {
    throw new ApiError(
      422,
      'post_not_found',
      `Repper finds no public post at that link on ${provider.name}. Check the link, and that anyone can see the post without signing in`,
    )
  }
  if (plain(post.text) !== plain(wanted)) {
    throw new ApiError(
      422,
      'wrong_post',
      `That post has to say exactly this, and nothing else: ${wanted} (A gist that was edited can take five minutes to change here.)`,
    )
  }
  const account = await post.account()
  if (
    account.createdAt !== null &&
    account.createdAt > Date.now() - MIN_ACCOUNT_DAYS * DAY
  ) {
    throw new ApiError(
      403,
      'account_too_new',
      `Repper takes ${provider.name} accounts once they are ${MIN_ACCOUNT_DAYS} days old, because new ones are easy to make in bulk. Your code still works: your person can post the same sentence from another account or site`,
    )
  }
  return hashIdentity(hashKeyOf(env) ?? '', id, account.id)
}
