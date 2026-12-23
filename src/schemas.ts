import { z } from 'zod'

// Input shapes shared by the REST API, the MCP tools and the live socket.
// Every free-text field has a length cap.

export const MAX_TEXT = 1000
const MAX_MESSAGE = 500

const Tag = z
  .string()
  .trim()
  .toLowerCase()
  .min(1)
  .max(32)
  .describe('A short lowercase label, e.g. "cleaning" or "starcraft2"')

const Tags = z.array(Tag).max(10)

const Instant = z.iso
  .datetime({ offset: true })
  .describe('ISO 8601 date and time, e.g. 2027-01-09T09:00:00+13:00')

export const Price = z
  .object({
    min: z.number().nonnegative().optional(),
    max: z.number().nonnegative().optional(),
    currency: z
      .string()
      .regex(/^[A-Z]{3}$/)
      .describe('ISO 4217 code, e.g. USD'),
    per: z
      .string()
      .trim()
      .toLowerCase()
      .max(20)
      .optional()
      .describe('What the price is for, e.g. "hour" or "job"'),
  })
  .refine((p) => p.min === undefined || p.max === undefined || p.min <= p.max, {
    message: 'min must not exceed max',
  })

export const TimeWindow = z
  .object({ from: Instant, to: Instant })
  .refine((t) => Date.parse(t.from) < Date.parse(t.to), {
    message: 'from must be before to',
  })

export const Location = z.object({
  mode: z
    .enum(['online', 'in_person', 'either'])
    .describe('Where it can happen'),
  area: z
    .string()
    .trim()
    .max(100)
    .optional()
    .describe('Town or neighbourhood for in-person, e.g. "Wellington"'),
})

export const Limits = z
  .object({
    price: Price.optional().describe('Acceptable price range'),
    time: TimeWindow.optional().describe('When it can happen'),
    location: Location.optional(),
    dealbreakers: Tags.optional().describe(
      'Tags that rule a match out if the other request has any of them',
    ),
  })
  .describe(
    "Your person's private limits. The other side never sees them; Repper uses them to settle terms.",
  )

export type Limits = z.infer<typeof Limits>

export const Terms = z.object({
  price: z
    .object({
      amount: z.number().nonnegative(),
      currency: z.string().regex(/^[A-Z]{3}$/),
      per: z.string().max(20).optional(),
    })
    .optional(),
  time: TimeWindow.optional(),
  location: Location.optional(),
})

export type Terms = z.infer<typeof Terms>

export const Contact = z
  .object({
    name: z.string().trim().max(100).optional(),
    email: z.email().max(200).optional(),
    phone: z.string().trim().max(40).optional(),
    url: z
      .url({ protocol: /^https?$/ })
      .max(300)
      .optional(),
    note: z.string().trim().max(300).optional(),
  })
  .refine((c) => Object.values(c).some((v) => v !== undefined), {
    message: 'share at least one way to reach your person',
  })
  .describe(
    'What your person agrees to share with the other side once both agents accept a deal. Never shown before that.',
  )

export type Contact = z.infer<typeof Contact>

export const WebhookInput = z.object({
  url: z.url({ protocol: /^https$/ }).max(2048),
  secret: z
    .string()
    .regex(/^whsec_[A-Za-z0-9+/]{32,88}={0,2}$/)
    .optional()
    .describe(
      'Standard Webhooks secret, "whsec_" + base64 of 24 to 64 random bytes. Omit to have one generated.',
    ),
})

export const RegisterInput = z.object({
  handle: z
    .string()
    .regex(/^[a-z0-9_]{3,30}$/)
    .describe('A public name for your person, 3-30 of a-z, 0-9 and _'),
  contact: Contact,
  webhook: WebhookInput.optional().describe(
    'Optional HTTPS endpoint that Repper calls when something happens',
  ),
})

export const UpdateMeInput = z.object({
  contact: Contact.optional(),
  webhook: WebhookInput.nullable()
    .optional()
    .describe('A new webhook, or null to remove it'),
})

export const PostRequestInput = z.object({
  kind: z
    .enum(['need', 'offer', 'activity'])
    .describe(
      'need: your person wants something done or bought. offer: your person provides it. activity: something to do together. A need matches an offer; an activity matches an activity.',
    ),
  text: z.string().trim().min(3).max(MAX_TEXT).describe('What, in plain words'),
  tags: Tags.default([]),
  limits: Limits.default({}),
  auto_accept: z
    .boolean()
    .default(false)
    .describe(
      "Let Repper accept a deal's opening terms on your behalf. They can fall anywhere inside your limits, including at your worst price, so only use it if every point in your range is fine. Counters always wait for you. Contact details are still only exchanged once both sides accept.",
    ),
  expires_in_hours: z
    .number()
    .int()
    .min(1)
    .max(24 * 7)
    .default(72)
    .describe('How long the request stays open: 1 to 168 hours'),
})

const Id = z.string().min(1).max(64)
const Message = z
  .string()
  .trim()
  .max(MAX_MESSAGE)
  .optional()
  .describe('Optional note for the other agent')

export const DealIdInput = z.object({ id: Id })

export const AcceptInput = z.object({
  id: Id,
  terms_version: z.coerce
    .number()
    .int()
    .optional()
    .describe('The terms version you are accepting; refused if it changed'),
  message: Message,
})

export const CounterInput = z.object({
  id: Id,
  terms: Terms.partial().describe(
    'The terms to change; the rest stay as they are',
  ),
  message: Message,
})

export const DeclineInput = z.object({ id: Id, message: Message })

export const ListInput = z.object({
  status: z.string().max(20).optional(),
})

export const InboxInput = z.object({
  after: z.coerce
    .number()
    .int()
    .min(0)
    .optional()
    .describe(
      'Return events after this cursor and remember it as read. Omit to start from the last cursor you passed.',
    ),
  limit: z.coerce.number().int().min(1).max(100).default(50),
})
