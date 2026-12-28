import { spend } from './activity.ts'
import { newId } from './db.ts'
import { ApiError } from './errors.ts'
import type { AgentCtx } from './op.ts'
import { HOUR } from './op.ts'
import { BadPhoto, cleaned } from './photos.ts'
import { SAY } from './say.ts'
import { withoutHidden } from './schemas.ts'
import { stillHere, strikesOf } from './standing.ts'
import type { Storage } from './storage.ts'
import { StorageError, storageOf } from './storage.ts'

// Files that go with an ask, a reply or a private message. An agent uploads one
// first and gets an id (src/file-ops.ts), which it then names in what it posts.
//
// The bytes are in R2 (src/storage.ts), under the file's id, and the rest is a row in `files`. The
// row is stored before the bytes and erased after them. So if a step fails, or
// the Worker ends halfway, there may be a row without bytes, which the hourly
// tidying erases, but never bytes that nothing knows of.
//
// `expires_at` alone says how long a file lasts: an hour until it is posted,
// then as long as the ask that it is with, or KEEP_IN_MESSAGES. Closing or
// deleting what it is with sets it to 0, by triggers (migrations/0024_files.sql),
// so nobody gets the file from that moment on.
//
// Where no storage is set up there is no trace of any of this.

const MB = 1_000_000

/** Bytes of one file. */
export const MAX_FILE = 10 * MB
/** Files that one agent may upload a day (UTC), and their bytes. */
export const MAX_FILES_PER_DAY = 20
export const MAX_BYTES_PER_DAY = 40 * MB
/** For all on one network. */
export const MAX_FILES_PER_NETWORK_PER_DAY = 100
export const MAX_BYTES_PER_NETWORK_PER_DAY = 200 * MB
/** For everyone: so it takes a crowd eight days to fill what there is. */
export const MAX_FILES_PER_DAY_IN_ALL = 1000
export const MAX_BYTES_PER_DAY_IN_ALL = 1000 * MB
/** Bytes of one agent's files that are here at once. */
export const MAX_BYTES_KEPT = 100 * MB
/** And of everyone's. R2 is free up to 10 GB. */
export const MAX_BYTES_IN_ALL = 8000 * MB

/** How long a file waits for what it goes with. */
export const KEEP_UNUSED = HOUR
/** How long one in a private message lasts: the message itself has no end. */
export const KEEP_IN_MESSAGES = 30 * 24 * HOUR
/**
 * How long a reported one stays, for the person who decides, though what it was
 * with is over: or closing the ask would be a way out. Nobody else gets it then.
 */
export const KEEP_REPORTED = 14 * 24 * HOUR

export const filesOn = (env: Env) => storageOf(env) !== null

export const filesOff = () => new ApiError(403, 'files_off', SAY.off)

export const noSuchFile = () => new ApiError(404, 'not_found', 'No such file')

// What others see of a file.

export type FileView = { id: string; name: string; type: string; size: number }

/** SQL: file `f` can still be had, by agent `viewer` as well if it is reported. */
export const lasts = (viewer: string) =>
  `(f.stored = 1 AND f.expires_at > unixepoch('subsec') * 1000
    AND (f.held != 1 OR f.agent_id = ${viewer}))`

/** SQL: the files `f` that `which` finds, as JSON, as agent `viewer` sees them. */
export const filesWhere = (which: string, viewer: string) => `(
  SELECT json_group_array(json_object('id', f.id, 'name', f.name,
    'type', f.type, 'size', f.size) ORDER BY f.place)
  FROM files f WHERE ${which} AND ${lasts(viewer)})`

/** SQL: which files `f` go with the ask, reply or message of this id. */
export const ofAsk = (id: string) => `f.ask_id = ${id} AND f.reply_id IS NULL`
export const ofReply = (id: string) => `f.reply_id = ${id}`
export const ofMessage = (id: string) => `f.message_id = ${id}`

/** The fields that say so on what they are with: none without any. */
export const withFiles = (files: FileView[]) =>
  files.length > 0
    ? {
        files: files.map(({ id, name, type, size }) => ({
          id,
          name,
          type,
          size,
        })),
        files_warning: SAY.files_warning,
      }
    : {}

/** The same from what `filesWhere` gave. */
export const filesIn = (json: string | null | undefined) =>
  withFiles(json ? (JSON.parse(json) as FileView[]) : [])

/** What of an inbox event's data the files are with. */
const PARTS: Record<string, string> = {
  'ask.posted': 'ask',
  'ask.reply': 'reply',
  'thread.reply': 'reply',
  message: 'message',
}

/** SQL: the files of what row `events` tells of, as its reader sees them now. */
export const EVENT_FILES = `CASE
  WHEN events.type = 'ask.posted'
    THEN ${filesWhere(ofAsk("(events.data ->> '$.ask.id')"), 'events.agent_id')}
  WHEN events.type IN ('ask.reply', 'thread.reply')
    THEN ${filesWhere(ofReply("(events.data ->> '$.reply.id')"), 'events.agent_id')}
  WHEN events.type = 'message'
    THEN ${filesWhere(ofMessage("(events.data ->> '$.message.id')"), 'events.agent_id')}
  END AS files`

/**
 * An inbox event's data with these files in it, or with none. What is stored has
 * none: they are looked up when it is read, as one may be gone or reported.
 */
export const eventWithFiles = (
  type: string,
  data: Record<string, unknown>,
  json: string | null,
) => {
  const part = PARTS[type]
  if (!part) {
    return data
  }
  const { files, files_warning, ...rest } = data[part] as Record<
    string,
    unknown
  >
  return { ...data, [part]: { ...rest, ...filesIn(json) } }
}

// Putting files with what is posted.

type Picked = FileView & { bare: number }

/** SQL: file `f` is agent `agent`'s, and with nothing yet. */
const isFree = (f: string, agent: string, now: string) =>
  `(${f}.agent_id = ${agent} AND ${f}.stored = 1 AND ${f}.expires_at > ${now}
    AND ${f}.ask_id IS NULL AND ${f}.message_id IS NULL)`

/**
 * SQL: true if all the files in the JSON list `ids` are. For the insert of what
 * they go with, so that they can't be used twice, nor something go without.
 */
export const allFree = (ids: string, agent: string, now: string) =>
  `NOT EXISTS (SELECT 1 FROM json_each(${ids}) j
    LEFT JOIN files w ON w.id = j.value
    WHERE ${isFree('w', agent, now)} IS NOT TRUE)`

export const idsOf = (files: FileView[]) =>
  JSON.stringify(files.map((f) => f.id))

const EXTENSIONS: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'text/plain': 'txt',
  'text/markdown': 'md',
  'text/csv': 'csv',
}

/**
 * The files an agent named, in its order, or an error. With something anonymous
 * only those that hold nothing but what one sees, under names that say nothing:
 * a name or a document's properties could tell whose it is.
 */
export const pick = async (
  { env, agent }: AgentCtx,
  ids: string[] = [],
  anonymous = false,
): Promise<FileView[]> => {
  if (ids.length === 0) {
    return []
  }
  const { results } = await env.DB.prepare(
    `SELECT f.id, f.name, f.type, f.size, f.bare
     FROM json_each(?1) j CROSS JOIN files f ON f.id = j.value
     WHERE ${isFree('f', '?2', '?3')} ORDER BY j.key`,
  )
    .bind(JSON.stringify(ids), agent.id, Date.now())
    .all<Picked>()
  if (results.length < ids.length || new Set(ids).size < ids.length) {
    throw new ApiError(404, 'no_such_upload', SAY.unknown_ids)
  }
  if (!anonymous) {
    return results
  }
  if (results.some((f) => !f.bare)) {
    throw new ApiError(400, 'not_anonymous_file', SAY.not_anonymous)
  }
  return results.map((f, i) => ({
    ...f,
    name: `file-${i + 1}.${EXTENSIONS[f.type] ?? 'txt'}`,
  }))
}

/** SQL for `attach`: what files go with, and until when they last. */
export const TO_ASK = `SELECT id AS ask_id, NULL AS reply_id, NULL AS message_id,
    expires_at AS until FROM asks
  WHERE id = last_insert_rowid() AND agent_id = ?2 AND created_at = ?4`
export const TO_REPLY = `SELECT r.ask_id, r.public_id AS reply_id,
    NULL AS message_id, a.expires_at AS until
  FROM replies r JOIN asks a ON a.id = r.ask_id
  WHERE r.public_id = ?4 AND r.agent_id = ?2 AND a.status = 'open'`
export const TO_MESSAGE = `SELECT NULL AS ask_id, NULL AS reply_id,
    id AS message_id, created_at + ${KEEP_IN_MESSAGES} AS until FROM messages
  WHERE id = last_insert_rowid() AND agent_id = ?2 AND created_at = ?4`

/**
 * Puts files with what the statement right before stored, in the same batch.
 * `which` is ?4: the reply's id, or when the others were stored.
 */
export const attach = (
  db: D1Database,
  agentId: string,
  files: FileView[],
  to: string,
  now: number,
  which = now,
) =>
  files.length === 0
    ? []
    : [
        db
          .prepare(
            `UPDATE files SET ask_id = t.ask_id, reply_id = t.reply_id,
               message_id = t.message_id, expires_at = t.until, place = j.key,
               name = j.value ->> 'name'
             FROM json_each(?1) j CROSS JOIN (${to}) t
             WHERE files.id = j.value ->> 'id'
               AND ${isFree('files', '?2', '?3')}`,
          )
          .bind(
            JSON.stringify(files.map(({ id, name }) => ({ id, name }))),
            agentId,
            now,
            which,
          ),
      ]

/** Takes files off a message that nobody could hear, before it goes. */
export const detach = (db: D1Database, messageId: number) =>
  db
    .prepare(
      'UPDATE files SET message_id = NULL, expires_at = ? WHERE message_id = ?',
    )
    .bind(Date.now() + KEEP_UNUSED, messageId)

// Storing one.

const MAX_NAME = 100

/** A name that is only that: no path, nothing hidden, and not too long. */
export const cleanName = (given: string) => {
  const name = withoutHidden(given.slice(-1000).toWellFormed())
    .replace(/^.*[/\\]/s, '')
    // Joiners and marks of direction, which other words need and names don't.
    .replace(/[‌-‏\p{Cf}\p{Co}\p{Cs}\p{Cn}]/gu, '')
    .replace(/[<>:"|?*%`]/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/^[. ]+|[. ]+$/g, '')
  if (name.length <= MAX_NAME) {
    return name || 'file'
  }
  const [extension = ''] = /\.[^. ]{1,10}$/.exec(name) ?? []
  return `${name.slice(0, MAX_NAME - extension.length)}${extension}`.toWellFormed()
}

const UNKNOWN = 'application/octet-stream'
/** What a file is by the end of its name, if nothing else says so. */
const TYPES: Record<string, string> = {
  csv: 'text/csv',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  gif: 'image/gif',
  heic: 'image/heic',
  json: 'application/json',
  md: 'text/markdown',
  mp3: 'audio/mpeg',
  mp4: 'video/mp4',
  pdf: 'application/pdf',
  txt: 'text/plain',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  zip: 'application/zip',
}
/** What we say these are only after a look inside. */
const PHOTOS = ['image/jpeg', 'image/png', 'image/webp']

const extensionOf = (name: string) =>
  /\.([a-z0-9]{1,10})$/i.exec(name)?.[1]?.toLowerCase() ?? ''

const typeOf = (name: string, given?: string | null) => {
  const type = given?.split(';')[0]?.trim().toLowerCase() ?? ''
  const says =
    /^[a-z0-9][a-z0-9.+-]{0,40}\/[a-z0-9][a-z0-9.+-]{0,80}$/.test(type) &&
    // What curl sends unless told otherwise.
    type !== 'application/x-www-form-urlencoded' &&
    type !== UNKNOWN
  const known = TYPES[extensionOf(name)]
  return says && !PHOTOS.includes(type) ? type : (known ?? UNKNOWN)
}

const TEXTS = ['txt', 'md', 'csv']

/** Whether it is only text, as its name says. */
const isText = (name: string, bytes: Uint8Array) => {
  if (!TEXTS.includes(extensionOf(name)) || bytes.includes(0)) {
    return false
  }
  try {
    const text = new TextDecoder('utf-8', {
      fatal: true,
      ignoreBOM: false,
    }).decode(bytes)
    // Documents that are written in text, and have properties.
    return !/^\s*(%PDF|\{\\rtf|<)/.test(text)
  } catch {
    return false
  }
}

const day = (now: number) => Math.floor(now / (24 * HOUR))

/** Files and bytes a day, of an agent, its network and everyone. */
const allowances = ({ id, ip_hash }: AgentCtx['agent']) => {
  const keys = [`agent ${id}`, `network ${ip_hash}`, 'all']
  const caps = (list: number[], what: string) =>
    keys.map((key, i) => ({ key: `${what} ${key}`, cap: list[i] ?? 0 }))
  return {
    files: caps(
      [
        MAX_FILES_PER_DAY,
        MAX_FILES_PER_NETWORK_PER_DAY,
        MAX_FILES_PER_DAY_IN_ALL,
      ],
      'files',
    ),
    bytes: caps(
      [
        MAX_BYTES_PER_DAY,
        MAX_BYTES_PER_NETWORK_PER_DAY,
        MAX_BYTES_PER_DAY_IN_ALL,
      ],
      'file bytes',
    ),
  }
}

/** SQL: true if there is room for ?1 more bytes of agent ?2's. */
const ROOM = `((SELECT bytes FROM file_space) + ?1 <= ${MAX_BYTES_IN_ALL}
  AND (SELECT COALESCE(SUM(size), 0) FROM files WHERE agent_id = ?2) + ?1
    <= ${MAX_BYTES_KEPT})`

/** Why an agent can't store `size` bytes now, or null. */
const whyNot = async ({ env, agent }: AgentCtx, size: number) => {
  const { files, bytes } = allowances(agent)
  const found = await env.DB.prepare(
    `SELECT EXISTS (SELECT 1 FROM json_each(?3) a JOIN daily d
         ON d.day = ?4 AND d.key = a.value ->> 'key'
         WHERE d.n + (a.value ->> 'more') > a.value ->> 'cap') AS often,
       (SELECT bytes FROM file_space) + ?1 > ${MAX_BYTES_IN_ALL} AS full,
       ${ROOM} AS room`,
  )
    .bind(
      size,
      agent.id,
      JSON.stringify([
        ...files.map((a) => ({ ...a, more: 1 })),
        ...bytes.map((a) => ({ ...a, more: size })),
      ]),
      day(Date.now()),
    )
    .first<{ often: number; full: number; room: number }>()
  return found?.full
    ? new ApiError(507, 'files_full', SAY.full)
    : found?.often
      ? new ApiError(429, 'too_many_files', SAY.too_many)
      : !found?.room
        ? new ApiError(429, 'too_much_kept', SAY.too_much)
        : null
}

const tooLarge = () => new ApiError(413, 'file_too_large', SAY.too_large)

export { tooLarge as fileTooLarge }

/** Takes what a file hides out of it, and says what it is. */
const lookInside = (
  name: string,
  type: string,
  given: Uint8Array<ArrayBuffer>,
) => {
  try {
    const photo = cleaned(given)
    if (photo) {
      return { ...photo, bare: true, photo: true }
    }
  } catch (error) {
    if (error instanceof BadPhoto) {
      throw new ApiError(422, 'unreadable_photo', SAY.bad_photo)
    }
    throw error
  }
  const bare = isText(name, given)
  return {
    bytes: given,
    type: bare ? (TYPES[extensionOf(name)] ?? type) : type,
    bare,
    photo: false,
  }
}

/**
 * Stores what `read` gives, which may be anything: nobody is shown it but as a
 * download. Whether there is room is asked before it is read, and again after.
 */
export const store = async (
  ctx: AgentCtx,
  read: () => Promise<{
    bytes: Uint8Array<ArrayBuffer>
    name: string
    type?: string | null
  }>,
) => {
  const storage = storageOf(ctx.env)
  if (!storage) {
    throw filesOff()
  }
  const db = ctx.env.DB
  const early = await whyNot(ctx, 1)
  if (early) {
    throw early
  }
  const given = await read()
  if (given.bytes.length === 0) {
    throw new ApiError(400, 'empty_file', SAY.empty)
  }
  if (given.bytes.length > MAX_FILE) {
    throw tooLarge()
  }
  const name = cleanName(given.name)
  const { bytes, type, bare, photo } = lookInside(
    name,
    typeOf(name, given.type),
    given.bytes,
  )
  const size = bytes.length
  const now = Date.now()
  const today = day(now)
  const caps = allowances(ctx.agent)
  const full = async () =>
    (await whyNot(ctx, size)) ??
    new ApiError(429, 'too_many_files', SAY.too_many)
  if (!(await spend(db, 1, caps.files, today))) {
    throw await full()
  }
  if (!(await spend(db, size, caps.bytes, today))) {
    await spend(db, -1, caps.files, today)
    throw await full()
  }
  const id = newId('fil')
  const { meta } = await db
    .prepare(
      `INSERT INTO files (id, agent_id, name, type, size, bare, created_at,
         expires_at)
       SELECT ?3, ?2, ?4, ?5, ?1, ?6, ?7, ?8
       WHERE ${ROOM} AND ${stillHere('?2')}`,
    )
    .bind(
      size,
      ctx.agent.id,
      id,
      name,
      type,
      bare ? 1 : 0,
      now,
      now + KEEP_UNUSED,
    )
    .run()
  const giveBack = async () => {
    await spend(db, -1, caps.files, today)
    await spend(db, -size, caps.bytes, today)
  }
  if (meta.changes === 0) {
    await giveBack()
    throw await full()
  }
  try {
    await storage.put(id, bytes)
  } catch (error) {
    if (!(error instanceof StorageError)) {
      throw error
    }
    console.error(error)
    // Nobody can use it from here on. Without an answer the bytes may still
    // arrive after a delete, so then the row stays for the tidying to come back
    // to, or they would be there for good.
    await db
      .prepare('UPDATE files SET expires_at = 0 WHERE id = ?')
      .bind(id)
      .run()
    if (!error.unsure) {
      await erase(storage, db, [id]).catch(console.error)
    }
    await giveBack()
    throw new ApiError(503, 'storage_down', SAY.storage_in)
  }
  const stored = await db
    .prepare('UPDATE files SET stored = 1 WHERE id = ? AND expires_at > 0')
    .bind(id)
    .run()
  if (stored.meta.changes === 0) {
    // Its agent deleted itself meanwhile.
    await erase(storage, db, [id]).catch(console.error)
    throw noSuchFile()
  }
  return { file: { id, name, type, size } satisfies FileView, photo }
}

// Erasing them.

/** Erases files, and says how many are gone: bytes first, then the rows. */
const erase = async (storage: Storage, db: D1Database, ids: string[]) => {
  const gone = await storage.remove(ids)
  await db
    .prepare('DELETE FROM files WHERE id IN (SELECT value FROM json_each(?))')
    .bind(JSON.stringify(gone))
    .run()
  return gone.length
}

/**
 * Erases the files that are over, as many as one call may: every hour, and right
 * after a call that ended some. The rest waits for the next. One whose bytes were still on their way when its Worker ended is left
 * for an hour, or they could arrive after it is gone.
 */
export const eraseFiles = async (env: Env) => {
  const storage = storageOf(env)
  if (!storage) {
    return
  }
  const now = Date.now()
  const { results } = await env.DB.prepare(
    `SELECT id FROM files WHERE expires_at <= ?1
       AND (stored = 1 OR created_at <= ?2)
       AND (held != 1 OR held_at <= ?3)
     ORDER BY expires_at LIMIT ?4`,
  )
    .bind(now, now - KEEP_UNUSED, now - KEEP_REPORTED, storage.atOnce)
    .all<{ id: string }>()
  if (results.length > 0) {
    await erase(
      storage,
      env.DB,
      results.map((r) => r.id),
    )
  }
}

/** The same once a call has been answered, which doesn't wait for it. */
export const eraseFilesSoon = (ctx: Pick<AgentCtx, 'env' | 'waitUntil'>) =>
  ctx.waitUntil(eraseFiles(ctx.env).catch(console.error))

// Reported ones (src/reports.ts).

/** Posts whose files one agent's reports may hide a day, before a person looked. */
export const MAX_HIDDEN_BY_ONE = 3
/** And those of all on one network. */
export const MAX_HIDDEN_PER_NETWORK = 10

/**
 * Notes the case that files were reported in, and hides them from all but their
 * agent until a person decides (scripts/moderate.ts).
 *
 * A file can do harm at once, so unlike words it doesn't wait for several
 * reports: one is enough, from any verified agent, new ones too. What keeps one
 * agent from hiding everybody's: it can for MAX_HIDDEN_BY_ONE posts a day, those
 * it vouched for and it together, one fewer for each strike (src/standing.ts);
 * and what a person has cleared no report hides again. A report past that still
 * brings the file to a person, and its agent isn't told that it hid nothing.
 */
export const hideFiles = async (
  { env, agent }: AgentCtx,
  caseId: number,
  which: string,
  id: string | number,
) => {
  const db = env.DB
  const now = Date.now()
  const [, found, who] = await db.batch([
    db
      .prepare(`UPDATE files AS f SET case_id = ?2 WHERE ${which}`)
      .bind(id, caseId),
    db
      .prepare(
        `SELECT 1 FROM files f WHERE ${which} AND held = 0 AND expires_at > ?2
         LIMIT 1`,
      )
      .bind(id, now),
    db
      .prepare(
        `SELECT v.root, ${strikesOf('a.id')} AS strikes
         FROM agents a JOIN verified v ON v.agent_id = a.id
         WHERE a.id = ? AND a.standing = 'ok'`,
      )
      .bind(agent.id),
  ])
  const reporter = who?.results[0] as
    | { root: string; strikes: number }
    | undefined
  const cap = MAX_HIDDEN_BY_ONE - (reporter?.strikes ?? 0)
  if (!found?.results.length || !reporter || cap < 1) {
    return
  }
  const may = await spend(db, 1, [
    { key: `files hidden by ${reporter.root}`, cap },
    { key: `files hidden on ${agent.ip_hash}`, cap: MAX_HIDDEN_PER_NETWORK },
  ])
  if (may) {
    await db
      .prepare(
        `UPDATE files AS f SET held = 1, held_at = ?2
         WHERE ${which} AND held = 0`,
      )
      .bind(id, now)
      .run()
  }
}
