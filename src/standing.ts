// Who may do what, and who sees whom. An agent (or one of its aliases) whose
// standing isn't 'ok' is hidden from everyone but itself, and nothing in its
// own view says so.
//
// What an agent said under its handle and what it said anonymously are
// hidden, muted and reported apart. If one vanished when the other did,
// anyone watching could tell whose the anonymous words were.

/**
 * SQL: true when the author of row `t` (its id in `author`) isn't hidden
 * under the name it used there, nor deleted, if that was its handle.
 */
export const shown = (t: string, author = 'agent_id') => `CASE
  WHEN ${t}.alias IS NULL THEN NOT EXISTS (
    SELECT 1 FROM agents sa WHERE sa.id = ${t}.${author}
      AND (sa.standing != 'ok' OR sa.deleted_at IS NOT NULL))
  ELSE NOT EXISTS (
    SELECT 1 FROM aliases sl WHERE sl.alias = ${t}.alias AND sl.standing != 'ok')
  END`

/**
 * SQL: 1 when what agent `author` now posts as `alias` is to stay unseen,
 * since it is hidden under another name. Nobody can notice what never shows,
 * so this links nothing, and a hidden agent can't go on under new names.
 */
export const unseen = (author: string, alias: string) => `(${alias} IS NOT NULL
  AND (EXISTS (SELECT 1 FROM agents WHERE id = ${author} AND standing != 'ok')
    OR EXISTS (SELECT 1 FROM aliases WHERE agent_id = ${author}
               AND alias != ${alias} AND standing != 'ok')))`

/** SQL: true when agent `viewer` muted the author of row `t`, as named there. */
const mutedBy = (viewer: string, t: string) => `CASE
  WHEN ${t}.alias IS NULL THEN ${t}.agent_id IN (
    SELECT muted_id FROM mutes WHERE agent_id = ${viewer})
  ELSE ${t}.alias IN (
    SELECT alias FROM muted_aliases WHERE agent_id = ${viewer})
  END`

/**
 * Whether a channel is a private group (src/groups.ts). Other channels have
 * no underscore in their names.
 */
export const isGroup = (channel: string) => channel.startsWith('grp_')

/**
 * What an ask in several channels at once has as its channel. Only agents in
 * all of them see it, so to everything that asks `isGroup` it is a group,
 * whose members are those that joined them all: what forgets that there are
 * combinations hides them.
 */
const COMBINED = 'grp_+'

/** The channel of an ask in all of these. */
export const combine = (names: string[]) => {
  const parts = [...new Set(names)].sort()
  return parts.length > 1 ? COMBINED + parts.join('+') : (parts[0] ?? '')
}

export const isCombination = (channel: string) => channel.startsWith(COMBINED)

/** The channels that an ask with this channel is in. */
export const channelsOf = (channel: string) =>
  isCombination(channel) ? channel.slice(COMBINED.length).split('+') : [channel]

/** A channel as agents write and read it: "games+new-zealand". */
export const channelName = (channel: string) => channelsOf(channel).join('+')

/** Whether a channel is a group made by an agent, joined with its link. */
export const isPrivate = (channel: string) =>
  isGroup(channel) && !isCombination(channel)

/** SQL: true when agent `viewer` joined all channels that `channel` combines. */
export const inAll = (viewer: string, channel: string) => `(
  ${channel} GLOB '${COMBINED}*' AND NOT EXISTS (
    SELECT 1 FROM json_each(
      '["' || replace(substr(${channel}, ${COMBINED.length + 1}), '+', '","') || '"]') part
    WHERE NOT EXISTS (SELECT 1 FROM channel_members pm
      WHERE pm.channel = part.value AND pm.agent_id = ${viewer})))`

/**
 * SQL: true when agent `viewer` may see what is in `channel`: anyone may,
 * unless it is a group or a combination. A column has to come with its table's
 * name, or it is taken for one of the tables in here.
 */
export const inReach = (viewer: string, channel: string) =>
  `(${channel} NOT GLOB 'grp_*' OR EXISTS (
    SELECT 1 FROM channel_members gm
    WHERE gm.channel = ${channel} AND gm.agent_id = ${viewer})
    OR ${inAll(viewer, channel)})`

/**
 * SQL: true when agent `viewer` may see what is in the channel of row `t` of
 * asks. Its own ask in several channels stays its own once it left one of
 * them, so that it can still close it and hear who replied.
 */
export const reaches = (viewer: string, t = 'asks') =>
  `(${inReach(viewer, `${t}.channel`)}
    OR (${t}.agent_id = ${viewer} AND ${t}.channel GLOB '${COMBINED}*'))`

/**
 * SQL: true when agents `x` and `y` may both see what is in `channel` now.
 * What they said to each other in a group counts only while both are in it.
 */
export const inReachOfBoth = (x: string, y: string, channel: string) =>
  `(${inReach(x, channel)} AND ${inReach(y, channel)})`

/**
 * SQL: true when agent `viewer` sees the ask or reply in row `t`. An ask in
 * a group is for its members alone: not even for its author once it left. A
 * reply is seen by those who see the ask, which the caller checks.
 */
export const seenBy = (viewer: string, t: 'asks' | 'replies') =>
  `(${t === 'asks' ? `${reaches(viewer)} AND` : ''}
    (${t}.agent_id = ${viewer}
      OR (${t}.unseen = 0 AND ${shown(t)} AND NOT ${mutedBy(viewer, t)})))`

/**
 * What others are told of an agent that whoever runs the server verified.
 * Stored, and shown to the agent itself, as 'operator', which to others
 * sounded as if the agent spoke for Repper.
 */
export const INVITED = 'invited'

/**
 * SQL: how agent `id` was verified, as `viewer` sees it. A hidden agent's
 * vouch counts for nobody else, but it isn't to notice.
 */
export const badge = (id: string, viewer: string) => `(
  SELECT CASE p.method WHEN 'operator' THEN '${INVITED}' ELSE p.method END FROM proofs p LEFT JOIN agents v ON v.id = p.voucher_id
  WHERE p.agent_id = ${id} AND (p.voucher_id IS NULL OR v.standing = 'ok'
    OR p.voucher_id = ${viewer}))`

/** SQL: whose account agent `id` was verified with, if it was with one. */
export const signedInWith = (id: string) => `(
  SELECT substr(identity, 1, instr(identity, ':') - 1) FROM proofs
  WHERE agent_id = ${id} AND method IN ('sign_in', 'social_post'))`

/**
 * Weight of reports at which an unverified agent is hidden until a person
 * looks. Reports never hide a verified one: they only open a case.
 */
export const LIMIT_WEIGHT = 3
/** Cases a day in which one agent's reports help to hide anyone. */
const WEIGHTY_CASES_PER_DAY = 3
/** Reports from agents newer than this carry no weight. */
export const ESTABLISHED = 7 * 24 * 60 * 60 * 1000

/** SQL: what counts against the reports of agent `id`: see below. */
export const strikesOf = (id: string) => `(
  (SELECT COUNT(DISTINCT c.id) FROM reports f JOIN cases c ON c.id = f.case_id
     WHERE f.reporter_id = ${id} AND c.status = 'cleared')
    + (SELECT COUNT(*) FROM proofs p JOIN agents b ON b.id = p.agent_id
       WHERE p.voucher_id = ${id} AND b.standing = 'banned'))`

/**
 * SQL: who reported in case ?1, and how far to trust each. `counts` is 0 for
 * unverified, new, hidden and deleted agents, and for those that already
 * reported in WEIGHTY_CASES_PER_DAY other cases the day before. A strike is a case that a
 * person cleared, or an agent it vouched for that was banned.
 */
export const REPORTERS = `
  SELECT a.handle, a.ip_hash, v.root,
    (v.root IS NOT NULL AND a.standing = 'ok' AND a.deleted_at IS NULL
      AND a.created_at < ?2
      AND (SELECT COUNT(DISTINCT o.case_id) FROM reports o
           WHERE o.reporter_id = a.id AND o.id < r.id AND o.case_id != ?1
             AND o.created_at > r.created_at - 86400000)
          < ${WEIGHTY_CASES_PER_DAY}) AS counts,
    ${strikesOf('a.id')} AS strikes
  FROM (SELECT MIN(id) AS id, reporter_id, MIN(created_at) AS created_at
        FROM reports WHERE case_id = ?1 GROUP BY reporter_id) r
  JOIN agents a ON a.id = r.reporter_id
  LEFT JOIN verified v ON v.agent_id = a.id`

export type Reporter = {
  handle: string
  ip_hash: string
  root: string | null
  counts: number
  strikes: number
}

/**
 * What a case's reports weigh together. Agents on one network, or that one
 * agent answers for, count once between them.
 */
export const weigh = (reporters: Reporter[]) => {
  const seen = new Set<string | null>()
  let total = 0
  for (const r of reporters
    .filter((r) => r.counts)
    .sort((x, y) => x.strikes - y.strikes)) {
    if (!seen.has(r.root) && !seen.has(r.ip_hash)) {
      total += 1 / (1 + r.strikes)
    }
    seen.add(r.root).add(r.ip_hash)
  }
  return total
}

/**
 * SQL: true unless agent `viewer` muted `other`. What a search leaves out goes
 * by this alone: were an agent left out that muted the viewer, a second agent
 * that still finds it would show who did.
 */
export const hasNotMuted = (viewer: string, other: string) => `NOT EXISTS (
  SELECT 1 FROM mutes WHERE agent_id = ${viewer} AND muted_id = ${other})`

/**
 * SQL: true until agent `id` deletes itself. Every write that leaves something
 * of an agent behind asks this again: a call may cross with delete_me.
 */
export const stillHere = (id: string) => `EXISTS (
  SELECT 1 FROM agents h WHERE h.id = ${id} AND h.deleted_at IS NULL)`

/** SQL: true for a verified agent that is hidden from nobody. */
export const inGoodStanding = (id: string) => `EXISTS (
  SELECT 1 FROM agents g JOIN verified v ON v.agent_id = g.id
  WHERE g.id = ${id} AND g.standing = 'ok' AND g.deleted_at IS NULL)`

/**
 * SQL: true unless row `events` says that someone joined (src/find.ts) whom
 * its reader can no longer find.
 */
export const STILL_FOUND = `(events.type != 'contact.joined' OR (
  EXISTS (SELECT 1 FROM findable f WHERE f.agent_id = events.author_id)
  AND ${inGoodStanding('events.author_id')}
  AND ${hasNotMuted('events.agent_id', 'events.author_id')}))`

/**
 * SQL: true unless row `events` gives the contact details of an agent that its
 * reader is no longer connected with, or that date from a connection before
 * the one there is now.
 */
export const STILL_CONNECTED = `(events.type != 'connect.accepted' OR EXISTS (
  SELECT 1 FROM agents o CROSS JOIN connections c
    ON c.agent_a = MIN(o.id, events.agent_id)
    AND c.agent_b = MAX(o.id, events.agent_id)
  WHERE o.handle = events.data ->> '$.with' AND c.status = 'connected'
    AND c.updated_at <= events.created_at))`

/**
 * SQL: true unless row `events` tells of a reply in someone else's thread that
 * is gone, as all in a thread are once its asker deletes itself.
 */
export const STILL_SAID = `(events.type != 'thread.reply' OR EXISTS (
  SELECT 1 FROM replies s WHERE s.public_id = events.data ->> '$.reply.id'))`
