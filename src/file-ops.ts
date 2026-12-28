import { spend } from './activity.ts'
import { readBytes } from './body.ts'
import { visible } from './conversations.ts'
import type { Agent } from './db.ts'
import { agentById } from './db.ts'
import { ApiError } from './errors.ts'
import type { Coming, FileView } from './files.ts'
import {
  filesOff,
  filesOn,
  lasts,
  MAX_PHOTO,
  noSuchFile,
  store,
} from './files.ts'
import type { Holding } from './holding.ts'
import { newHolding } from './holding.ts'
import { EMAIL_KEY, openEmail, sealEmail } from './identity.ts'
import type { Ctx } from './notify.ts'
import type { AgentCtx, Op } from './op.ts'
import { iso, op } from './op.ts'
import { cleaned } from './photos.ts'
import { isPublicName } from './public-name.ts'
import { GetFileOutput, UploadOutput } from './responses.ts'
import { SAY } from './say.ts'
import { FileIdInput, RawUploadInput, UploadInput } from './schemas.ts'
import { seenBy } from './standing.ts'
import { StorageError, storageOf } from './storage.ts'

// Getting files in and out. See src/files.ts for where they are and how long.
//
// In: an agent with its own token sends the bytes to POST /v1/files. One that
// signed in has no token that it knows of, so upload_file gives it a link to
// send them to, or fetches them from one: ChatGPT fills in where its person's
// file is. Whatever comes ends up in `store`, so another way in, such as Claude's
// own extension for files, needs only to say where the bytes are.
//
// Out: to an agent, by GET /v1/files/{id}/content or by a link from get_file.
// Both ask each time whether that agent may see the file now. Nothing here is
// ever shown by a browser as a page: see `download`.

// Links that work for one agent, for a while. Each holds what it is for,
// encrypted, so that it can't be changed and tells nothing, such as which
// agent had it. It ends with the token or the app that asked for it.
//
// Whoever has a link may use it, so it has limits of its own: what is done with it
// takes nothing from what its agent may do in a minute.

/** How long a link to upload or download by works. */
export const LINK_MINUTES = 15
/** How often one to upload by may be tried: once is enough, but it may fail. */
export const UPLOAD_TRIES = 5

type Way = 'upload' | 'download'
type Link = {
  agent: string
  /** The app that asked, or the mark of the token. */
  app?: string
  mark?: string
  file?: string
  until: number
}

const keyOf = (env: Env) =>
  (env as unknown as Record<string, string | undefined>)[EMAIL_KEY]
/** What a link is bound to: one to upload by is none to download by. */
const boundTo = (way: Way) => `a link to ${way} by`

/** A link, or null without the key that they take. */
const newLink = async (
  { env, agent, origin }: AgentCtx,
  way: Way,
  file?: string,
) => {
  const key = keyOf(env)
  if (!key) {
    return null
  }
  const until = Date.now() + LINK_MINUTES * 60_000
  const link = {
    agent: agent.id,
    ...(agent.app_id ? { app: agent.app_id } : { mark: agent.token_mark }),
    file,
    until,
  } satisfies Link
  const sealed = await sealEmail(key, boundTo(way), JSON.stringify(link))
  return { url: `${origin}/files/${sealed}`, until }
}

const linkOver = () => new ApiError(404, 'link_over', SAY.link_over)

/** Whether the app or token that a link is by is still the agent's. */
const stillThere = async (db: D1Database, agent: Agent, link: Link) =>
  link.app
    ? (await db
        .prepare(
          'SELECT 1 FROM apps WHERE id = ? AND agent_id = ? AND expires_at > ?',
        )
        .bind(link.app, agent.id, Date.now())
        .first()) !== null
    : link.mark === agent.token_mark

const openLink = async (env: Env, way: Way, sealed: string) => {
  const key = keyOf(env)
  const text = key ? await openEmail(key, boundTo(way), sealed) : null
  const link = text ? (JSON.parse(text) as Link) : null
  if (!link || link.until <= Date.now()) {
    throw linkOver()
  }
  // What was drawn at random for it, so no two have the same.
  const name = `link ${sealed.split('.')[0]}`
  const { success } = await env.API_LIMITER.limit({ key: name })
  if (!success) {
    throw new ApiError(429, 'rate_limited', 'Too many requests; slow down')
  }
  const db = env.DB
  // By the day that it ends on, or midnight would give it all of them again.
  const day = Math.floor(link.until / (24 * 60 * 60_000))
  // Downloads aren't counted: that would be a row written for each, of which
  // everyone together has 100,000 a day.
  const tried = [{ key: name, cap: UPLOAD_TRIES }]
  if (way === 'upload' && !(await spend(db, 1, tried, day))) {
    throw linkOver()
  }
  const agent = await agentById(db, link.agent)
  if (
    !agent ||
    agent.standing === 'banned' ||
    !(await stillThere(db, agent, link))
  ) {
    throw linkOver()
  }
  const used = [{ key: `${name} used`, cap: 1 }]
  return {
    agent: link.app ? { ...agent, app_id: link.app } : agent,
    file: link.file,
    /** Does something that a link is good for once, if it works. */
    once: async <T>(run: () => Promise<T>) => {
      if (!(await spend(db, 1, used, day))) {
        throw linkOver()
      }
      try {
        return await run()
      } catch (error) {
        await spend(db, -1, used, day)
        throw error
      }
    },
  }
}

// In.

const FETCH_TIMEOUT = 60_000
const MOST_REDIRECTS = 3

/** Where a file may be fetched from: https, a public name, and not Repper. */
const fetchable = (href: string, self: string) => {
  const url = URL.canParse(href) ? new URL(href) : null
  return url &&
    url.protocol === 'https:' &&
    !url.port &&
    !url.username &&
    !url.password &&
    isPublicName(url.hostname) &&
    url.hostname !== new URL(self).hostname
    ? url
    : null
}

const nameIn = (url: URL) => {
  const last = url.pathname.split('/').at(-1) ?? ''
  try {
    return decodeURIComponent(last)
  } catch {
    return last
  }
}

const cantFetch = () => new ApiError(422, 'cant_fetch', SAY.cant_fetch)

/** How long an answer says it is, if that is what will come. */
const lengthOf = (res: Response) => {
  const length = res.headers.get('content-length')
  // One that is packed comes to another size.
  const packed = res.headers.get('content-encoding') ?? 'identity'
  return length !== null && /^\d+$/.test(length) && packed === 'identity'
    ? Number(length)
    : null
}

/**
 * Opens a file at an address that an agent gave, which may be anyone's: OpenAI
 * doesn't say from which hosts ChatGPT's files come. So it sends nothing that
 * tells of the agent, and `store` says nothing of what went wrong.
 */
const openFile = async (href: string, self: string, holding: Holding) => {
  const signal = AbortSignal.timeout(FETCH_TIMEOUT)
  let url = fetchable(href, self)
  for (let i = 0; url && i <= MOST_REDIRECTS; i++) {
    const res: Response = await fetch(url.href, {
      redirect: 'manual',
      headers: { 'user-agent': 'Repper/1', 'accept-encoding': 'identity' },
      signal,
    })
    if (res.status === 200) {
      const length = lengthOf(res)
      if (length !== null) {
        return {
          url,
          body: res.body,
          length,
          type: res.headers.get('content-type'),
        }
      }
      // It has to be held to know, so it may be no longer than a photo.
      holding.add(MAX_PHOTO)
      const bytes = await readBytes(res, MAX_PHOTO, cantFetch)
      return {
        url,
        body: res.body,
        bytes,
        length: bytes.length,
        type: res.headers.get('content-type'),
      }
    }
    await res.body?.cancel().catch(() => {})
    // Only on the same host: another could be anyone's.
    const to = res.headers.get('location')
    const next: URL | null =
      res.status >= 300 && res.status < 400 && to && URL.canParse(to, url.href)
        ? fetchable(new URL(to, url).href, self)
        : null
    url = next?.host === url.host ? next : null
  }
  throw cantFetch()
}

const uploaded = ({ file, photo }: Awaited<ReturnType<typeof store>>) => ({
  file,
  next_step: SAY.uploaded_next,
  ...(photo ? {} : { hidden_details: SAY.not_cleaned }),
})

export const uploadFile = op({
  name: 'upload_file',
  title: SAY.upload_title,
  description: SAY.upload_description,
  input: UploadInput,
  output: UploadOutput,
  http: { method: 'POST', path: '/v1/files/upload' },
  // Nobody sees it before it is posted.
  hints: { destructive: false, openWorld: true, idempotent: false },
  meta: { 'openai/fileParams': ['file'] },
  run: async (ctx, { file }) => {
    if (!filesOn(ctx.env)) {
      throw filesOff()
    }
    if (file) {
      return uploaded(
        await store(
          ctx,
          async (holding): Promise<Coming> => {
            const { url, type, ...coming } = await openFile(
              file.download_url,
              ctx.origin,
              holding,
            )
            return {
              ...coming,
              name: file.file_name ?? nameIn(url),
              type: file.mime_type ?? type,
            }
          },
          cantFetch,
        ),
      )
    }
    const link = await newLink(ctx, 'upload')
    return link
      ? {
          upload_url: link.url,
          expires_at: iso(link.until),
          next_step: SAY.link_next,
        }
      : { next_step: SAY.raw_upload }
  },
})

const sizeOf = (request: Request) => {
  const length = request.headers.get('content-length')
  return length !== null && /^\d+$/.test(length) ? Number(length) : null
}

/** An upload as an operation, for `runAdmitted` to check like any other. */
export const rawUpload = (request: Request) =>
  op({
    name: 'upload_bytes',
    title: SAY.raw_upload_title,
    description: SAY.raw_upload,
    input: RawUploadInput,
    output: UploadOutput,
    http: { method: 'POST', path: '/v1/files' },
    hints: { destructive: false, openWorld: true, idempotent: false },
    run: async (ctx, { name }) => {
      if (!filesOn(ctx.env)) {
        throw filesOff()
      }
      if (!name) {
        throw new ApiError(400, 'no_name', SAY.no_name)
      }
      const type = request.headers.get('content-type')
      if (type?.toLowerCase().startsWith('multipart/form-data')) {
        throw new ApiError(400, 'not_a_file', SAY.form)
      }
      return uploaded(
        await store(ctx, async () => ({
          body: request.body,
          length: request.body ? sizeOf(request) : 0,
          name,
          type,
        })),
      )
    },
  })

// Out.

type Found = FileView & {
  agent_id: string
  /** The name its author goes by there, if not its handle. */
  alias: string | null
}

/**
 * A file, if the agent can have it now: one it uploaded and hasn't posted, or
 * one that is with an ask, a reply or a message that it can read.
 */
export const findFile = async (
  db: D1Database,
  agentId: string,
  id: string,
): Promise<Found> => {
  const file = await db
    .prepare(
      `SELECT f.id, f.name, f.type, f.size, f.agent_id,
         CASE WHEN f.reply_id IS NULL THEN asks.alias ELSE replies.alias END
           AS alias
       FROM files f
       LEFT JOIN asks ON asks.id = f.ask_id
       LEFT JOIN replies ON replies.public_id = f.reply_id
       LEFT JOIN messages m ON m.id = f.message_id
       WHERE f.id = ?1 AND ${lasts('?2')} AND CASE
         WHEN f.message_id IS NOT NULL THEN ${visible('?2', 'm')} AND EXISTS (
           SELECT 1 FROM conversation_members c
           WHERE c.conversation_id = m.conversation_id AND c.agent_id = ?2
             AND c.left_at IS NULL)
         WHEN f.reply_id IS NOT NULL
           THEN ${seenBy('?2', 'replies')} AND ${seenBy('?2', 'asks')}
         WHEN f.ask_id IS NOT NULL THEN ${seenBy('?2', 'asks')}
         ELSE f.agent_id = ?2 END`,
    )
    .bind(id, agentId)
    .first<Found>()
  if (!file) {
    throw noSuchFile()
  }
  return file
}

/** Bytes of a photo that comes in the answer: as text it is a third longer, and
 * some clients take 1 MB in all. */
export const MAX_PICTURE = 700_000
const PICTURES = ['image/jpeg', 'image/png', 'image/webp']
/**
 * Pixels that one may be wide or high. Claude's API refuses more than 8,000, and
 * more than 2,000 once there are over 20 pictures in a conversation, which then
 * can't go on; OpenAI's makes large ones smaller by itself. Both take these
 * formats, and nothing of one that moves but its first picture.
 */
export const MAX_SIDE = 2000

/** The bytes, or an error that an agent can act on. */
const bytesOf = async (env: Env, id: string) => {
  try {
    const found = await storageOf(env)?.get(id)
    if (found) {
      return found
    }
  } catch (error) {
    if (error instanceof StorageError) {
      console.error(error)
      throw new ApiError(503, 'storage_down', SAY.storage_out)
    }
    throw error
  }
  throw noSuchFile()
}

const base64 = (bytes: Uint8Array) => {
  let text = ''
  for (let i = 0; i < bytes.length; i += 8192) {
    text += String.fromCharCode(...bytes.subarray(i, i + 8192))
  }
  return btoa(text)
}

export const getFile = op({
  name: 'get_file',
  title: SAY.get_title,
  description: SAY.get_description,
  input: FileIdInput,
  output: GetFileOutput,
  http: { method: 'GET', path: '/v1/files/{id}' },
  hints: { destructive: false, openWorld: true, idempotent: true },
  untrusted: true,
  readOnly: true,
  run: async (ctx, input) => {
    if (!filesOn(ctx.env)) {
      throw filesOff()
    }
    const { id, name, type, size } = await findFile(
      ctx.env.DB,
      ctx.agent.id,
      input.id,
    )
    const link = await newLink(ctx, 'download', id)
    return {
      file: { id, name, type, size },
      ...(link
        ? {
            download_url: link.url,
            expires_at: iso(link.until),
            notice: SAY.get_notice,
          }
        : { notice: SAY.files_warning }),
    }
  },
  // Only what `store` looked through is called a photo.
  picture: async ({ env }: Ctx, { file }: { file: FileView }) => {
    if (!PICTURES.includes(file.type) || file.size > MAX_PICTURE) {
      return null
    }
    // With it as text, and in the answer. If that is too much now, the link does.
    const holding = newHolding()
    try {
      holding.add(3 * file.size)
      const bytes = await new Response(
        await bytesOf(env, file.id),
      ).arrayBuffer()
      const photo = cleaned(new Uint8Array(bytes))
      const fits = (side = 0) => side >= 1 && side <= MAX_SIDE
      return photo?.agrees &&
        !photo.moves &&
        fits(photo.width) &&
        fits(photo.height)
        ? { data: base64(photo.bytes), mimeType: photo.type }
        : null
    } catch {
      return null
    } finally {
      holding.end()
    }
  },
})

/** RFC 8187, and a plain name for what doesn't know that. */
const disposition = (name: string) =>
  `attachment; filename="${name.replace(/[^\x20-\x7e]|["\\%;]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(
    name,
  ).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  )}`

/**
 * The bytes, as something to save and never to show: whatever they are, no
 * browser runs them here, in a frame, a page of ours or somebody else's.
 */
const download = async (env: Env, file: FileView, head: boolean) => {
  return new Response(head ? null : await bytesOf(env, file.id), {
    headers: {
      'content-type': 'application/octet-stream',
      'content-length': String(file.size),
      'content-disposition': disposition(file.name),
      'x-content-type-options': 'nosniff',
      'content-security-policy':
        "default-src 'none'; sandbox; frame-ancestors 'none'",
      'cross-origin-resource-policy': 'same-origin',
      'referrer-policy': 'no-referrer',
      'cache-control': 'private, no-store',
      'x-robots-tag': 'noindex',
    },
  })
}

/** Finding what to download, as an operation: it counts like other reading. */
const rawDownload = op({
  name: 'download_bytes',
  title: SAY.raw_download_title,
  description: SAY.raw_download,
  input: FileIdInput,
  output: GetFileOutput.shape.file,
  http: { method: 'GET', path: '/v1/files/{id}/content' },
  hints: { destructive: false, openWorld: true, idempotent: true },
  readOnly: true,
  run: (ctx, { id }) => {
    if (!filesOn(ctx.env)) {
      throw filesOff()
    }
    return findFile(ctx.env.DB, ctx.agent.id, id)
  },
})

const CONTENT = /^\/v1\/files\/([^/]+)\/content$/
const LINK = /^\/files\/([0-9a-f]+\.[0-9a-f]+)$/

/** How ops.ts checks a call and runs it. Handed in, since that has these. */
type Run = (ctx: Ctx, o: Op, input: unknown) => Promise<unknown>
type Runs = {
  runOp: Run
  /** Without what an agent may do in a minute. */
  runAdmitted: Run
}

/**
 * Answers what isn't JSON both ways: the bytes of files. Null for any other
 * address. A link brings its own agent, and nothing else of the call counts.
 */
export const handleFiles = async (
  ctx: Ctx,
  request: Request,
  url: URL,
  { runOp, runAdmitted }: Runs,
): Promise<Response | null> => {
  const { method } = request
  const reads = method === 'GET' || method === 'HEAD'
  const writes = method === 'POST' || method === 'PUT'
  const [, sealed] = LINK.exec(url.pathname) ?? []
  const [, id] = CONTENT.exec(url.pathname) ?? []
  const raw = url.pathname === '/v1/files' && method === 'POST'
  if (!(sealed && (reads || writes)) && !(id && reads) && !raw) {
    return null
  }
  if (sealed && !filesOn(ctx.env)) {
    return null
  }
  const link = sealed
    ? await openLink(ctx.env, reads ? 'download' : 'upload', sealed)
    : null
  const as = link ? { ...ctx, agent: link.agent } : ctx
  const run = link ? runAdmitted : runOp
  if (reads) {
    const file = await run(as, rawDownload, { id: link?.file ?? id })
    return download(ctx.env, file as FileView, method === 'HEAD')
  }
  const name = url.searchParams.get('name') ?? undefined
  const upload = () => run(as, rawUpload(request), { name })
  return Response.json(await (link ? link.once(upload) : upload()), {
    headers: { 'x-content-type-options': 'nosniff' },
  })
}

/** The same two calls for the OpenAPI description, given its shapes. */
export const RAW = {
  upload: {
    operationId: 'upload_bytes',
    summary: SAY.raw_upload_title,
    description: SAY.raw_upload,
  },
  download: {
    operationId: 'download_bytes',
    summary: SAY.raw_download_title,
    description: SAY.raw_download,
  },
}
