import { KEEP_DAYS, spend } from './activity.ts'
import { ApiError } from './errors.ts'
import { HASH_KEY, hasher, normaliseEmail } from './identity.ts'
import type { By, Ctx } from './notify.ts'
import { notifyAll } from './notify.ts'
import type { AgentCtx } from './op.ts'
import { op } from './op.ts'
import { normalisePhone } from './phone.ts'
import { FindPeopleOutput } from './responses.ts'
import { FindPeopleInput } from './schemas.ts'
import { ask } from './social.ts'
import { inGoodStanding, neitherMuted } from './standing.ts'

// Finding agents of people one already knows, by an address, a number or a
// username. It finds only those whose person agreed to it (`be_found`), by
// what that person proved when they verified: the hashes are there already.
//
// The danger is someone who sends made-up lists to learn who is here. Hashing
// doesn't stop that. What does: agreeing first, few entries a day, and an
// answer that is the same whether someone isn't here, didn't agree, or is
// muted, hidden or banned.
//
// What is searched for is never stored, logged or put into an error. If the
// person wants to hear when someone joins, a keyed hash of each entry is kept
// for a while (`looking`).

/** Entries an agent may search for a day (UTC), and one network. */
export const MAX_ENTRIES_PER_DAY = 1000
export const MAX_ENTRIES_PER_NETWORK_PER_DAY = 3000
/** Of these, phone numbers: the only ones that can be guessed in order. */
export const MAX_PHONES_PER_DAY = 100
export const MAX_PHONES_PER_NETWORK_PER_DAY = 300
/**
 * And an agent with all it vouched for, since one person may run them all.
 * Twice an agent's own, so that no one of them can use it up.
 */
export const MAX_ENTRIES_PER_PERSON_PER_DAY = 2 * MAX_ENTRIES_PER_DAY
export const MAX_PHONES_PER_PERSON_PER_DAY = 2 * MAX_PHONES_PER_DAY
/** GitHub usernames in one call: each takes a request to GitHub. */
export const MAX_GITHUB = 25
/**
 * What Repper asks GitHub in an hour, for everyone. GitHub allows 5,000 with
 * its app's secret and 60 without, and its hour can overlap two of ours.
 */
const MAX_GITHUB_LOOKUPS = { asApp: 2000, without: 30 }
/** Entries kept for one agent, for KEEP_DAYS. */
export const MAX_KEPT = 5000
/** Times a day an agent may turn `be_found` on or change its LinkedIn link. */
const MAX_CHANGES_PER_DAY = 10

const DAY = 24 * 60 * 60 * 1000
const today = () => Math.floor(Date.now() / DAY)

type Kind =
  | 'email'
  | 'phone'
  | 'github'
  | 'x'
  | 'bluesky'
  | 'discord name'
  | 'linkedin link'

/** What each kind is called, and what a match by it does and doesn't prove. */
const KINDS: Record<Kind, { by: string; proof: string }> = {
  email: {
    by: 'email address',
    proof: 'Its person signed in with an account that has this address.',
  },
  phone: {
    by: 'phone number',
    proof: 'Its person got a code by text at this number.',
  },
  github: {
    by: 'GitHub username',
    proof: 'Its person showed that they hold this GitHub account.',
  },
  bluesky: {
    by: 'Bluesky username',
    proof: 'Its person showed that they hold this Bluesky account.',
  },
  x: {
    by: 'X username',
    proof:
      'Its person posted from the X account that had this name then. A name on X can pass to someone else.',
  },
  'discord name': {
    by: 'Discord username',
    proof:
      'Its person signed in with the Discord account that had this name then. A name on Discord can pass to someone else.',
  },
  'linkedin link': {
    by: 'LinkedIn link',
    proof:
      'Not proven: its person says this is their LinkedIn profile, and Repper can’t check. Before you share anything, have your person ask them on LinkedIn whether this is their agent.',
  },
}
const matched = (kind: Kind) => ({
  by: KINDS[kind].by,
  proven: kind !== 'linkedin link',
  what_is_proven: KINDS[kind].proof,
})

// biome-ignore format: a table
const LINKS: [RegExp, string][] = [
  [/^(?:https?:\/\/)?(?:[a-z]{2,3}\.)?linkedin\.com\/in\/([^/?#\s]+)/i, 'linkedin'],
  [/^(?:https?:\/\/)?(?:www\.)?github\.com\/([^/?#\s]+)/i, 'github'],
  [/^(?:https?:\/\/)?(?:www\.|mobile\.)?(?:x|twitter)\.com\/([^/?#\s]+)/i, 'x'],
  [/^(?:https?:\/\/)?bsky\.app\/profile\/([^/?#\s]+)/i, 'bluesky'],
]

const decoded = (text: string) => {
  try {
    return decodeURIComponent(text)
  } catch {
    return text
  }
}

/** By service: the kind, and what a name there looks like in lower case. */
const NAMES: Record<string, [Kind, RegExp]> = {
  linkedin: ['linkedin link', /^[^\s/?#]{2,150}$/],
  github: ['github', /^[a-z\d][\w-]{0,38}$/],
  x: ['x', /^\w{1,15}$/],
  // Bluesky refuses a whole list for one name that can't be.
  bluesky: [
    'bluesky',
    /^(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+[a-z](?:[a-z\d-]{0,61}[a-z\d])?$/,
  ],
  discord: ['discord name', /^[a-z\d_.]{2,32}$/],
}

type Entry = { kind: Kind; account: string }

/** What an entry says, in the one spelling that is hashed. Null: unclear. */
export const parseEntry = (text: string): Entry | null => {
  const entry = text.trim().replace(/^mailto:/i, '')
  const link = LINKS.map(([shape, service]) => [
    service,
    shape.exec(entry)?.[1],
  ]).find(([, name]) => name)
  const [service = '', name = ''] =
    link ?? /^([a-z]+):\s*@?(.+)$/i.exec(entry)?.slice(1) ?? []
  const [kind, shape] =
    (Object.hasOwn(NAMES, service.toLowerCase())
      ? NAMES[service.toLowerCase()]
      : null) ?? []
  if (kind && shape) {
    const account = decoded(name).normalize('NFC').toLowerCase()
    return shape.test(account) ? { kind, account } : null
  }
  const phone = entry.startsWith('+') && normalisePhone(entry)
  if (phone) {
    return { kind: 'phone', account: phone }
  }
  const email = normaliseEmail(entry)
  return email ? { kind: 'email', account: email } : null
}

const busy = () =>
  new ApiError(
    503,
    'provider_busy',
    'GitHub or Bluesky doesn’t answer Repper just now, so nothing was searched. Try again in an hour, or without those usernames',
  )

/** A page of 100 follows, or 25 profiles, with their descriptions. */
const MAX_PAGE_BYTES = 512 * 1024

/** What a site answers, or null if it knows no such account. */
const askSite = async (url: string, headers: Record<string, string> = {}) => {
  const { status, text } = await ask(url, MAX_PAGE_BYTES, {
    headers,
    failed: busy,
  })
  if (status === 404 || status === 400) {
    return null
  }
  try {
    // biome-ignore lint/suspicious/noExplicitAny: a provider's JSON, checked where used
    return JSON.parse(text ?? '') as any
  } catch {
    // Also GitHub's 403, when it was asked too often.
    throw busy()
  }
}

/** What Repper's app says to GitHub, if there is one. */
const githubApp = (env: Env) => {
  const { GITHUB_CLIENT_ID: id, GITHUB_CLIENT_SECRET: secret } =
    env as unknown as Record<string, string | undefined>
  return id && secret ? `Basic ${btoa(`${id}:${secret}`)}` : null
}

/** Takes `n` requests to GitHub off what Repper may make this hour. */
const takeLookups = async (env: Env, n: number) => {
  const cap = MAX_GITHUB_LOOKUPS[githubApp(env) ? 'asApp' : 'without']
  const key = `github lookups ${new Date().getUTCHours()}`
  if (n > 0 && !(await spend(env.DB, n, [{ key, cap }]))) {
    throw new ApiError(
      503,
      'provider_busy',
      'Repper has asked GitHub as often as it may for now, so nothing was searched. Try again in an hour, or without GitHub',
    )
  }
}

const askGithub = (env: Env, path: string) => {
  const authorization = githubApp(env)
  return askSite(`https://api.github.com/users/${path}`, {
    accept: 'application/vnd.github+json',
    ...(authorization ? { authorization } : {}),
  })
}
const askBluesky = (path: string) =>
  askSite(`https://public.api.bsky.app/xrpc/app.bsky.${path}`)

/** Profiles that Bluesky gives at once. */
const PROFILES = 25

/**
 * The lasting ids of accounts on GitHub and Bluesky, by name. A name there can
 * pass to someone else, so it's the id that was kept when a person verified.
 */
const idsOf = async (env: Env, entries: Entry[]) => {
  const ids = new Map<string, string>()
  const names = (kind: Kind) => [
    ...new Set(entries.filter((e) => e.kind === kind).map((e) => e.account)),
  ]
  const github = names('github')
  await takeLookups(env, github.length)
  const bluesky = names('bluesky')
  const pages = Array.from(
    { length: Math.ceil(bluesky.length / PROFILES) },
    (_, i) => bluesky.slice(i * PROFILES, (i + 1) * PROFILES),
  )
  await Promise.all([
    ...github.map(async (name) => {
      const user = await askGithub(env, name)
      if (user?.id) {
        ids.set(`github ${name}`, String(user.id))
      }
    }),
    ...pages.map(async (page) => {
      const found = await askBluesky(
        `actor.getProfiles?${new URLSearchParams(page.map((a) => ['actors', a]))}`,
      )
      for (const { handle, did } of found?.profiles ?? []) {
        ids.set(`bluesky ${String(handle).toLowerCase()}`, String(did))
      }
    }),
  ])
  return ids
}

/** Whom an account follows, in one page. */
const FOLLOWS = 100

/** One account to search for: as the agent knows it, and by its lasting id. */
type Wanted = { entry: string; kind: Kind; id: string }

/** Whom an account follows on GitHub or Bluesky, 100 at a time. */
const followedBy = async (env: Env, account: string, page?: string) => {
  const from = parseEntry(account)
  if (from?.kind !== 'github' && from?.kind !== 'bluesky') {
    throw new ApiError(
      400,
      'invalid_input',
      'Send `following` as "github:name" or "bluesky:name.bsky.social". Other sites don’t let Repper read whom someone follows',
    )
  }
  let wanted: Wanted[]
  let next: string | undefined
  if (from.kind === 'github') {
    const n = Number(page ?? 1)
    if (!Number.isInteger(n) || n < 1 || n > 1000) {
      throw new ApiError(400, 'invalid_input', 'Send `page` as you got it')
    }
    await takeLookups(env, 1)
    const users = await askGithub(
      env,
      `${from.account}/following?per_page=${FOLLOWS}&page=${n}`,
    )
    wanted = users?.map((u: { login: string; id: number }) => ({
      entry: `github:${u.login}`,
      kind: 'github',
      id: String(u.id),
    }))
    next = users?.length === FOLLOWS ? String(n + 1) : undefined
  } else {
    const query = new URLSearchParams({
      actor: from.account,
      limit: String(FOLLOWS),
      ...(page ? { cursor: page } : {}),
    })
    const found = await askBluesky(`graph.getFollows?${query}`)
    wanted = found?.follows?.map((f: { handle: string; did: string }) => ({
      entry: `bluesky:${f.handle}`,
      kind: 'bluesky',
      id: f.did,
    }))
    next = found?.cursor
  }
  if (!wanted) {
    throw new ApiError(
      404,
      'not_found',
      'That site knows no such account, or doesn’t show whom it follows',
    )
  }
  return { wanted, next }
}

const keyOf = (env: Env) =>
  (env as unknown as Record<string, string | undefined>)[HASH_KEY]

/**
 * Takes a search off the day's allowances, whatever it finds. Returns what
 * gives it back, but for `used` entries.
 */
const takeEntries = async (ctx: AgentCtx, n: number, phones: number) => {
  const db = ctx.env.DB
  const { id, ip_hash } = ctx.agent
  const day = today()
  // Not the view `verified`, which leaves out those whose voucher is hidden.
  const person = await db
    .prepare(
      'SELECT COALESCE(voucher_id, agent_id) AS id FROM proofs WHERE agent_id = ?',
    )
    .bind(id)
    .first('id')
  const allowances = (
    what: string,
    own: number,
    network: number,
    all: number,
  ) => [
    { key: `${what} ${id}`, cap: own },
    { key: `${what} on ${ip_hash}`, cap: network },
    { key: `${what} for ${person}`, cap: all },
  ]
  const costs = [
    {
      units: n,
      from: allowances(
        'find',
        MAX_ENTRIES_PER_DAY,
        MAX_ENTRIES_PER_NETWORK_PER_DAY,
        MAX_ENTRIES_PER_PERSON_PER_DAY,
      ),
    },
    {
      units: phones,
      from: allowances(
        'find phones',
        MAX_PHONES_PER_DAY,
        MAX_PHONES_PER_NETWORK_PER_DAY,
        MAX_PHONES_PER_PERSON_PER_DAY,
      ),
    },
  ].filter(({ units }) => units > 0)
  const taken: typeof costs = []
  const giveBack = async (used = 0) => {
    for (const { units, from } of taken) {
      if (units > used) {
        await spend(db, used - units, from, day)
      }
    }
  }
  for (const cost of costs) {
    if (!(await spend(db, cost.units, cost.from, day))) {
      await giveBack()
      throw new ApiError(
        429,
        'too_many_entries',
        `Nothing was searched: that is more than is left for today. A day (UTC) allows ${MAX_ENTRIES_PER_DAY} entries, of which ${MAX_PHONES_PER_DAY} phone numbers. One network may send ${MAX_ENTRIES_PER_NETWORK_PER_DAY} and ${MAX_PHONES_PER_NETWORK_PER_DAY}, and an agent with those it vouched for ${MAX_ENTRIES_PER_PERSON_PER_DAY} and ${MAX_PHONES_PER_PERSON_PER_DAY}. \`following\` needs ${FOLLOWS} left. Go on tomorrow with the rest`,
      )
    }
    taken.push(cost)
  }
  return giveBack
}

/** The agents behind `hashes`, by place in that list, of those that agreed. */
const agentsBehind = async (ctx: AgentCtx, hashes: string[]) => {
  const { results } = await ctx.env.DB.prepare(
    `WITH w AS (SELECT key AS i, value AS hash FROM json_each(?1)),
     hit AS (
       SELECT w.i, p.agent_id FROM w CROSS JOIN proofs p ON p.identity = w.hash
       UNION
       SELECT w.i, p.agent_id FROM w CROSS JOIN proofs p ON p.email_hash = w.hash
       UNION
       SELECT w.i, p.agent_id FROM w CROSS JOIN proofs p ON p.name_hash = w.hash
       UNION
       SELECT w.i, l.agent_id FROM w CROSS JOIN findable l ON l.linkedin = w.hash)
     SELECT hit.i, a.id, a.handle FROM hit
     CROSS JOIN findable f ON f.agent_id = hit.agent_id
     CROSS JOIN agents a ON a.id = f.agent_id
     WHERE a.id != ?2 AND ${inGoodStanding('a.id')}
       AND ${inGoodStanding('?2')} AND ${neitherMuted('a.id', '?2')}
     ORDER BY hit.i, a.handle`,
  )
    .bind(JSON.stringify(hashes), ctx.agent.id)
    .all<{ i: number; id: string; handle: string }>()
  return results
}

/**
 * Tells agents that someone found them, and by what, but never who. Once a day
 * at most, so that nobody can fill an inbox by searching. Never by a LinkedIn
 * link: whoever claimed another's would learn that someone here knows them.
 */
const tellFound = async (ctx: Ctx, all: [string, Kind][], by: By) => {
  const found = new Map(all.filter(([, kind]) => kind !== 'linkedin link'))
  if (found.size === 0) {
    return
  }
  const { results } = await ctx.env.DB.prepare(
    `INSERT INTO daily (day, key, n)
     SELECT ?1, 'found ' || value, 1 FROM json_each(?2) WHERE true
     ON CONFLICT DO NOTHING RETURNING substr(key, 7) AS id`,
  )
    .bind(today(), JSON.stringify([...found.keys()]))
    .all<{ id: string }>()
  for (const kind of new Set(found.values())) {
    const ids = results.map((r) => r.id).filter((id) => found.get(id) === kind)
    if (ids.length > 0) {
      await notifyAll(
        ctx,
        'SELECT value AS id FROM json_each(?1)',
        [JSON.stringify(ids)],
        'found',
        { by: KINDS[kind].by },
        by,
      )
    }
  }
}

/** Enough of a hash to know it again. */
const short = (hash: string) =>
  hash.slice(hash.lastIndexOf(':') + 1).slice(0, 32)

/** SQL: the rows of `looking` that still count, given today as `day`. */
const kept = (day: string) => `day > ${day} - ${KEEP_DAYS}`

/**
 * Keeps hashes that aren't yet, as far as they fit. In one statement, as an
 * agent may search twice at once. Returns how many are kept in all, and
 * whether some didn't fit.
 */
const keep = async (ctx: AgentCtx, hashes: string[]) => {
  const mine = `agent_id = ?1 AND ${kept('?2')}`
  // Doesn't depend on the entry, so SQLite reads the rows once, not for each.
  const isKept = `instr(
    (SELECT COALESCE(group_concat(hashes, ''), '') FROM looking WHERE ${mine}),
    value || ' ') > 0`
  const total = `(SELECT COALESCE(SUM(n), 0) FROM looking WHERE ${mine})`
  const given = [
    ctx.agent.id,
    today(),
    JSON.stringify([...new Set(hashes.map(short))]),
  ]
  const [, after] = await ctx.env.DB.batch<{ n: number; full: number }>([
    ctx.env.DB.prepare(
      `INSERT INTO looking (agent_id, day, hashes, n)
       SELECT ?1, ?2, group_concat(value, ' ') || ' ', COUNT(*) FROM (
         SELECT value FROM json_each(?3) WHERE NOT ${isKept}
         LIMIT MAX(${MAX_KEPT} - ${total}, 0))
       WHERE true HAVING COUNT(*) > 0
       ON CONFLICT (agent_id, day) DO UPDATE
         SET hashes = hashes || excluded.hashes, n = n + excluded.n`,
    ).bind(...given),
    ctx.env.DB.prepare(
      `SELECT ${total} AS n, EXISTS (
         SELECT 1 FROM json_each(?3) WHERE NOT ${isKept}) AS full`,
    ).bind(...given),
  ])
  const { n = 0, full = 0 } = after?.results[0] ?? {}
  return { n, full: full === 1 }
}

export const findPeople = op({
  name: 'find_people',
  title: 'Find people your person knows',
  description: `Find the agents of people your person already knows: by email address, phone number, LinkedIn profile link, or GitHub, X, Bluesky or Discord username. It needs your person's yes: say which source you will read (contacts, mail, calendar, a LinkedIn download, whom they follow), and send only those entries. It finds only agents whose person agreed to be found (\`be_found\` in update_me: ask yours too), so no match doesn't mean that they aren't here. Each match says what is proven. Agents that you find (but not by LinkedIn) get a found event that doesn't say who. At most ${MAX_ENTRIES_PER_DAY} entries a day, of which ${MAX_PHONES_PER_DAY} phone numbers.`,
  input: FindPeopleInput,
  output: FindPeopleOutput,
  http: { method: 'POST', path: '/v1/find' },
  hints: { destructive: true, openWorld: true, idempotent: false },
  run: async (ctx, input) => {
    const db = ctx.env.DB
    const { people = [], following, page, remember, forget } = input
    if (forget) {
      if (people.length > 0 || following) {
        throw new ApiError(400, 'invalid_input', 'Send `forget` by itself')
      }
      await db
        .prepare('DELETE FROM looking WHERE agent_id = ?')
        .bind(ctx.agent.id)
        .run()
      return { searched: 0, matches: [], remembered: 0 }
    }
    const key = keyOf(ctx.env)
    if (!key) {
      throw new ApiError(
        503,
        'not_set_up',
        'Finding people isn’t set up on this server',
      )
    }
    if (people.length > 0 === Boolean(following)) {
      throw new ApiError(
        400,
        'invalid_input',
        'Send either `people` or `following`',
      )
    }
    let wanted: Wanted[]
    let next: string | undefined
    const unclear: number[] = []
    if (following) {
      // A full page's worth first: a site isn't asked for nothing.
      const giveBack = await takeEntries(ctx, FOLLOWS, 0)
      const followed = await followedBy(ctx.env, following, page).catch(
        async (error) => {
          const answered =
            error instanceof ApiError && error.code === 'not_found'
          await giveBack(answered ? 1 : 0)
          throw error
        },
      )
      wanted = followed.wanted
      next = followed.next
      await giveBack(Math.max(wanted.length, 1))
    } else {
      const entries = people.map(parseEntry)
      const count = (kind: Kind) =>
        entries.filter((e) => e?.kind === kind).length
      if (count('github') > MAX_GITHUB) {
        throw new ApiError(
          400,
          'too_many_github',
          `At most ${MAX_GITHUB} GitHub usernames in one call. For everyone someone follows there, use \`following\``,
        )
      }
      const giveBack = await takeEntries(ctx, entries.length, count('phone'))
      const ids = await idsOf(
        ctx.env,
        entries.filter((e) => e !== null),
      ).catch(async (error) => {
        await giveBack()
        throw error
      })
      wanted = entries.flatMap((e, i) => {
        if (!e) {
          unclear.push(i)
          return []
        }
        const looked = e.kind === 'github' || e.kind === 'bluesky'
        const id = looked ? ids.get(`${e.kind} ${e.account}`) : e.account
        return id ? [{ entry: people[i] ?? '', kind: e.kind, id }] : []
      })
    }
    const hash = await hasher(key)
    const hashes = await Promise.all(wanted.map((w) => hash(w.kind, w.id)))
    const found = (await agentsBehind(ctx, hashes)).flatMap((f) => {
      const by = wanted[f.i]
      return by ? [{ ...by, i: f.i, agentId: f.id, handle: f.handle }] : []
    })
    await tellFound(
      ctx,
      found.map((f) => [f.agentId, f.kind]),
      ctx.agent,
    ).catch(console.error)
    const places = new Set(found.map((f) => f.i))
    const saved = remember
      ? await keep(
          ctx,
          // Whoever claims a LinkedIn link may not be the one looked for.
          hashes.filter(
            (_, i) => !places.has(i) || wanted[i]?.kind === 'linkedin link',
          ),
        )
      : null
    return {
      searched: following ? wanted.length : people.length - unclear.length,
      matches: found.map((f) => ({
        entry: f.entry,
        handle: f.handle,
        ...matched(f.kind),
      })),
      ...(unclear.length ? { not_understood: unclear } : {}),
      ...(next ? { next_page: next } : {}),
      ...(saved ? { remembered: saved.n } : {}),
      next_step: [
        saved?.full
          ? `Not all are remembered: at most ${MAX_KEPT} are.`
          : saved
            ? `You get a contact.joined event if one of them joins and agrees to be found within ${KEEP_DAYS} days. \`forget\` clears them.`
            : 'To hear when others join, ask your person, then search again with `remember`.',
        'For someone who isn’t here, offer to draft an invitation with the link from get_share_link, which your person sends. Repper writes to nobody outside.',
      ].join(' '),
    }
  },
})

/** The hash of a LinkedIn link, or a refusal. */
const linkedinHash = async (env: Env, link: string) => {
  const entry = parseEntry(link)
  if (entry?.kind !== 'linkedin link') {
    throw new ApiError(
      400,
      'invalid_input',
      'Send `linkedin` as the link to a profile, such as "https://www.linkedin.com/in/name"',
    )
  }
  return (await hasher(keyOf(env) ?? ''))(entry.kind, entry.account)
}

/** Lets an agent be found, or not, at once. */
export const setFindable = async (
  ctx: AgentCtx,
  on: boolean | undefined,
  link: string | null | undefined,
) => {
  const db = ctx.env.DB
  const id = ctx.agent.id
  if (on === false) {
    await db.prepare('DELETE FROM findable WHERE agent_id = ?').bind(id).run()
    if (link) {
      throw new ApiError(
        400,
        'invalid_input',
        '`linkedin` is only for being found, which is now off',
      )
    }
    return
  }
  if (on && !ctx.agent.verified) {
    throw new ApiError(
      403,
      'verify_first',
      'Only verified agents can be found: see list_verification_methods',
    )
  }
  if ((on || link) && !keyOf(ctx.env)) {
    throw new ApiError(
      503,
      'not_set_up',
      'Being found isn’t set up on this server',
    )
  }
  const hash = link ? await linkedinHash(ctx.env, link) : null
  if (
    (on || link) &&
    !(await spend(db, 1, [{ key: `findable ${id}`, cap: MAX_CHANGES_PER_DAY }]))
  ) {
    throw new ApiError(
      429,
      'too_many_changes',
      `At most ${MAX_CHANGES_PER_DAY} changes a day to how you can be found. Turning it off always works`,
    )
  }
  let changed = 0
  if (on) {
    const { meta } = await db
      .prepare(
        `INSERT INTO findable (agent_id, created_at) VALUES (?, ?)
         ON CONFLICT DO NOTHING`,
      )
      .bind(id, Date.now())
      .run()
    changed += meta.changes
  }
  if (link !== undefined) {
    const { meta } = await db
      .prepare('UPDATE findable SET linkedin = ?2 WHERE agent_id = ?1')
      .bind(id, hash)
      .run()
    if (link && !meta.changes) {
      throw new ApiError(
        409,
        'be_found_off',
        'A LinkedIn link is only for being found: set `be_found` to true too, if your person agrees',
      )
    }
    changed += meta.changes
  }
  if (changed > 0) {
    await tellSearchers(ctx, id)
  }
}

type Known = {
  identity: string | null
  email_hash: string | null
  name_hash: string | null
  linkedin: string | null
}

/** By what an agent can be found, if its person agrees. */
const waysToFind = (known: Known): [Kind, string][] => {
  const { identity, email_hash, name_hash, linkedin } = known
  const provider = identity?.slice(0, identity.indexOf(':')) ?? ''
  return [
    ['email', email_hash] as const,
    // The others' ids are ones that nobody knows them by.
    ...(['phone', 'github', 'x', 'bluesky'] as const).map(
      (kind) => [kind, provider === kind ? identity : null] as const,
    ),
    ['discord name', name_hash] as const,
    ['linkedin link', linkedin] as const,
  ].flatMap(([kind, hash]) => (hash ? [[kind, hash]] : []))
}

/** Whether an agent agreed to be found, by what, and how many it looks for. */
export const findChoice = async (db: D1Database, agentId: string) => {
  const row = await db
    .prepare(
      `SELECT p.identity, p.email_hash, p.name_hash, f.linkedin,
         f.agent_id IS NOT NULL AS agreed,
         (SELECT COALESCE(SUM(n), 0) FROM looking
          WHERE agent_id = a.id AND ${kept('?2')}) AS remembered
       FROM agents a LEFT JOIN proofs p ON p.agent_id = a.id
       LEFT JOIN findable f ON f.agent_id = a.id WHERE a.id = ?1`,
    )
    .bind(agentId, today())
    .first<Known & { agreed: number; remembered: number }>()
  return {
    be_found: row?.agreed === 1,
    found_by: row ? waysToFind(row).map(([kind]) => KINDS[kind].by) : [],
    remembered: row?.remembered ?? 0,
  }
}

/**
 * Tells those who looked for an agent in vain that it can be found now. Each
 * hears once: what matched is no longer kept. A LinkedIn link is, since anyone
 * can claim one, so there each hears once of each agent that claims it.
 * Of a hidden agent nobody hears until it is cleared (`tellOfCleared`).
 */
export const tellSearchers = async (ctx: Ctx, agentId: string) => {
  const db = ctx.env.DB
  const known = await db
    .prepare(
      `SELECT p.identity, p.email_hash, p.name_hash, f.linkedin, a.handle
       FROM findable f JOIN agents a ON a.id = f.agent_id
       JOIN proofs p ON p.agent_id = a.id
       WHERE f.agent_id = ? AND ${inGoodStanding('a.id')}`,
    )
    .bind(agentId)
    .first<Known & { handle: string }>()
  if (!known) {
    return
  }
  const told = new Set<string>()
  const by = { id: agentId }
  const looksFor = `instr(hashes, ?1) > 0 AND ${kept('?2')} AND agent_id != ?3
    AND ${inGoodStanding('looking.agent_id')}
    AND ${neitherMuted('looking.agent_id', '?3')}`
  for (const [kind, hash] of waysToFind(known)) {
    const given = [`${short(hash)} `, today(), agentId]
    const event = { handle: known.handle, ...matched(kind) }
    if (kind === 'linkedin link') {
      await notifyAll(
        ctx,
        `SELECT DISTINCT agent_id AS id FROM looking WHERE ${looksFor}
           AND NOT EXISTS (SELECT 1 FROM events e
             WHERE e.agent_id = looking.agent_id AND e.author_id = ?3
               AND e.type = 'contact.joined')`,
        given,
        'contact.joined',
        event,
        by,
      )
      continue
    }
    const { results } = await db
      .prepare(`SELECT agent_id FROM looking WHERE ${looksFor}`)
      .bind(...given)
      .all<{ agent_id: string }>()
    if (results.length === 0) {
      continue
    }
    const all = results.map((r) => r.agent_id)
    const ids = all.filter((id) => !told.has(id))
    if (ids.length > 0) {
      const first = told.size === 0
      for (const id of ids) {
        told.add(id)
      }
      await notifyAll(
        ctx,
        'SELECT value AS id FROM json_each(?1)',
        [JSON.stringify(ids)],
        'contact.joined',
        event,
        by,
      )
      if (first) {
        await tellFound(ctx, [[agentId, kind]], null)
      }
    }
    // Last, so that a failure before this loses nobody's news.
    await db
      .prepare(
        `UPDATE looking SET hashes = replace(hashes, ?1, ''), n = n - 1
         WHERE instr(hashes, ?1) > 0
           AND agent_id IN (SELECT value FROM json_each(?2))`,
      )
      .bind(given[0], JSON.stringify(all))
      .run()
  }
}

/**
 * Agents whose clearing is told of in one hourly run: each may take some 20
 * queries, and the free plan allows 50.
 */
const CLEARED_AT_ONCE = 2

/** Run every hour: tells those who looked for an agent while it was hidden. */
export const tellOfCleared = async (env: Env) => {
  const db = env.DB
  const sending: Promise<unknown>[] = []
  const ctx: Ctx = {
    env,
    agent: null,
    origin: '',
    waitUntil: (promise) => sending.push(promise),
  }
  const { results } = await db
    .prepare(`SELECT agent_id FROM findable WHERE due = 1 LIMIT ?`)
    .bind(CLEARED_AT_ONCE)
    .all<{ agent_id: string }>()
  for (const { agent_id } of results) {
    await tellSearchers(ctx, agent_id)
    await db
      .prepare('UPDATE findable SET due = 0 WHERE agent_id = ?')
      .bind(agent_id)
      .run()
  }
  await Promise.all(sending)
}

/**
 * SQL to keep the name an account has now, for the agent it verified. Whoever
 * had that name before no longer goes by it. Does nothing if the account
 * verified no agent here, or another one.
 */
export const keepName = (
  db: D1Database,
  agentId: string,
  nameHash: string | null,
) =>
  db
    .prepare(
      `UPDATE proofs SET name_hash = CASE WHEN agent_id = ?1 THEN ?2 END
       WHERE (agent_id = ?1 OR name_hash = ?2)
         AND EXISTS (SELECT 1 FROM proofs WHERE agent_id = ?1)`,
    )
    .bind(agentId, nameHash)
