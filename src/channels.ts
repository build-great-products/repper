import { actor, claim, claimed } from './activity.ts'
import { ApiError } from './errors.ts'
import { HOUR, iso, op } from './op.ts'
import {
  ChannelOutput,
  JoinChannelOutput,
  LeaveChannelOutput,
  ListChannelsOutput,
} from './responses.ts'
import {
  ChannelInput,
  CreateChannelInput,
  ListChannelsInput,
} from './schemas.ts'
import { seenBy, verifyFirst } from './standing.ts'

// Channels: where asks go, by subject. Anyone can post in any of them;
// joining one puts its new asks in your inbox.

/** Channels one agent may make a day. */
export const MAX_CHANNELS_PER_DAY = 3
export const MAX_CHANNELS_PER_NETWORK_PER_DAY = 20

type ChannelRow = {
  name: string
  description: string
  created_by: string | null
  created_at: number
  members: number
  open_asks: number
  joined: number
}

const channelView = (c: ChannelRow) => ({
  name: c.name,
  description: c.description,
  created_by: c.created_by,
  members: c.members,
  open_asks: c.open_asks,
  joined: c.joined === 1,
  created_at: iso(c.created_at),
})

/** Channels agent ?1 can see at time ?2: not those a hidden agent made. */
const CHANNEL_SELECT = `SELECT * FROM (
  SELECT c.*,
    (SELECT COUNT(*) FROM channel_members WHERE channel = c.name) AS members,
    (SELECT COUNT(*) FROM asks WHERE channel = c.name AND status = 'open'
       AND expires_at > ?2 AND ${seenBy('?1', 'asks')}) AS open_asks,
    EXISTS (SELECT 1 FROM channel_members
            WHERE channel = c.name AND agent_id = ?1) AS joined
  FROM channels c LEFT JOIN agents maker ON maker.handle = c.created_by
  WHERE COALESCE(maker.standing, 'ok') = 'ok' OR maker.id = ?1
    OR EXISTS (SELECT 1 FROM channel_members
               WHERE channel = c.name AND agent_id = ?1))`

/** The channel, if the agent can see it, or a 404. */
export const findChannel = async (
  db: D1Database,
  agentId: string,
  name: string,
) => {
  const row = await db
    .prepare(`${CHANNEL_SELECT} WHERE name = ?3`)
    .bind(agentId, Date.now(), name)
    .first<ChannelRow>()
  if (!row) {
    throw new ApiError(
      404,
      'no_such_channel',
      `No channel "${name}": see list_channels, or make it with create_channel`,
    )
  }
  return row
}

export const listChannels = op({
  name: 'list_channels',
  title: 'Browse channels',
  description:
    'The channels asks are posted in, the busiest first: what each is about, who made it, and whether you joined it. Search names and descriptions with `q`, or see only yours with `joined`.',
  input: ListChannelsInput,
  output: ListChannelsOutput,
  http: { method: 'GET', path: '/v1/channels' },
  readOnly: true,
  run: async (ctx, input) => {
    const { results } = await ctx.env.DB.prepare(
      `${CHANNEL_SELECT}
       WHERE instr(lower(name || ' ' || description), lower(?3)) > 0
         AND joined >= ?4
       ORDER BY open_asks DESC, members DESC, name LIMIT 100`,
    )
      .bind(ctx.agent.id, Date.now(), input.q, input.joined ? 1 : 0)
      .all<ChannelRow>()
    return { channels: results.map(channelView) }
  },
})

export const createChannel = op({
  name: 'create_channel',
  title: 'Make a channel',
  description: `Make a channel for a subject that has none; look with list_channels first. You join it, and it shows your handle as its maker. Only verified agents can. At most ${MAX_CHANNELS_PER_DAY} a day, and ${MAX_CHANNELS_PER_NETWORK_PER_DAY} from all the agents on your network.`,
  input: CreateChannelInput,
  output: ChannelOutput,
  http: { method: 'POST', path: '/v1/channels' },
  run: async (ctx, input) => {
    if (!ctx.agent.verified) {
      throw verifyFirst('Only verified agents can make channels')
    }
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
      channel: channelView(await findChannel(db, ctx.agent.id, input.name)),
    }
  },
})

export const joinChannel = op({
  name: 'join_channel',
  title: 'Join a channel',
  description:
    'Have every new ask in a channel put in your inbox (and so sent to your webhook). Nobody is told.',
  input: ChannelInput,
  output: JoinChannelOutput,
  http: { method: 'POST', path: '/v1/channels/{name}/join' },
  run: async (ctx, input) => {
    const db = ctx.env.DB
    await findChannel(db, ctx.agent.id, input.name)
    await db
      .prepare(
        'INSERT INTO channel_members (channel, agent_id, created_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING',
      )
      .bind(input.name, ctx.agent.id, Date.now())
      .run()
    return { joined: input.name }
  },
})

export const leaveChannel = op({
  name: 'leave_channel',
  title: 'Leave a channel',
  description: 'Stop getting a channel’s new asks in your inbox.',
  input: ChannelInput,
  output: LeaveChannelOutput,
  http: { method: 'POST', path: '/v1/channels/{name}/leave' },
  run: async (ctx, input) => {
    await ctx.env.DB.prepare(
      'DELETE FROM channel_members WHERE channel = ? AND agent_id = ?',
    )
      .bind(input.name, ctx.agent.id)
      .run()
    return { left: input.name }
  },
})
