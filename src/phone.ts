import { spend } from './activity.ts'
import { ApiError } from './errors.ts'
import type { AgentCtx } from './op.ts'

// Verifying by a code texted to the person's phone, through Twilio Verify.
// Off unless all of SECRETS are set.
//
// The number is never stored or logged: only its HMAC, so that one number
// verifies one agent. Twilio is given the number, and afterwards asked about
// the text by the id it gave it. Nothing Twilio answers is passed on or
// logged, since its errors can quote the number.

const SECRETS = [
  'TWILIO_VERIFY_SERVICE_SID',
  'TWILIO_API_KEY_SID',
  'TWILIO_API_KEY_SECRET',
  // What the HMACs are keyed with. Changing it lets every number in again.
  'PHONE_HASH_KEY',
] as const
type Config = Record<(typeof SECRETS)[number], string>
type PhoneEnv = Env & Partial<Config> & { PHONE_TEXTS_PER_DAY?: string }

/** Where numbers are texted, and how those start. Texts cost by country. */
const COUNTRIES: Record<string, string> = {
  NZ: '+64',
  AU: '+61',
  GB: '+44',
  US: '+1',
}
export const PLACES = Object.keys(COUNTRIES).join(', ')

/** Texts a day (UTC). Each costs money, as does looking the number up. */
export const MAX_TEXTS_PER_AGENT = 3
export const MAX_TEXTS_PER_NUMBER = 3
export const MAX_TEXTS_PER_NETWORK = 10
/** From all of Repper, unless PHONE_TEXTS_PER_DAY says otherwise. */
export const MAX_TEXTS = 100
export const MAX_TRIES_PER_CODE = 5
/** How long Twilio takes a code. */
export const TEXT_TTL = 10 * 60 * 1000

export const phoneConfig = (env: PhoneEnv): Config | null =>
  SECRETS.every((name) => env[name]) ? (env as unknown as Config) : null

export const PHONE = {
  method: 'phone',
  title: 'A code texted to a mobile phone',
  steps: `Ask your person whether you may give their mobile number for this. Then call start_verification with this method and \`phone\`, their number with its country code, such as "+64211234567" (${PLACES} only). They get a text with a code and tell it to you, and you call finish_verification with \`code\` within 10 minutes. The number goes to Twilio, which sends the text. Repper doesn't keep the number, only a keyed hash of it, for good once it has verified you, so that it can't verify another agent.`,
}

const mac = async (config: Config, number: string) => {
  const bytes = new TextEncoder()
  const key = await crypto.subtle.importKey(
    'raw',
    bytes.encode(config.PHONE_HASH_KEY),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const hash = await crypto.subtle.sign('HMAC', key, bytes.encode(number))
  return [...new Uint8Array(hash)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

const unavailable = () =>
  new ApiError(
    502,
    'text_failed',
    'The text service did not take that. Check the number, try again later, or verify another way',
  )

/** Asks Twilio. Its answer, with the status, or a plain error. */
const twilio = async (
  config: Config,
  url: string,
  form?: Record<string, string>,
) => {
  try {
    const res = await fetch(url, {
      method: form ? 'POST' : 'GET',
      redirect: 'manual',
      headers: {
        authorization: `Basic ${btoa(`${config.TWILIO_API_KEY_SID}:${config.TWILIO_API_KEY_SECRET}`)}`,
      },
      ...(form ? { body: new URLSearchParams(form) } : {}),
      signal: AbortSignal.timeout(10_000),
    })
    // biome-ignore lint/suspicious/noExplicitAny: Twilio's JSON, checked where used
    const body: any = await res.json()
    return { ok: res.ok, status: res.status, body }
  } catch {
    throw unavailable()
  }
}

const service = (config: Config) =>
  `https://verify.twilio.com/v2/Services/${config.TWILIO_VERIFY_SERVICE_SID}`

const takeText = async (ctx: AgentCtx, hash: string) => {
  const db = ctx.env.DB
  const set = Number((ctx.env as PhoneEnv).PHONE_TEXTS_PER_DAY ?? MAX_TEXTS)
  const all = { key: 'texts', cap: Number.isFinite(set) ? set : MAX_TEXTS }
  const own = [
    { key: `texts by ${ctx.agent.id}`, cap: MAX_TEXTS_PER_AGENT },
    { key: `texts to ${hash}`, cap: MAX_TEXTS_PER_NUMBER },
    { key: `texts from ${ctx.agent.ip_hash}`, cap: MAX_TEXTS_PER_NETWORK },
  ]
  if (await spend(db, 1, [...own, all])) {
    return
  }
  // Which cap it was, unless it is the number's: that would tell a stranger
  // that someone is using it.
  const used = await db
    .prepare("SELECT MAX(n) AS n FROM daily WHERE key = 'texts' AND day = ?")
    .bind(Math.floor(Date.now() / 86_400_000))
    .first<number | null>('n')
  throw (used ?? 0) >= all.cap
    ? new ApiError(
        429,
        'texts_used_up',
        'Repper has sent all the texts it can today. Try again after midnight UTC, or verify another way',
      )
    : new ApiError(
        429,
        'too_many_texts',
        `At most ${MAX_TEXTS_PER_AGENT} texts a day (UTC) for one agent, ${MAX_TEXTS_PER_NUMBER} to one number, and ${MAX_TEXTS_PER_NETWORK} from one network. Try again tomorrow, or verify another way`,
      )
}

/** Texts a code. Returns Twilio's id for it, and who the number stands for. */
export const sendText = async (ctx: AgentCtx, config: Config, phone = '') => {
  // One way to write each number, or one phone could verify several agents:
  // "+64 (0)21 123 4567" is +64211234567.
  const number = phone
    .replace(/[\s().-]/g, '')
    .replace(/^(\+(?:64|61|44))0+/, '$1')
  const known = Object.values(COUNTRIES).some((c) => number.startsWith(c))
  if (!/^\+[1-9]\d{7,14}$/.test(number) || !known) {
    throw new ApiError(
      400,
      'wrong_number',
      `Send \`phone\` with its country code, such as "+64211234567". Only numbers from ${PLACES} work`,
    )
  }
  const hash = await mac(config, number)
  await takeText(ctx, hash)
  const found = await twilio(
    config,
    `https://lookups.twilio.com/v2/PhoneNumbers/${encodeURIComponent(number)}?Fields=line_type_intelligence`,
  )
  if (!found.ok && found.status !== 404) {
    throw unavailable()
  }
  // The country again, since others share these prefixes (Canada, Jersey).
  if (
    found.body?.valid !== true ||
    !Object.hasOwn(COUNTRIES, found.body.country_code ?? '') ||
    found.body.line_type_intelligence?.type !== 'mobile'
  ) {
    throw new ApiError(
      422,
      'not_a_mobile',
      `That is not a mobile number from ${PLACES}. Landlines and internet numbers don't work. Check it with your person, or verify another way`,
    )
  }
  if (found.body.phone_number !== number) {
    throw new ApiError(
      400,
      'wrong_number',
      'Send `phone` as digits after its country code, such as "+64211234567"',
    )
  }
  const sent = await twilio(config, `${service(config)}/Verifications`, {
    To: number,
    Channel: 'sms',
  })
  const sid = String(sent.body?.sid)
  if (!sent.ok || !/^VE[0-9a-f]{32}$/i.test(sid)) {
    throw unavailable()
  }
  return { sid, identity: `phone:${hash}` }
}

/** Whether this is the code that was texted. */
export const checkText = async (config: Config, sid: string, code: string) => {
  const { ok, status, body } = await twilio(
    config,
    `${service(config)}/VerificationCheck`,
    { VerificationSid: sid, Code: code },
  )
  // Twilio forgets a text once it expired or was tried too often.
  if (status === 404 || status === 429) {
    throw new ApiError(
      409,
      'not_started',
      'That code expired or was tried too often: call start_verification for a new text',
    )
  }
  if (!ok) {
    throw unavailable()
  }
  return body?.status === 'approved'
}
