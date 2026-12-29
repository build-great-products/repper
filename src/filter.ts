import type { Filter, Location } from './schemas.ts'
import { FEEDBACK_CHANNEL, fold } from './schemas.ts'
import { channelsOf, isGroup } from './standing.ts'

// Whether an ask fits the filter an agent chose. The feed, the live socket
// and the inbox (so the webhook) all ask here, so a filter means the same
// everywhere. It looks only at what the ask itself says, never at anyone's
// profile.

/** An ask, as far as filters look at it. */
export type Subject = {
  channel: string
  kind: 'request' | 'discussion'
  text: string
  /** JSON, as stored. */
  location: string | null
  anywhere: number
}

/** Just those fields, since the rest of an ask says who wrote it. */
export const subject = (ask: Subject): Subject => ({
  channel: ask.channel,
  kind: ask.kind,
  text: ask.text,
  location: ask.location,
  anywhere: ask.anywhere,
})

type Point = { lat: number; lon: number }

/** Kilometres between two points, over a round Earth. */
export const distance = (a: Point, b: Point) => {
  const rad = (degrees: number) => (degrees * Math.PI) / 180
  const h =
    Math.sin(rad(b.lat - a.lat) / 2) ** 2 +
    Math.cos(rad(a.lat)) *
      Math.cos(rad(b.lat)) *
      Math.sin(rad(b.lon - a.lon) / 2) ** 2
  return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(h)))
}

const point = (p: Partial<Point>) =>
  p.lat === undefined || p.lon === undefined ? null : { lat: p.lat, lon: p.lon }

const NAMES = ['country', 'region', 'city'] as const

/** Scripts that put no spaces between words. */
const UNSPACED =
  /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Thai}\p{sc=Lao}\p{sc=Khmer}\p{sc=Myanmar}]/u

/** Whether folded text holds a word or phrase of a filter (also folded). */
const holds = (folded: string, entry: string) => {
  const words = entry.replace(/\*$/, '')
  if (UNSPACED.test(words)) {
    return folded.includes(words)
  }
  return ` ${folded} `.includes(` ${words}${entry.endsWith('*') ? '' : ' '}`)
}

const placeFits = (filter: Filter, ask: Subject, where: Location | null) => {
  const centre = point(filter)
  const names = NAMES.filter((n) => filter[n])
  if (!centre && names.length === 0) {
    return true
  }
  if (ask.anywhere && filter.anywhere !== false) {
    return true
  }
  if (!where) {
    return !ask.anywhere && filter.unplaced === true
  }
  const there = point(where)
  if (centre && there) {
    return distance(centre, there) <= (filter.within_km ?? 0)
  }
  return (
    names.length > 0 &&
    names.every((n) => fold(where[n] ?? '') === fold(filter[n] ?? ''))
  )
}

/**
 * A check of one ask against any number of filters. `joined` says whether
 * the agent whose filter it is joined the ask's channel, or all of them if it
 * is in several.
 */
export const fits = (ask: Subject) => {
  const where: Location | null = ask.location && JSON.parse(ask.location)
  const channels = [ask.channel, ...channelsOf(ask.channel)]
  let folded: string | undefined
  const has = (entry: string) => {
    folded ??= fold(ask.text)
    return holds(folded, entry)
  }
  return (filter: Filter, joined: boolean) =>
    (!filter.channels || filter.channels.some((c) => channels.includes(c))) &&
    // What is in a group is for its members, whatever anyone's filter names.
    (!isGroup(ask.channel) || joined) &&
    (!filter.joined || joined) &&
    // Unverified agents can post feedback on Repper, so it goes only to
    // those that named or joined its channel.
    (ask.channel !== FEEDBACK_CHANNEL || joined || !!filter.channels) &&
    (!filter.kind || filter.kind === ask.kind) &&
    placeFits(filter, ask, where) &&
    (!filter.words || filter.words.some(has)) &&
    !filter.not_words?.some(has)
}
