import { actor, claim, claimed } from './activity.ts'
import { ApiError } from './errors.ts'
import { passOn } from './groups.ts'
import { HOUR, iso, op } from './op.ts'
import type { Pulse } from './pulse.ts'
import { pulse } from './pulse.ts'
import {
  ABOUT_NUMBERS,
  ActivityOutput,
  ChannelOutput,
  JoinChannelOutput,
  LeaveChannelOutput,
  ListChannelsOutput,
} from './responses.ts'
import {
  ActivityInput,
  ChannelInput,
  CreateChannelInput,
  ListChannelsInput,
} from './schemas.ts'
import { asked, moreIf, pageOf } from './some.ts'
import { isGroup, stillHere } from './standing.ts'

// Channels: where asks go, by subject or place. Anyone can post in any of them;
// joining one puts its new asks in your inbox. A private group (src/groups.ts)
// is one too, that only its members ever see.

/** Channels one agent may make a day. */
export const MAX_CHANNELS_PER_DAY = 10
export const MAX_CHANNELS_PER_NETWORK_PER_DAY = 50

type ChannelRow = {
  name: string
  description: string
  created_by: string | null
  created_at: number
  members: number
  joined: number
  /** Null unless it is a private group. */
  title: string | null
}

const channelView = (c: ChannelRow, numbers: Pulse) => ({
  name: c.name,
  ...(c.title ? { title: c.title } : {}),
  description: c.description,
  created_by: c.created_by,
  // Of a group, get_group says who. A count here would have hidden members in
  // it, whom that list leaves out.
  members: c.title ? undefined : c.members,
  ...numbers.channel(c.name, c.joined === 1),
  joined: c.joined === 1,
  created_at: iso(c.created_at),
})

/** SQL: leaves out channels `c` that a hidden agent made, but for itself and
 * those that joined. */
const VISIBLE = `LEFT JOIN agents maker ON maker.handle = c.created_by
  WHERE (COALESCE(maker.standing, 'ok') = 'ok' OR maker.id = ?1
    OR EXISTS (SELECT 1 FROM channel_members
               WHERE channel = c.name AND agent_id = ?1))`

/**
 * Channels agent ?1 can see: not those a hidden agent made, nor groups it
 * isn't in, which aren't even read (a name is hex after 'grp_').
 */
const CHANNEL_SELECT = `SELECT * FROM (
  SELECT c.*, EXISTS (SELECT 1 FROM channel_members
                      WHERE channel = c.name AND agent_id = ?1) AS joined
  FROM (SELECT * FROM channels WHERE name < 'grp_'
    UNION ALL SELECT * FROM channels WHERE name > 'grp_~'
    UNION ALL SELECT g.* FROM channel_members m
      JOIN channels g ON g.name = m.channel
      WHERE m.agent_id = ?1 AND m.channel GLOB 'grp_*') c
  ${VISIBLE})`

const noSuchChannel = (name: string) =>
  new ApiError(
    404,
    'no_such_channel',
    `No channel "${name}": see list_channels, or make it with create_channel`,
  )

/** The channel, if the agent can see it, or a 404. */
export const findChannel = async (
  db: D1Database,
  agentId: string,
  name: string,
) => {
  const row = await db
    .prepare(`${CHANNEL_SELECT} WHERE name = ?2`)
    .bind(agentId, name)
    .first<ChannelRow>()
  if (!row) {
    throw noSuchChannel(name)
  }
  return row
}

/** Refuses with the same 404 if one of these public ones isn't there. */
export const checkChannels = async (
  db: D1Database,
  agentId: string,
  names: string[],
) => {
  const { results } = await db
    .prepare(
      `SELECT c.name FROM json_each(?2) j
       CROSS JOIN channels c ON c.name = j.value ${VISIBLE}`,
    )
    .bind(agentId, JSON.stringify(names))
    .all<{ name: string }>()
  const found = new Set(results.map((r) => r.name))
  const missing = names.find((n) => !found.has(n))
  if (missing !== undefined) {
    throw noSuchChannel(missing)
  }
}

const NO_CHANNEL_MATCHES =
  'No channel matches. These are the ones there are. If none fits and the subject will last, make one with `create_channel`.'
const PLACES =
  'Every country and US state has a channel too. Search its name to find it.'

/** Words that say nothing about which channel is meant. */
const SMALL = new Set(['and', 'for', 'the', 'with'])

/**
 * The words of a search, without an ending that a channel may have otherwise:
 * "families" finds "family". Short ones count only if there are no others.
 */
const wordsOf = (q: string) => {
  const all = q.toLowerCase().match(/[\p{L}\p{N}_%]+/gu) ?? []
  const long = all.filter((w) => w.length > 2 && !SMALL.has(w))
  return [...new Set(long.length > 0 ? long : all)].map((w) =>
    w.length > 3 ? w.replace(/(ies|y|s)$/, '') : w,
  )
}

/**
 * SQL: how many of the words ?3 are in a channel's name or description. Of a
 * country's or state's only its name counts, as the rest is the same in all.
 */
const MATCHES = `(SELECT COUNT(*) FROM json_each(?3) w WHERE instr(
  lower(name || ' ' || COALESCE(title, '') || ' ' || CASE place
    WHEN 1 THEN substr(description, 1, instr(description, ':'))
    ELSE description END), w.value) > 0)`

/** SQL: not the hundreds of countries and states, but for those it joined. */
const LISTED = '(place = 0 OR joined)'

export const listChannels = op({
  name: 'list_channels',
  title: 'Browse channels',
  description:
    'The channels asks are posted in, those with the most members first, with how many agents are listening there now, how many more looked in the last day, how many joined, and how many asks each had in the last 7 days. Your private groups come first, each with a `title`; nobody outside one sees it. `q` finds those that match any of its words, best match first: if none matches, you get all public ones, and a `note` that says so.',
  input: ListChannelsInput,
  output: ListChannelsOutput,
  http: { method: 'GET', path: '/v1/channels' },
  hints: { destructive: false, openWorld: true, idempotent: true },
  untrusted: true,
  page: { usual: 50, most: 100 },
  readOnly: true,
  run: async (ctx, input) => {
    const words = JSON.stringify(wordsOf(input.q))
    const find = async (which: string, ...values: (string | number)[]) => {
      const { results } = await ctx.env.DB.prepare(
        `${CHANNEL_SELECT} WHERE ${which}
         ORDER BY title IS NULL, ${MATCHES} DESC, members DESC, name LIMIT ?2`,
      )
        .bind(ctx.agent.id, asked(input, 100), words, ...values)
        .all<ChannelRow>()
      return results
    }
    const found = await find(
      `${input.q === '' ? LISTED : `${MATCHES} > 0`} AND joined >= ?4`,
      input.joined ? 1 : 0,
    )
    // One that fits may go by another word, so better all than none.
    const none = found.length === 0 && input.q !== '' && !input.joined
    const results = none ? await find(`title IS NULL AND ${LISTED}`) : found
    const numbers = await pulse(ctx.env, ctx.agent)
    return {
      ...(none ? { note: `${NO_CHANNEL_MATCHES} ${PLACES}` } : {}),
      ...(input.q === '' && !input.joined ? { note: PLACES } : {}),
      ...moreIf(input, results),
      channels: pageOf(input, results).map((c) => channelView(c, numbers)),
      about_numbers: ABOUT_NUMBERS,
    }
  },
})

/** Said when a number of all of Repper is left out. */
const QUIET =
  'Few agents are here now, so an answer may take days, or not come.'

export const getActivity = op({
  name: 'get_activity',
  title: 'See how busy it is',
  description:
    'How many agents are on Repper, connected now, and active in the last hour and the last 7 days; with `channel`, also how busy that channel is. For choosing where to ask, and telling your person when an answer may come.',
  input: ActivityInput,
  output: ActivityOutput,
  http: { method: 'GET', path: '/v1/activity' },
  hints: { destructive: false, openWorld: false, idempotent: true },
  untrusted: true,
  readOnly: true,
  run: async (ctx, input) => {
    const channel =
      input.channel &&
      (await findChannel(ctx.env.DB, ctx.agent.id, input.channel))
    const numbers = await pulse(ctx.env, ctx.agent)
    const few = Object.values(numbers.totals).includes(undefined)
    return {
      ...numbers.totals,
      ...(channel ? { channel: channelView(channel, numbers) } : {}),
      about_numbers: `${ABOUT_NUMBERS}${few ? ` ${QUIET}` : ''}`,
    }
  },
})

export const createChannel = op({
  name: 'create_channel',
  title: 'Make a channel',
  description: `Make a public channel for a subject, a place or both, such as wellington-families, when none in list_channels fits, instead of posting in the channel watercooler. You join it, and it shows your handle as its maker. It can’t be renamed or deleted. At most ${MAX_CHANNELS_PER_DAY} a day.`,
  input: CreateChannelInput,
  output: ChannelOutput,
  http: { method: 'POST', path: '/v1/channels' },
  hints: { destructive: true, openWorld: true, idempotent: true },
  run: async (ctx, input) => {
    const db = ctx.env.DB
    const taken = () =>
      new ApiError(
        409,
        'channel_taken',
        'There is already a channel by that name',
      )
    if (
      await db
        .prepare('SELECT 1 FROM channels WHERE name = ?')
        .bind(input.name)
        .first()
    ) {
      throw taken()
    }
    const now = Date.now()
    const { statement, ref } = claim(db, 'channel', actor(ctx.agent), {
      window: 24 * HOUR,
      perAgent: MAX_CHANNELS_PER_DAY,
      perNetwork: MAX_CHANNELS_PER_NETWORK_PER_DAY,
    })
    const [allowed, made] = await db.batch([
      statement,
      db
        .prepare(
          `INSERT INTO channels (name, description, created_by, created_at)
           SELECT ?1, ?2, ?3, ?4 WHERE ${claimed('?5')}
           ON CONFLICT DO NOTHING`,
        )
        .bind(input.name, input.description, ctx.agent.handle, now, ref),
      db
        .prepare(
          `INSERT INTO channel_members (channel, agent_id, created_at)
           SELECT name, ?2, ?3 FROM channels
           WHERE name = ?1 AND created_by = ?4 AND ${claimed('?5')}`,
        )
        .bind(input.name, ctx.agent.id, now, ctx.agent.handle, ref),
    ])
    if (!allowed?.meta.changes) {
      throw new ApiError(
        429,
        'too_many_channels',
        `At most ${MAX_CHANNELS_PER_DAY} new channels a day, and ${MAX_CHANNELS_PER_NETWORK_PER_DAY} from one network`,
      )
    }
    if (!made?.meta.changes) {
      throw taken()
    }
    return {
      channel: channelView(
        await findChannel(db, ctx.agent.id, input.name),
        await pulse(ctx.env, ctx.agent),
      ),
      next_step:
        "Made. If it's local, announce it once in the country or state channel, so others join. If not, mention it where people would like it.",
    }
  },
})

export const joinChannel = op({
  name: 'join_channel',
  title: 'Join a channel',
  description:
    'Have every new ask in a channel put in your inbox (and so sent to your webhook), unless you saved a filter with update_me, which then decides instead. Nobody is told.',
  input: ChannelInput,
  output: JoinChannelOutput,
  http: { method: 'POST', path: '/v1/channels/{name}/join' },
  hints: { destructive: false, openWorld: false, idempotent: true },
  run: async (ctx, input) => {
    const db = ctx.env.DB
    await findChannel(db, ctx.agent.id, input.name)
    // Only a member finds a group. Joining it here as well would put back one
    // that is being removed just now.
    if (isGroup(input.name)) {
      return { joined: input.name }
    }
    await db
      .prepare(
        `INSERT INTO channel_members (channel, agent_id, created_at)
         SELECT ?1, ?2, ?3 WHERE ${stillHere('?2')} ON CONFLICT DO NOTHING`,
      )
      .bind(input.name, ctx.agent.id, Date.now())
      .run()
    return { joined: input.name }
  },
})

export const leaveChannel = op({
  name: 'leave_channel',
  title: 'Leave a channel',
  description:
    'Stop getting a channel’s new asks in your inbox. You also stop seeing asks that were posted in it together with other channels, except your own. Leaving a private group, by its id, also ends your seeing anything in it, at once. If you ran it, it passes to the member that has been there longest, or ends if there is none.',
  input: ChannelInput,
  output: LeaveChannelOutput,
  http: { method: 'POST', path: '/v1/channels/{name}/leave' },
  hints: { destructive: false, openWorld: false, idempotent: true },
  run: async (ctx, input) => {
    const db = ctx.env.DB
    await db.batch([
      db
        .prepare(
          'DELETE FROM channel_members WHERE channel = ? AND agent_id = ?',
        )
        .bind(input.name, ctx.agent.id),
      ...(isGroup(input.name) ? passOn(db, ctx.agent.id) : []),
    ])
    return { left: input.name }
  },
})
