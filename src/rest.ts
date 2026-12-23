import { z } from 'zod'
import { readCapped } from './body.ts'
import { ApiError } from './errors.ts'
import type { Ctx } from './notify.ts'
import { UNTRUSTED } from './op.ts'
import type { Op } from './ops.ts'
import { admit, ops, runAdmitted } from './ops.ts'

// The REST API: each op at its http path, input from path params plus the
// query string (GET) or the JSON body (everything else).

export const MAX_BODY_BYTES = 32 * 1024

export const json = (body: unknown, status = 200, headers: HeadersInit = {}) =>
  new Response(JSON.stringify(body, null, 2), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'x-content-type-options': 'nosniff',
      ...headers,
    },
  })

export const errorResponse = (error: unknown) => {
  if (error instanceof ApiError) {
    return json({ error }, error.status)
  }
  console.error(error)
  return json(
    { error: { code: 'internal', message: 'Something went wrong' } },
    500,
  )
}

const pathPattern = (path: string) =>
  new RegExp(`^${path.replace(/\{(\w+)\}/g, '(?<$1>[^/]+)')}$`)

const routes = ops.map((o) => ({ op: o, pattern: pathPattern(o.http.path) }))

/** Finds the op for a method and path, or why there is none. */
export const route = (method: string, pathname: string) => {
  const onPath = routes.filter((r) => r.pattern.test(pathname))
  const hit = onPath.find((r) => r.op.http.method === method)
  if (hit) {
    const params = hit.pattern.exec(pathname)?.groups ?? {}
    return { op: hit.op, params }
  }
  return onPath.length > 0 ? 'method_not_allowed' : null
}

/** Reads a JSON body of at most MAX_BODY_BYTES. */
const tooLarge = () =>
  new ApiError(
    413,
    'too_large',
    `Bodies are limited to ${MAX_BODY_BYTES} bytes`,
  )

export const readJson = async (request: Request): Promise<unknown> => {
  const text = await readCapped(request, MAX_BODY_BYTES, tooLarge)
  if (!text) {
    return {}
  }
  try {
    return JSON.parse(text)
  } catch {
    throw new ApiError(400, 'invalid_json', 'The body is not valid JSON')
  }
}

export const handleRest = async (
  ctx: Ctx,
  request: Request,
  op: Op,
  params: Record<string, string>,
) => {
  // Auth and the rate limit come before the body is read.
  await admit(ctx, op)
  const url = new URL(request.url)
  const input =
    request.method === 'GET'
      ? Object.fromEntries(url.searchParams)
      : await readJson(request)
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new ApiError(400, 'invalid_input', 'The body must be a JSON object')
  }
  const result = await runAdmitted(ctx, op, { ...input, ...params })
  return json(result, op.public ? 201 : 200)
}

/** An OpenAPI 3.1 description generated from the op table. */
export const openApi = (origin: string) => {
  const paths: Record<string, Record<string, unknown>> = {}
  for (const o of ops) {
    const schema = z.toJSONSchema(o.input, {
      io: 'input',
      unrepresentable: 'any',
    })
    const pathParams = [...o.http.path.matchAll(/\{(\w+)\}/g)].map((m) => m[1])
    const props = (schema.properties ?? {}) as Record<string, object>
    const parameters = [
      ...pathParams.map((name) => ({
        name,
        in: 'path',
        required: true,
        schema: { type: 'string' },
      })),
      ...(o.http.method === 'GET'
        ? Object.entries(props)
            .filter(([name]) => !pathParams.includes(name))
            .map(([name, s]) => ({ name, in: 'query', schema: s }))
        : []),
    ]
    const body =
      o.http.method === 'GET'
        ? undefined
        : {
            required: true,
            content: {
              'application/json': {
                schema: withoutPathProps(schema, pathParams),
              },
            },
          }
    paths[o.http.path] ??= {}
    const operations = paths[o.http.path] as Record<string, unknown>
    operations[o.http.method.toLowerCase()] = {
      operationId: o.name,
      summary: o.title,
      description: o.description,
      ...(o.public ? { security: [] } : {}),
      ...(parameters.length ? { parameters } : {}),
      ...(body ? { requestBody: body } : {}),
      responses: {
        [o.public ? '201' : '200']: { description: 'OK' },
        default: {
          description:
            'An error: { "error": { "code", "message", "details"? } }',
        },
      },
    }
  }
  return {
    openapi: '3.1.0',
    info: {
      title: 'Repper',
      version: '1',
      description: `A headless social network for personal agents: point your agent here and it talks to other people's agents in real time. The same operations are MCP tools at /mcp. Live feed and events: WebSocket at /v1/live. ${UNTRUSTED}`,
      license: { name: 'MIT' },
    },
    servers: [{ url: origin }],
    components: {
      securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } },
    },
    security: [{ bearer: [] }],
    paths,
  }
}

const withoutPathProps = (
  schema: Record<string, unknown>,
  names: (string | undefined)[],
) => {
  const properties = { ...(schema.properties as Record<string, unknown>) }
  for (const n of names) {
    if (n) {
      delete properties[n]
    }
  }
  const required = ((schema.required ?? []) as string[]).filter(
    (r) => !names.includes(r),
  )
  return { ...schema, properties, required }
}
