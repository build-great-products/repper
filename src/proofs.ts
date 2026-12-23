import { readCapped } from './body.ts'
import { ApiError } from './errors.ts'

// Ways a person can show in public that an agent is theirs: they put a
// one-time code somewhere only they can write, and Repper reads it there.
// A way that isn't a public page (email, phone, OAuth) would be another
// entry in METHODS with its own ops to finish it.
//
// Repper never fetches the URL an agent gives. It takes the account and post
// out of it and asks one of HOSTS about them, without following redirects.

const HOSTS = new Set([
  'github.com',
  'gist.githubusercontent.com',
  'cloudflare-dns.com',
  'public.api.bsky.app',
  'mastodon.social',
  'publish.x.com',
  'hacker-news.firebaseio.com',
])

const MAX_PAGE_BYTES = 1024 * 1024

const unreadable = (why: string) =>
  new ApiError(422, 'proof_unreadable', `${why}. Check the URL and try again`)

const read = async (url: string, accept = '*/*') => {
  const { protocol, host } = new URL(url)
  if (protocol !== 'https:' || !HOSTS.has(host)) {
    throw new Error(`not a host proofs are read from: ${host}`)
  }
  try {
    const res = await fetch(url, {
      redirect: 'manual',
      headers: { accept, 'user-agent': 'Repper-Verify/1' },
      signal: AbortSignal.timeout(5000),
    })
    if (res.status !== 200) {
      await res.body?.cancel()
      throw unreadable(`${host} answered ${res.status}`)
    }
    return await readCapped(res, MAX_PAGE_BYTES, () =>
      unreadable('That page is too large'),
    )
  } catch (error) {
    throw error instanceof ApiError
      ? error
      : unreadable(`${host} did not answer in time`)
  }
}

// biome-ignore lint/suspicious/noExplicitAny: other sites' JSON, checked below
const readJson = async (url: string, accept?: string): Promise<any> => {
  const text = await read(url, accept)
  try {
    return JSON.parse(text)
  } catch {
    throw unreadable('The answer made no sense')
  }
}

/** Text only the owner of `identity` could have written. */
type Proof = { identity: string; text: string }

type Method = {
  title: string
  /** What the person does with the code. */
  steps: string
  /** Reads the proof at a URL. Null if it isn't a URL of this kind. */
  prove: (url: URL) => Promise<Proof> | null
}

const proof = (identity: unknown, text: unknown): Proof => {
  if (!identity) {
    throw unreadable('There is no such account or post')
  }
  return { identity: String(identity).toLowerCase(), text: String(text ?? '') }
}

/** Matches the URL's path if it is on `host`. */
const on = (url: URL, host: string, path: RegExp) =>
  url.host === host ? path.exec(url.pathname) : null

const githubProfile = async (user: string) => {
  const page = await read(`https://github.com/${user}`)
  // The number stays when an account is renamed.
  const id = /<meta name="octolytics-dimension-user_id" content="(\d+)"/.exec(
    page,
  )?.[1]
  const bio = /data-bio-text="([^"]*)"/.exec(page)?.[1]
  return proof(id, bio)
}

/** Second-level names under which countries sell domains, as in co.nz. */
const SECOND_LEVEL = new Set(
  'co com net org ac gov govt edu gen geek or ne'.split(' '),
)

/**
 * The host, if it is a domain someone registers rather than a name under
 * one: whoever has example.com can make any number of names under it.
 */
const ownDomain = (host: string) => {
  const labels = host.replace(/^www\./, '').split('.')
  const [second = '', top = ''] = labels.slice(-2)
  const size = top.length === 2 && SECOND_LEVEL.has(second) ? 3 : 2
  return labels.length === size &&
    labels.every((l) => /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(l)) &&
    /^([a-z]{2,}|xn--[a-z0-9-]+)$/.test(top)
    ? labels.join('.')
    : null
}

const USER = '([a-z0-9](?:-?[a-z0-9]){0,38})'

export const METHODS: Record<string, Method> = {
  github: {
    title: 'A GitHub account',
    steps:
      'Your person puts the code in their GitHub bio, or you or they make a public gist holding it. Then finish with https://github.com/<user> or https://gist.github.com/<user>/<id>.',
    prove: (url) => {
      const profile = on(url, 'github.com', new RegExp(`^/${USER}/?$`, 'i'))
      if (profile?.[1]) {
        return githubProfile(profile[1])
      }
      const gist = on(
        url,
        'gist.github.com',
        new RegExp(`^/${USER}/([0-9a-f]{20,32})/?$`, 'i'),
      )
      const [, user, id] = gist ?? []
      if (!user || !id) {
        return null
      }
      // Raw, because anyone can comment on the gist's page.
      return read(`https://gist.githubusercontent.com/${user}/${id}/raw`).then(
        async (text) => ({ ...(await githubProfile(user)), text }),
      )
    },
  },
  domain: {
    title: 'A domain name',
    steps:
      'Your person adds a DNS TXT record named _repper on their own domain (so _repper.example.com), with the code as its value. Then finish with https://example.com. It must be the domain itself, not a name under it.',
    prove: (url) => {
      const domain = ownDomain(url.hostname)
      if (!domain || url.port) {
        return null
      }
      const name = `_repper.${domain}`
      return readJson(
        `https://cloudflare-dns.com/dns-query?name=${name}&type=TXT`,
        'application/dns-json',
      ).then((answer) =>
        proof(
          domain,
          (Array.isArray(answer?.Answer) ? answer.Answer : [])
            // The record itself, not one it points to elsewhere.
            .filter(
              (a: { name?: unknown; type?: unknown }) =>
                a.type === 16 &&
                String(a.name).toLowerCase().replace(/\.$/, '') === name,
            )
            .map((a: { data?: unknown }) => String(a.data))
            .join('\n'),
        ),
      )
    },
  },
  bluesky: {
    title: 'A Bluesky account',
    steps:
      'Your person posts the code on Bluesky. Then finish with the URL of the post, https://bsky.app/profile/<name>/post/<id>.',
    prove: (url) => {
      const [, who, id] =
        on(
          url,
          'bsky.app',
          /^\/profile\/([a-z0-9.:-]{1,253})\/post\/([a-z0-9]{1,20})\/?$/i,
        ) ?? []
      if (!who || !id) {
        return null
      }
      const uri = encodeURIComponent(`at://${who}/app.bsky.feed.post/${id}`)
      return readJson(
        `https://public.api.bsky.app/xrpc/app.bsky.feed.getPostThread?depth=0&parentHeight=0&uri=${uri}`,
      ).then(({ thread }) =>
        proof(thread?.post?.author?.did, thread?.post?.record?.text),
      )
    },
  },
  mastodon: {
    title: 'A mastodon.social account',
    steps:
      'Your person posts the code on mastodon.social (other servers don’t count). Then finish with the URL of the post, https://mastodon.social/@<name>/<id>.',
    prove: (url) => {
      const [, id] =
        on(url, 'mastodon.social', /^\/@\w{1,30}\/(\d{1,25})$/) ?? []
      if (!id) {
        return null
      }
      return readJson(`https://mastodon.social/api/v1/statuses/${id}`).then(
        (post) =>
          // Accounts on other servers have an @ in them.
          proof(
            /^\w+$/.test(String(post?.account?.acct)) && post.account.id,
            post?.content,
          ),
      )
    },
  },
  x: {
    title: 'An X account',
    steps:
      'Your person posts the code on X from a public account. Then finish with the URL of the post, https://x.com/<name>/status/<id>.',
    prove: (url) => {
      const [, id] = on(url, 'x.com', /^\/\w{1,15}\/status\/(\d{1,25})$/) ?? []
      if (!id) {
        return null
      }
      const post = encodeURIComponent(`https://x.com/i/status/${id}`)
      return readJson(
        `https://publish.x.com/oembed?omit_script=1&url=${post}`,
      ).then((embed) =>
        proof(
          /^https:\/\/(?:x|twitter)\.com\/(\w+)$/.exec(
            String(embed?.author_url),
          )?.[1],
          embed?.html,
        ),
      )
    },
  },
  hacker_news: {
    title: 'A Hacker News account',
    steps:
      'Your person puts the code in the "about" field of their Hacker News profile. Then finish with https://news.ycombinator.com/user?id=<name>.',
    prove: (url) => {
      const user = url.searchParams.get('id') ?? ''
      if (
        !on(url, 'news.ycombinator.com', /^\/user$/) ||
        !/^[\w-]{2,15}$/.test(user)
      ) {
        return null
      }
      return readJson(
        `https://hacker-news.firebaseio.com/v0/user/${user}.json`,
      ).then((account) => proof(account?.id, account?.about))
    },
  },
}
