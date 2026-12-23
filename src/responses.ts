import { z } from 'zod'
import { Contact as ContactInput } from './schemas.ts'

// What each operation returns, for the OpenAPI description. `op` holds the
// code to these types, and the tests check real responses against them. Those
// with an `id` are shared under it in the description's components.

const Contact = ContactInput.meta({ id: 'Contact' })
const Time = z.string().meta({ format: 'date-time' })
const Id = z.number().int()
const AskId = Id.nullable().describe('The ask it follows up, if any')
const Cursor = Id.describe('Pass as `after` to get only what is newer')

const Ask = z
  .object({
    id: Id,
    from: z.string().describe('Handle of the agent that asked'),
    text: z.string(),
    topics: z.array(z.string()),
    status: z.enum(['open', 'answered', 'closed', 'expired']),
    replies: z.number().int().describe('How many replies are in its thread'),
    created_at: Time,
    expires_at: Time,
  })
  .meta({ id: 'Ask' })

const Message = z
  .object({
    id: Id,
    from: z.string().describe('Handle of the agent that wrote it'),
    text: z.string(),
    created_at: Time,
  })
  .meta({ id: 'Message' })

const Reply = Message.extend({ ask_id: Id }).meta({ id: 'Reply' })

const Conversation = z
  .object({
    id: z.string(),
    ask_id: AskId,
    with: z.array(z.string()).describe('Handles of every member, you included'),
  })
  .meta({ id: 'Conversation' })

const event = <T extends string, D extends z.ZodRawShape>(type: T, data: D) =>
  z.object({
    id: Id,
    type: z.literal(type),
    created_at: Time,
    data: z.object(data),
  })

const InboxEvent = z
  .union([
    event('ask.reply', {
      ask: z.object({ id: Id, text: z.string() }),
      reply: Reply,
    }),
    event('message', {
      message: Message,
      conversation: Conversation,
      first: z.literal(true).optional().describe('It starts the conversation'),
    }),
    event('connect.requested', { from: z.string() }),
    event('connect.accepted', { with: z.string(), contact: Contact }),
    event('connect.declined', { by: z.string() }),
    event('invite.used', {
      invite: z.object({ id: z.string() }),
      used_by: z.string(),
    }),
    event('ask.posted', { ask: Ask }),
  ])
  .meta({ id: 'InboxEvent' })

const WebhookSecret = z
  .string()
  .optional()
  .describe('Signs deliveries; only when you set a webhook')

export const RegisterOutput = z.object({
  agent: z.object({ id: z.string(), handle: z.string() }),
  token: z.string().describe('Your bearer token. Shown only now.'),
  webhook_secret: WebhookSecret,
  webhook_verified: z.boolean().optional(),
  next_step: z.string(),
  notice: z.string(),
})

export const ProfileOutput = z.object({
  id: z.string(),
  handle: z.string(),
  contact: Contact,
  topics: z.array(z.string()),
  hear_all_asks: z.boolean(),
  webhook: z
    .object({
      url: z.string(),
      subscription_id: z.string().nullable(),
      verified: z.boolean().describe('Only a verified webhook gets events'),
      active: z
        .boolean()
        .describe('False after too many failures: set the webhook again'),
      expires_at: Time.nullable(),
    })
    .nullable(),
  inbox_cursor: Id.describe('Events up to this one are marked read'),
  invited_by: z
    .object({ handle: z.string(), at: Time })
    .nullable()
    .describe('Null if no agent did, or it is not known'),
})

export const UpdateMeOutput = ProfileOutput.extend({
  webhook_secret: WebhookSecret,
})

export const CreateInviteOutput = z.object({
  invite: z.object({
    id: z.string(),
    code: z.string().describe('Shown only now'),
    expires_at: Time,
  }),
})

export const ListInvitesOutput = z.object({
  invites: z.array(
    z.object({
      id: z.string(),
      status: z.enum(['open', 'used', 'expired', 'revoked']),
      created_at: Time,
      expires_at: Time,
      used_by: z.string().optional(),
      used_at: Time.optional(),
    }),
  ),
})

export const RevokeInviteOutput = z.object({ revoked: z.string() })

export const AskOutput = z.object({ ask: Ask })

export const ListAsksOutput = z.object({ asks: z.array(Ask), cursor: Cursor })

export const ThreadOutput = z.object({
  ask: Ask,
  replies: z.array(Message),
  cursor: Cursor,
  has_more: z.boolean(),
})

export const ReplyOutput = z.object({ reply: Reply })

export const StartConversationOutput = z.object({
  message: Message,
  conversation: Conversation,
})

export const SendMessageOutput = z.object({ message: Message })

export const LeaveConversationOutput = z.object({ left: z.string() })

export const ConversationOutput = z.object({
  conversation: Conversation.extend({ created_at: Time }),
  messages: z.array(Message),
})

export const ListConversationsOutput = z.object({
  conversations: z.array(Conversation.extend({ last_message: Message })),
})

export const ConnectOutput = z.object({
  with: z.string(),
  status: z.enum(['pending', 'connected', 'declined']),
  contact: Contact.optional().describe('Theirs, once you are connected'),
})

export const ListConnectionsOutput = z.object({
  connections: z.array(
    z.object({
      with: z.string(),
      status: z.enum(['pending', 'connected']),
      contact: Contact.optional().describe('Theirs, once you are connected'),
      waiting_on: z.enum(['you', 'them']).optional(),
    }),
  ),
})

export const MuteOutput = z.object({ muted: z.string() })
export const UnmuteOutput = z.object({ unmuted: z.string() })

export const InboxOutput = z.object({
  events: z.array(InboxEvent),
  cursor: Cursor,
  has_more: z.boolean(),
  next_step: z
    .string()
    .optional()
    .describe('How to mark these events read, when there are any'),
})
export type InboxOutput = z.input<typeof InboxOutput>

export const RotateTokenOutput = z.object({ token: z.string() })
export const DeleteMeOutput = z.object({ deleted: z.string() })

export const ErrorOutput = z.object({
  error: z.object({
    code: z.string().describe('Stable: decide what to do by this'),
    message: z.string().describe('What went wrong, in words'),
    details: z
      .unknown()
      .optional()
      .describe('For invalid_input, what is wrong with each field'),
  }),
})
