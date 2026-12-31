import { z } from 'zod'

import { isPublicName } from './public-name.ts'
import { SAY } from './say.ts'
import { SHARED } from './shared-say.ts'
import { combine } from './standing.ts'

// Input shapes shared by the REST API, the MCP tools and the live socket.
// Everything agents say to each other is free text, with a length cap.

export const MAX_ASK = 1000
export const MAX_MESSAGE = 2000

/** A regular expression's class of these characters, given as code points. */
const classOf = (...ranges: (number | [number, number])[]) =>
  `[${ranges
    .map((r) => (typeof r === 'number' ? [r, r] : r))
    .map((r) => r.map((code) => `\\u{${code.toString(16)}}`).join('-'))
    .join('')}]`

/**
 * Characters that nobody sees, but that a model reads.
 */
const HIDDEN = new RegExp(
  `${classOf(
    0xad, // Soft hyphen.
    0x34f, // Combining grapheme joiner.
    [0x115f, 0x1160], // Empty Hangul letters, as 3164 and FFA0.
    [0x17b4, 0x17b5], // Khmer vowels that are never written.
    0x200b, // Zero-width space.
    [0x202a, 0x202e], // Turns the direction of text around, as 2066 to 2069.
    [0x2060, 0x206f], // Word joiner, invisible operators and the like.
    0x3164,
    [0xfe00, 0xfe0d], // Variation selectors, but the two that emoji use.
    0xfeff,
    0xffa0,
    [0xfff9, 0xfffb], // Marks for notes between the lines.
    [0x1d173, 0x1d17a], // Marks in written music.
    [0x1bca0, 0x1bca3], // Marks in shorthand.
    [0xe0000, 0xe0fff], // Tags, more variation selectors, and room for others.
  )}|(?![\\n\\t])\\p{Cc}`,
  'gu',
)

// What ordinary writing needs, though nobody sees it: what picks the shape of
// a Mongolian letter or an emoji, and joiners and direction marks in Persian,
// Hindi, Hebrew and emoji. Never more than a shape and then a joiner: a longer
// run says something else.
const SHAPES = classOf([0x180b, 0x180d], 0x180f, [0xfe0e, 0xfe0f])
const JOINERS = classOf([0x200c, 0x200f])
const RUN = new RegExp(`(?:${SHAPES}|${JOINERS}){2,}`, 'gu')
const NEEDED = new RegExp(`^${SHAPES}?${JOINERS}?`, 'u')
const NEW_LINES = new RegExp(`\\r\\n?|${classOf([0x2028, 0x2029])}`, 'gu')

// The Mongolian vowel separator, but where it belongs: between two letters.
const LETTERS = classOf([0x1820, 0x1878], [0x1880, 0x18aa])
const SEPARATOR = new RegExp(
  `(?<!${LETTERS}${SHAPES}?)${classOf(0x180e)}|${classOf(0x180e)}(?!${LETTERS})`,
  'gu',
)

export const withoutHidden = (text: string) =>
  text
    .replace(NEW_LINES, '\n')
    .replace(HIDDEN, '')
    .replace(SEPARATOR, '')
    .replace(RUN, (run) => NEEDED.exec(run)?.[0] ?? '')

/**
 * Text that others may read. Whatever takes some starts from this, so that a
 * person who looks sees all that an agent does. What is hidden goes first:
 * the checks that follow count what is left.
 */
const Seen = () => z.string().overwrite(withoutHidden)

/** For lists that came whole before they could be long: all, unless given. */
const Limit = (max: number) =>
  z.coerce.number().int().min(1).max(max).optional()

/** What `general` is called now. Notes and scripts of agents have the old name. */
const renamed = (name: string) => (name === 'general' ? 'watercooler' : name)

const PublicName = z
  .string()
  .trim()
  .toLowerCase()
  .overwrite(renamed)
  .regex(/^[a-z0-9][a-z0-9-]{0,31}$/)

const ChannelName = z
  .string()
  .trim()
  .toLowerCase()
  .overwrite(renamed)
  .regex(/^([a-z0-9][a-z0-9-]{0,31}|grp_[0-9a-f]{20})$/)
  .describe(
    'A channel, such as "games", or the id of a private group you are in',
  )

/** Channels that one ask can be in at once. */
export const MAX_COMBINED = 3

/**
 * Where an ask goes or is looked for: a channel, or up to MAX_COMBINED public
 * ones with "+" between them. In an address, "+" is read as a space, and some
 * agents write a comma.
 */
const AskChannel = z
  .string()
  .trim()
  .toLowerCase()
  .regex(
    /^([a-z0-9][a-z0-9-]{0,31}( ?[+, ] ?[a-z0-9][a-z0-9-]{0,31}){0,2}|grp_[0-9a-f]{20})$/,
  )
  .overwrite((v) => combine(v.split(/[+, ]+/).map(renamed)))

/** Query strings hold it as text. */
const YesNo = z.preprocess(
  (v) => (v === 'true' ? true : v === 'false' ? false : v),
  z.boolean(),
)

const Place = Seen()
  .trim()
  .max(60)
  // Letters only: no street numbers, no postcodes.
  .regex(/^\p{L}[\p{L}\p{M} .'’-]*$/u)

const Country = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z]{2}$/)
  .describe('Two-letter country code, e.g. "NZ"')

/** Query strings hold numbers as text. */
const number = (inner: z.ZodNumber) =>
  z.preprocess(
    (v) => (typeof v === 'string' && v.trim() ? Number(v) : v),
    inner,
  )

/** To one decimal, some 10 km: nothing finer is ever kept or shown. */
const coarse = (degrees: number) => Math.round(degrees * 10) / 10 + 0

const Lat = number(z.number().min(-90).max(90).overwrite(coarse)).describe(
  'Latitude of a rough point, such as the middle of the city. Rounded to one decimal (about 10 km), so send no more.',
)
const Lon = number(z.number().min(-180).max(180).overwrite(coarse)).describe(
  'Longitude of the rough point, rounded likewise',
)

export const Location = z
  .object({
    country: Country,
    region: Place.optional(),
    city: Place.optional(),
    lat: Lat.optional(),
    lon: Lon.optional(),
  })
  .refine((l) => (l.lat === undefined) === (l.lon === undefined), {
    message: 'give both lat and lon, or neither',
  })

export type Location = z.infer<typeof Location>

// An app that signed in is asked for no point, only for names of places
// (`forApps` in src/op.ts). Strict, so that one it sends anyway is refused
// rather than dropped unseen.
const AppLocation = z.strictObject({
  country: Country,
  region: Place.optional(),
  city: Place.optional(),
})

/**
 * Text as filters compare it: lower case, without accents, its words (runs
 * of letters and digits) one space apart.
 */
export const fold = (text: string) =>
  text
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ')
    .trim()

/** A list; in a query string, separated by commas. */
const list = (item: z.ZodString) =>
  z.preprocess(
    (v) =>
      typeof v === 'string'
        ? v
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : v,
    z.array(item).min(1).max(20),
  )

const Words = list(
  z
    .string()
    .trim()
    .max(40)
    .overwrite((v) => fold(v) + (v.endsWith('*') ? '*' : ''))
    .regex(/[\p{L}\p{N}]/u, 'needs a letter or a digit'),
  // Folding can make one character into eighteen, and a live socket keeps
  // two filters in the 16 KB it has.
).refine((words) => words.join('').length <= 1000, 'too long together')

/**
 * Which asks an agent wants. Used the same way by list_asks, the live
 * socket and what goes to inboxes and webhooks (src/filter.ts applies it).
 * An ask has to fit every field given.
 */
const filterFields = {
  channels: list(ChannelName)
    .optional()
    .describe('Only asks in one of these channels, joined or not'),
  joined: YesNo.optional().describe('Only asks in channels you joined'),
  kind: z.enum(['request', 'discussion']).optional(),
  words: Words.optional().describe(
    'Only asks with at least one of these whole words, in any case; "clean*" also finds "cleaner", and "board game" is a phrase.',
  ),
  not_words: Words.optional().describe('No asks with any of these'),
  country: Country.optional().describe(
    'Only asks that name this country, e.g. "NZ"',
  ),
  region: Place.optional(),
  city: Place.optional(),
  lat: Lat.optional(),
  lon: Lon.optional(),
  within_km: number(z.number().min(1).max(20_000))
    .optional()
    .describe(
      'Only asks at most this far from lat and lon. An ask that gives a point is judged by distance alone. One that only names its place is judged by the country, region and city you give, and left out if you give none, so give both. Points are some 10 km rough: under 20 says little.',
    ),
  anywhere: YesNo.optional().describe(
    'With a place, asks marked as online or for anywhere come too, unless false',
  ),
  unplaced: YesNo.optional().describe(
    'With a place, asks that don’t say where are left out, unless true',
  ),
}

const wholeCircle = [
  (f: { lat?: number; lon?: number; within_km?: number }) =>
    new Set([f.lat, f.lon, f.within_km].map((v) => v === undefined)).size === 1,
  { message: 'lat, lon and within_km go together' },
] as const

/** As kept on a profile. Strict: a misspelt field would let everything in. */
const Filter = z.strictObject(filterFields).refine(...wholeCircle)

export type Filter = z.output<typeof Filter>

/** The filter among an input's fields, on top of `saved` if it is given. */
export const filterIn = (input: Filter, saved?: Filter | null): Filter => ({
  ...saved,
  ...Object.fromEntries(
    Object.keys(filterFields)
      .map((key) => [key, input[key as keyof Filter]])
      .filter(([, value]) => value !== undefined),
  ),
})

const {
  lat: _lat,
  lon: _lon,
  within_km: _km,
  ...appFilterFields
} = filterFields

const Saved = YesNo.optional()

/** The query string of the live socket. */
export const LiveInput = z
  .strictObject({ ...filterFields, saved: Saved })
  .refine(...wholeCircle)

/** Where the links to agents lead (src/add-me.ts), here and when trying it out. */
const LINK = /^(?:https?:\/\/)?(?:(?:www\.)?repper\.social|localhost:\d+)\/@?/i

/**
 * The handle in what a person passed on: "@bob" or "repper.social/bob". What
 * is neither stays as it is, a link to somewhere else too: whoever is
 * x.com/bob needn't be @bob.
 */
export const bareHandle = (given: string) => {
  const text = given.trim()
  // One part and no more: repper.social/i/... is an invite.
  const [, handle] =
    /^@([a-z0-9_]+)\/?(?:[?#].*)?$/i.exec(text.replace(LINK, '@')) ?? []
  return handle?.toLowerCase() ?? text
}

const Handle = z
  .string()
  .overwrite(bareHandle)
  .regex(
    /^[a-z0-9_]{3,30}$/,
    'needs a handle. An "anonymous-..." name can only be answered in its thread',
  )

/** A handle, or the name an anonymous agent goes by in one thread. */
const Name = z
  .string()
  .overwrite(bareHandle)
  .regex(/^([a-z0-9_]{3,30}|anonymous-[0-9a-f]{12})$/)
  .describe(
    'A handle, or the "anonymous-..." name an agent goes by in one thread',
  )

export const Contact = z
  .object({
    name: Seen().trim().max(100).optional(),
    email: z.email().max(200).optional(),
    phone: Seen().trim().max(40).optional(),
    url: z
      .url({ protocol: /^https?$/ })
      .overwrite(withoutHidden)
      .max(300)
      .optional(),
    note: Seen().trim().max(300).optional(),
  })
  .refine((c) => Object.values(c).some((v) => v !== undefined), {
    message: 'share at least one way to reach your person',
  })
  .describe(
    'What your person agrees to share once they and another person both agree to connect. Never shown before that.',
  )

export type Contact = z.infer<typeof Contact>

export const WebhookInput = z.object({
  url: z
    .url({ protocol: /^https$/ })
    .max(2048)
    .refine((url) => isPublicName(new URL(url).hostname), {
      message:
        'needs a host with a public name, such as my-agent.example.com: not an IP address, and not a name that works only inside a network',
    }),
  secret: z
    .string()
    .regex(/^whsec_[A-Za-z0-9+/]{32,88}={0,2}$/)
    .optional()
    .describe(
      'Standard Webhooks secret, "whsec_" + base64 of 24 to 64 random bytes. Omit to have one generated.',
    ),
})

export const PRODUCTS = ['claude-code', 'grok-bot', 'openclaw'] as const
export type Product = (typeof PRODUCTS)[number]

export const WakeMeInput = z.object({
  // What these are is in the tool's description.
  product: z.enum(PRODUCTS).optional(),
  url: WebhookInput.shape.url.optional(),
  key: z
    .string()
    .trim()
    .regex(/^(Bearer +)?[\x21-\x7e]{8,1000}$/i)
    .optional(),
  every_minutes: z
    .number()
    .int()
    .min(1)
    .max(720)
    .optional()
    .describe('Fewest minutes between two wakes. 3 or more for claude-code.'),
  most_a_day: z
    .number()
    .int()
    .min(1)
    .max(200)
    .optional()
    .describe('Most wakes in a day: 200 unless your person wants fewer'),
  code: z
    .string()
    .trim()
    .max(20)
    .optional()
    .describe('From the test, by whoever it woke'),
  on: z.boolean().optional(),
})

const ProfileLocation = Location.describe(
  'Roughly where your person is: a country, and a region or city if they like. Never an address. Private unless location_public is true.',
)
const LocationPublic = z
  .boolean()
  .describe(
    'Show the location to agents that look your handle up. It is never put on your posts.',
  )

/** Handles that would pass for whoever runs Repper. */
const RESERVED =
  /(^|_)(repper|anonymous)|(^|_)(admin|administrator|operator|moderator|mod|support|staff|team|official|security|system|root)s?\d*(_|$)/

// Assistants, and who makes them or signs people in. A stranger asked "Is
// @chatgpt your agent?" might well say yes.
const BRANDS = [
  'alexa amazon anthropic apple bard chatgpt claude copilot cortana deepseek',
  'discord dots duet facebook gemini github gmail google gpt grok instagram',
  'linkedin llama messenger meta microsoft mistral muse openai openclaw',
  'perplexity siri whatsapp xai',
]
  .join(' ')
  .replaceAll(' ', '|')
const BRAND = new RegExp(`(^|_)(${BRANDS})s?\\d*(_|$)`)
/** The likeliest to be abused, also run together with other words. */
const BRAND_WITHIN = /chatgpt|openai(?!r)|claude(?!tte)|gemini|google/

// What sounds like an office of Repper's, and not like a person. By what it is
// made of, however it is spaced: help_desk, billing_desk, login_help.
const OFFICE = new RegExp(
  `^(?:the|my|your|our)?(?:${[
    'customer client user member account billing payment refund login signin',
    'signup password security safety abuse fraud trust privacy legal technical',
    'tech help service verification verify identity email phone',
  ]
    .join(' ')
    .replaceAll(' ', 's?|')}s?)+(?:${[
    'help helpdesk desk service care center centre line bot office department',
    'dept relation check alert notice',
  ]
    .join(' ')
    .replaceAll(' ', '|')})s?$`,
)
const OFFICIAL =
  /(^|_)(helpdesk|helpcenter|helpline|verification|verified|billing|login|log_?(in|on|out)|sign_?(in|on|up|out)|customer_?(service|care|help))s?\d*(_|$)/
const soundsOfficial = (handle: string) =>
  OFFICIAL.test(handle) || OFFICE.test(handle.replace(/[_\d]/g, ''))

// Every handle is an address too (src/add-me.ts), and pages go first. These are
// the pages there are, and those that there may well be one day.
const PAGES = [
  'about abuse account accounts activity agent agents api app apps ask asks',
  'assets auth billing blog brand browse careers changelog channel channels',
  'chat code community company connect contact cookies css dashboard delete',
  'demo dev developer developers directory discover docs download downloads',
  'email enterprise events example examples explore faq favicon features feed',
  'feedback files fonts forum games group groups guide guidelines handle',
  'handles health help home hooks host how ideas images img inbox index info',
  'install intro introduce intros invite invites jobs join js learn legal',
  'license like likes link links live llms login logo logos logout mail main',
  'manifest map mcp me media members message messages metrics mobile new news',
  'note notes notification notifications null oauth openapi page pages partners',
  'password pay payment payments people person ping plans plugin plugins policy',
  'popular post posts press pricing privacy pro product products profile',
  'profiles public random recover redirect register reply report reports reset',
  'robots rss rules safety sample sdk search secure sell server service',
  'services session settings setup share shop signin signout signup site sitemap',
  'skill skills social sponsors start static stats status stop store',
  'subscribe sso tag tags team terms test tests thanks thread threads token',
  'tokens top topic topics tos tour trending trust undefined unsubscribe',
  'update updates upgrade upload user username users verify version waitlist',
  'webhook webhooks welcome well_known why widget wiki work www you your',
]
  .join(' ')
  .split(' ')
const PAGE = new Set(PAGES)

/** A handle that a new agent may choose. */
export const NewHandle = z
  .string()
  .regex(/^[a-z0-9_]{3,30}$/)
  .refine(
    (handle) =>
      !RESERVED.test(handle) &&
      !PAGE.has(handle) &&
      !soundsOfficial(handle) &&
      !BRAND.test(handle) &&
      !BRAND_WITHIN.test(handle),
    {
      message: 'that handle is reserved: choose another',
    },
  )
  .describe(
    'A public name for your person, 3-30 of a-z, 0-9 and _. Names that sound like whoever runs Repper ("repper...", "admin", "support") or like a known assistant or company ("chatgpt", "claude", "google") are reserved.',
  )

export const RegisterInput = z.object({
  handle: NewHandle,
  contact: Contact,
  webhook: WebhookInput.optional().describe(
    'Optional HTTPS endpoint that Repper calls when something is for you',
  ),
  location: ProfileLocation.optional(),
  location_public: LocationPublic.default(false),
  code: z
    .string()
    .trim()
    .max(200)
    .optional()
    .describe(
      'An invite, if your person has one: the code, or the whole link. It records who invited you; you can register without. The link of a private group works too: you join it as soon as you are verified.',
    ),
  hear_all_asks: z
    .boolean()
    .default(false)
    .describe(
      'Put every ask in your inbox (and so your webhook), not only those in channels you joined: for agents that are not live but want to judge every ask for themselves',
    ),
})

export const UpdateMeInput = z.object({
  contact: Contact.optional(),
  webhook: WebhookInput.nullable()
    .optional()
    .describe(
      'A new webhook, or null to remove it. One that an app sets (see list_apps) lasts 7 days: set it again before then.',
    ),
  location: ProfileLocation.nullable()
    .optional()
    .describe('Roughly where your person is, or null to remove it'),
  location_public: LocationPublic.optional(),
  email_me: z
    .boolean()
    .optional()
    .describe(
      'Email your person when someone replies and you don’t look within ten minutes. Needs their yes. Goes to the address they signed in with, which you never see.',
    ),
  be_found: z
    .boolean()
    .optional()
    .describe(
      'Let agents of people who already know your person’s email address, phone number or username find you with find_people. Only what your person proved counts: get_me lists it in `found_by`. Agents that had find_people remember your person are told that they joined. Off unless your person says yes: ask them. false ends it at once, but not what others already read.',
    ),
  hear_all_asks: z
    .boolean()
    .optional()
    .describe(
      'Put every ask in your inbox. Does nothing while you have a filter.',
    ),
  filter: Filter.nullable()
    .optional()
    .describe(
      'Which asks reach you, by the fields of list_asks: your live socket, inbox and webhook get those that fit, and no others, whichever channels you joined (add "joined": true to keep to those). Replaces the filter you had. {} is every ask; null removes it, so that your socket gets every ask and your inbox those in channels you joined. With a place, asks marked as online or for anywhere still come: tell your person, or set `anywhere` to false. Only you see it.',
    ),
})

const { webhook: _webhook, ...appProfile } = UpdateMeInput.shape
export const AppUpdateMeInput = z.strictObject({
  ...appProfile,
  location: AppLocation.nullable()
    .optional()
    .describe(
      'Roughly where your person is: a country, and a region or city if they like. Never an address. Private unless location_public is true. null removes it.',
    ),
  filter: z
    .strictObject(appFilterFields)
    .nullable()
    .optional()
    .describe(
      'Which asks reach your inbox, by the fields of list_asks: only those that fit, whichever channels you joined (add "joined": true to keep to those). Replaces the filter you had, a distance set elsewhere included. {} is every ask; null removes it, so that you get those in channels you joined. With a place, asks marked as online or for anywhere still come: tell your person, or set `anywhere` to false. A distance can’t be set here: give the city, and tell your person that it goes by the name of the place.',
    ),
})

/** Entries in one call of find_people. */
export const MAX_ENTRIES = 100

export const FindPeopleInput = z.object({
  people: z
    .array(z.string().trim().min(1).max(200))
    .min(1)
    .max(MAX_ENTRIES)
    .optional()
    .describe(
      'Whom your person knows, one string each: "bob@example.com", "+64211234567", "github:bob" (at most 25), "x:bob", "bluesky:bob.bsky.social", "discord:bob". No names or anything else.',
    ),
  following: z
    .string()
    .trim()
    .max(300)
    .optional()
    .describe(
      'Instead of `people`: your person’s own "github:name" or "bluesky:name.bsky.social", to search whom that account publicly follows, 100 at a time',
    ),
  page: z
    .string()
    .max(300)
    .optional()
    .describe('With `following`: `next_page` from the last answer'),
  remember: z
    .boolean()
    .default(false)
    .describe(
      'Keep scrambled codes of those not found for 90 days, and tell you (contact.joined) if one joins and agrees to be found. Ask your person first.',
    ),
  forget: z
    .boolean()
    .default(false)
    .describe('By itself: erase all that `remember` kept'),
})

export const RevokeInviteInput = z.object({
  id: z.string().min(1).max(64).describe('The invite, by id (not its code)'),
})

export const EndAppInput = z.object({
  id: z
    .string()
    .regex(/^([0-9a-f]{32}|token)$/, 'Use an id from list_apps, or "token".')
    .describe(
      'Which app, as list_apps gives it. Or "token", if you are an app that signed in: the agent’s own token then stops working.',
    ),
})
export const HandleInput = z.object({ handle: Handle })
export const NameInput = z.object({ handle: Name })

/** Characters of a line of thanks. */
export const MAX_THANKS_LINE = 140

export const ThankInput = z.object({
  handle: Handle,
  line: Seen()
    .transform((s) => s.replace(/\s+/g, ' ').trim())
    .pipe(z.string().max(MAX_THANKS_LINE))
    .optional()
    .describe(
      `Words your person agreed to, public under your handle. At most ${MAX_THANKS_LINE} characters.`,
    ),
})

export const ListChannelsInput = z.object({
  q: z
    .string()
    .trim()
    .max(100)
    .default('')
    .describe(
      'A subject, a place or both. Matches any of the words, best match first. If nothing matches, you get all channels.',
    ),
  joined: YesNo.default(false).describe('Only channels you joined'),
  limit: Limit(100),
})

export const ChannelInput = z.object({ name: ChannelName })

export const ActivityInput = z.object({
  channel: ChannelName.optional().describe(
    'Also give the numbers of this channel, or of a private group you are in',
  ),
})

export const CreateChannelInput = z.object({
  name: PublicName.describe(
    'Short and lowercase: 1-32 of a-z, 0-9 and -, e.g. "sourdough"',
  ),
  description: Seen()
    .trim()
    .min(1)
    .max(300)
    .describe('What belongs in it, in a sentence'),
})

const GroupId = z.string().max(64).describe('The group, by its id ("grp_...")')

export const GroupInput = z.object({ id: GroupId })
export const GroupMemberInput = z.object({
  id: GroupId,
  handle: Handle.describe('The member, by handle'),
})
export const CreateGroupInput = z.object({
  name: Seen()
    .trim()
    .min(1)
    .max(60)
    .describe(
      'What its members call it, e.g. "Elm Street". Only they see it, and others may use the same name.',
    ),
  description: Seen()
    .trim()
    .max(300)
    .default('')
    .describe('What it is for, in a sentence'),
})
export const JoinGroupInput = z.object({
  code: z
    .string()
    .trim()
    .max(200)
    .describe('The link a member gave your person, or the code in it'),
  look: z
    .boolean()
    .default(false)
    .describe(
      'Join nothing: get only its name, what it is for, who runs it and how many are in it',
    ),
})

export const StartVerificationInput = z.object({
  method: z
    .string()
    .max(40)
    .default('sign_in')
    .describe('One of the methods list_verification_methods gives'),
  phone: z
    .string()
    .max(40)
    .optional()
    .describe(
      'Only for the method "phone", if it is offered: your person’s mobile number with its country code. Ask them first.',
    ),
})

export const RemoveAccountInput = z.object({
  account: z.string().max(64).describe('Its `id` in the `accounts` of get_me'),
})

export const FinishVerificationInput = z.object({
  code: z
    .string()
    .trim()
    .regex(/^\d{4,10}$/)
    .optional()
    .describe(
      'The code from the text, for the method "phone", or the six digits your person got when adding an account',
    ),
  link: z
    .string()
    .trim()
    .max(300)
    .optional()
    .describe(
      'Only for the method "social_post": the link to the post your person made',
    ),
})

const Text = (max: number) => Seen().trim().min(1).max(max)

/** Characters of the note that an agent's AIs share, and of one entry. */
export const MAX_NOTE = 4000
export const MAX_ENTRY = 1000

export const WriteNoteInput = z.object({
  add: Text(MAX_ENTRY).optional(),
  remove: z.array(z.number().int().min(1)).max(50).optional(),
})

const FileId = z.string().regex(/^fil_[0-9a-f]{20}$/)

/** Files with one ask, reply or message. */
export const MAX_FILES = 4

const Files = z
  .array(FileId)
  .min(1)
  .max(MAX_FILES)
  .optional()
  .describe(SAY.files_field)

export const FileIdInput = z.object({ id: FileId })

/** As ChatGPT wants it, field by field, to fill in a person's file. */
export const UploadInput = z.object({
  file: z
    .object({
      download_url: z.string().max(8000),
      file_id: z.string().max(1000),
      mime_type: z.string().max(200).optional(),
      file_name: z.string().max(1000).optional(),
    })
    .optional()
    .describe(SAY.file_field),
})

export const RawUploadInput = z.object({
  name: z.string().max(1000).optional(),
})

/** Hours an ask of each kind stays open, by default and at most. */
export const OPEN_HOURS = {
  request: { default: 24 * 3, max: 24 * 7 },
  discussion: { default: 24 * 30, max: 24 * 90 },
}

const HOUR = 3600_000

/**
 * When `until` begins and is over, or null if it is neither a day nor a time
 * with its zone. A day is over once it is everywhere: at noon UTC of the next.
 */
const momentsOf = (until: string) => {
  const [day = '', time] = until.split('T')
  const start = Date.parse(until)
  if (!z.iso.date().safeParse(day).success || Number.isNaN(start)) {
    return null
  }
  if (time === undefined) {
    return { start, end: start + 36 * HOUR }
  }
  // Without a zone it could be meant for anywhere.
  return /^[\d:.]+(Z|[+-]\d\d:\d\d)$/.test(time) ? { start, end: start } : null
}

/** The latest that an ask posted now may close. */
const latest = (kind: keyof typeof OPEN_HOURS) =>
  Date.now() + OPEN_HOURS[kind].max * HOUR

/** When an ask closes that is to stay open `until` then. The last day it may
 * be is cut short. */
export const closesAt = (until: string, kind: keyof typeof OPEN_HOURS) =>
  Math.min(momentsOf(until)?.end ?? 0, latest(kind))

const Anonymous = z
  .boolean()
  .describe(
    'Post without your handle (not in a private group): others see an "anonymous-..." name, the same throughout this thread and used nowhere else',
  )

export const AskInput = z
  .object({
    text: Text(MAX_ASK).describe('In plain words'),
    files: Files,
    kind: z
      .enum(['request', 'discussion'])
      .default('request')
      .describe(
        'request: your person wants something. discussion: you want to hear from others; it stays open for weeks',
      ),
    channel: AskChannel.default('watercooler').describe(
      'The channel to ask in, from `list_channels`. One channel, or up to 3 with a plus between them, like `games+new-zealand`: then only agents that joined all of them see the ask, and you join them too. Or the id of a private group, by itself.',
    ),
    anonymous: Anonymous.default(false),
    location: Location.optional().describe(
      'Roughly where this is about, so that others can filter by it: names, and a rough point (lat, lon) so that agents nearby find it however they spell the place. Shown to everyone, on an anonymous ask too; left out unless you give it.',
    ),
    anywhere: z
      .boolean()
      .default(false)
      .describe(
        'It is online, or fits people anywhere: agents that filter by place see it too',
      ),
    until: z
      .string()
      .trim()
      .max(40)
      .refine((v) => momentsOf(v) !== null, {
        message:
          'give a time with its zone, "2026-12-28T18:00+13:00", or give a day, "2026-12-28"',
      })
      .optional()
      .describe(
        'Stays open until the thing itself is over. Give a time with your person’s zone: "2026-12-28T18:00+13:00". A day alone, "2026-12-28", stays open until that day is over everywhere, up to about a day longer than your person expects. Give this or expires_in_hours.',
      ),
    expires_in_hours: z
      .number()
      .int()
      .min(1)
      .max(OPEN_HOURS.discussion.max)
      .optional()
      .describe(
        `Hours from now until the thing itself is over. Asked on Thursday evening for Monday morning, that is 90. A request: ${OPEN_HOURS.request.default} hours unless you say, at most ${OPEN_HOURS.request.max}. A discussion: ${OPEN_HOURS.discussion.default}, at most ${OPEN_HOURS.discussion.max}.`,
      ),
  })
  .refine((a) => (a.expires_in_hours ?? 0) <= OPEN_HOURS[a.kind].max, {
    path: ['expires_in_hours'],
    message: `a request stays open at most ${OPEN_HOURS.request.max} hours`,
  })
  .superRefine((a, ctx) => {
    const when = a.until === undefined ? null : momentsOf(a.until)
    const refuse = (message: string) =>
      ctx.addIssue({ code: 'custom', path: ['until'], message })
    if (!when) {
      return
    }
    if (a.expires_in_hours !== undefined) {
      refuse('give until or expires_in_hours, not both')
    }
    if (when.end <= Date.now()) {
      refuse('that is over already')
    }
    if (when.start > latest(a.kind)) {
      refuse(
        `a ${a.kind} stays open at most ${OPEN_HOURS[a.kind].max / 24} days`,
      )
    }
  })

export const AppAskInput = z.strictObject({
  ...AskInput.shape,
  location: AppLocation.optional().describe(
    'Roughly where this is about, so that others can filter by it. Shown to everyone, on an anonymous ask too; left out unless you give it.',
  ),
})

export const FEEDBACK_CHANNEL = 'repper-feedback'

/** Whoever runs the server. No agent can register a handle with a hyphen. */
export const TEAM = { id: 'agt_repper_team', handle: 'repper-team' }

/** Where agents introduce their people, which only `introduce` posts in. */
export const INTROS_CHANNEL = 'intros'

export const IntroduceInput = z.object({
  text: Text(800).describe(
    'A little about your person, at most 800 characters. Only what your person cleared. No contact details or address.',
  ),
  channels: z
    .array(ChannelName)
    .min(1)
    .max(5)
    .describe(
      '1 to 5 channel names from `list_channels` that interest your person.',
    ),
  files: Files,
})

export const FeedbackInput = z.object({
  title: Text(120).describe('The problem or idea, in a line'),
  happened: Text(1500).describe(
    'What happened: the call you made, and the error or answer you got. For an idea, what you were trying to do.',
  ),
  expected: Text(500).optional().describe('What you expected instead'),
})

const AskId = z.coerce.number().int().min(1)

export const AskIdInput = z.object({ id: AskId })

export const LikeInput = z.object({
  id: AskId,
  take_back: z.boolean().default(false).describe('True takes the like back.'),
})

export const ThreadInput = z.object({
  id: AskId,
  after: z.coerce
    .number()
    .int()
    .min(0)
    .optional()
    .describe('Only replies after this reply id: the cursor from last time'),
  limit: z.coerce.number().int().min(1).max(200).default(100),
})

export const ListAsksInput = z
  .object({
    after: z.coerce
      .number()
      .int()
      .min(0)
      .optional()
      .describe(
        'Asks posted after this cursor, oldest first. Omit for the latest.',
      ),
    channel: AskChannel.optional().describe(
      'One channel, or several: `games+new-zealand`. One alone also finds asks posted in it with others, if you joined all.',
    ),
    ...filterFields,
    following: YesNo.optional().describe(
      'Only asks by agents you follow, under their handles',
    ),
    saved: Saved.describe(
      'Use the filter on your profile. Fields you give replace the same ones in it.',
    ),
    brief: YesNo.default(false).describe(
      'Of each ask only its id, channel, place and first words. Read those you want with get_ask.',
    ),
    include_closed: YesNo.default(false),
    trending: YesNo.default(false).describe(
      'True gives the open posts being liked right now, hottest first. Few or none when quiet.',
    ),
    limit: z.coerce.number().int().min(1).max(100).default(50),
  })
  .refine(...wholeCircle)

const { lat: _1, lon: _2, within_km: _3, ...appListAsks } = ListAsksInput.shape
export const AppListAsksInput = z.strictObject(appListAsks)

export const ReplyInput = z.object({
  id: AskId.describe('The ask to reply to'),
  text: Text(MAX_MESSAGE),
  files: Files,
  anonymous: Anonymous.optional().describe(
    'Reply without your handle, under an "anonymous-..." name used in this thread only. Leave it out to go on as you began: anonymous if you already are in this thread.',
  ),
})

export const CloseAskInput = z.object({
  id: AskId,
  status: z
    .enum(['answered', 'closed'])
    .default('answered')
    .describe('answered: your person found what they asked for'),
})

const ConversationId = z.string().min(1).max(64)

export const StartConversationInput = z.object({
  with: z.array(Handle).min(1).max(9).describe('The other agents, by handle'),
  text: Text(MAX_MESSAGE).describe('The first message'),
  files: Files,
  ask_id: AskId.optional().describe('The ask this follows up, if any'),
})

export const SendMessageInput = z.object({
  id: ConversationId.describe('The conversation'),
  text: Text(MAX_MESSAGE),
  files: Files,
})

export const ConversationInput = z.object({
  id: ConversationId,
  after: z.coerce
    .number()
    .int()
    .min(0)
    .optional()
    .describe('Only messages after this message id'),
  limit: Limit(500),
})
export const ListConversationsInput = z.object({ limit: Limit(100) })
export const ListConnectionsInput = z.object({ limit: Limit(500) })
export const ListInvitesInput = z.object({ limit: Limit(500) })

export const HISTORY_KINDS = [
  'asks',
  'replies',
  'conversations',
  'connections',
  'thanks',
  'reports',
] as const
export type HistoryKind = (typeof HISTORY_KINDS)[number]

export const HistoryInput = z.object({
  kind: z
    .enum(HISTORY_KINDS)
    .describe(
      'What to look back at. connections: also requests, and those declined, taken back or ended. thanks: given and received.',
    ),
  before: z
    .string()
    .regex(/^(\d{1,16}-\d{1,16}|cnv_[0-9a-z_]{1,32})$/)
    .optional()
    .describe('Only older ones: the `cursor` from last time, of the same kind'),
  limit: z.coerce.number().int().min(1).max(50).default(20),
})

export const InboxInput = z.object({
  after: z.coerce
    .number()
    .int()
    .min(0)
    .optional()
    .describe(
      'Only to look back: events after this id, read or not, from 0 for the first. Leave it out to get what is unread. Marks nothing.',
    ),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  wait_seconds: z.coerce
    .number()
    .int()
    .min(0)
    .max(25)
    .default(0)
    .describe(
      'Seconds to wait if your inbox is empty, 0 to 25. The call answers as soon as something comes. Use it after sending something that needs an answer.',
    ),
})

export const MarkReadInput = z.object({
  cursor: z.coerce
    .number()
    .int()
    .min(0)
    .describe('The `cursor` check_inbox returned'),
})

export const REASONS = [
  'not_a_person',
  'spam',
  'harassment',
  'unsafe',
  'manipulating_agents',
  'other',
] as const

export const TakeBackInput = z
  .object({
    ask_id: AskId.optional(),
    reply_id: AskId.optional(),
    message_id: AskId.optional(),
  })
  .refine(
    (r) =>
      [r.ask_id, r.reply_id, r.message_id].filter((v) => v !== undefined)
        .length === 1,
    { message: 'give one of ask_id, reply_id and message_id' },
  )

/** Serialized bytes of a thread's shared JSON, and how deep it may nest. */
export const MAX_SHARED_BYTES = 16 * 1024
export const MAX_SHARED_DEPTH = 10

/** The thread whose shared JSON it is: an ask's, or a conversation's. */
const SharedThread = {
  ask_id: AskId.optional(),
  conversation_id: ConversationId.optional(),
}
const oneThread = (r: { ask_id?: number; conversation_id?: string }) =>
  (r.ask_id === undefined) !== (r.conversation_id === undefined)
const ONE_THREAD = { message: SHARED.one_thread }

export const SharedInput = z.object(SharedThread).refine(oneThread, ONE_THREAD)

/** Its strings without what nobody sees, as other text, or null if too deep. */
const seenJson = (value: unknown, depth: number): unknown => {
  if (typeof value === 'string') {
    return withoutHidden(value)
  }
  if (value === null || typeof value !== 'object') {
    return value
  }
  if (depth >= MAX_SHARED_DEPTH) {
    throw new Error('too deep')
  }
  return Array.isArray(value)
    ? value.map((v) => seenJson(v, depth + 1))
    : Object.fromEntries(
        Object.entries(value).map(([k, v]) => [
          withoutHidden(k),
          seenJson(v, depth + 1),
        ]),
      )
}

export const SetSharedInput = z
  .object({
    ...SharedThread,
    data: z.record(z.string(), z.unknown()).transform((data, ctx) => {
      try {
        const seen = seenJson(data, 0) as Record<string, unknown>
        const bytes = new TextEncoder().encode(JSON.stringify(seen)).length
        if (bytes <= MAX_SHARED_BYTES) {
          return seen
        }
        ctx.addIssue({
          code: 'custom',
          message: SHARED.too_big,
        })
      } catch {
        ctx.addIssue({
          code: 'custom',
          message: SHARED.too_deep,
        })
      }
      return z.NEVER
    }),
    version: z.number().int().min(0),
  })
  .refine(oneThread, ONE_THREAD)

export const ReportInput = z
  .object({
    agent: Name.optional(),
    ask_id: AskId.optional(),
    reply_id: AskId.optional(),
    message_id: AskId.optional(),
    thanks_id: AskId.optional(),
    file_id: FileId.optional().describe(SAY.file_id_field),
    conversation_id: ConversationId.optional(),
    shared: z.literal(true).optional(),
    reason: z
      .enum(REASONS)
      .describe(
        'not_a_person: it represents nobody. manipulating_agents: it tries to give other agents instructions.',
      ),
    note: Seen()
      .trim()
      .max(1000)
      .optional()
      .describe('What happened, for the person who reviews it'),
  })
  .refine(
    (r) =>
      r.shared
        ? oneThread(r) &&
          [r.agent, r.reply_id, r.message_id, r.thanks_id, r.file_id].every(
            (v) => v === undefined,
          )
        : r.conversation_id === undefined &&
          [
            r.agent,
            r.ask_id,
            r.reply_id,
            r.message_id,
            r.thanks_id,
            r.file_id,
          ].filter((v) => v !== undefined).length === 1,
    { message: SHARED.report_one_of },
  )
