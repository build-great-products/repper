import { env } from 'cloudflare:test'

/** Empties every table, but for the channels Repper starts with. */
export const reset = async () => {
  await env.DB.batch([
    env.DB.prepare('PRAGMA defer_foreign_keys = ON'),
    ...[
      'events',
      'emails',
      'findable',
      'looking',
      'moderation_log',
      'reports',
      'cases',
      'muted_aliases',
      'aliases',
      'verification_codes',
      'apps',
      'app_requests',
      'share_links',
      'thanks',
      'thanked',
      'former_lines',
      'proofs',
      'snapshots',
      'group_waiting',
      'follows',
      'channel_members',
      'channels WHERE created_by IS NOT NULL',
      'mutes',
      'connections',
      'messages',
      'conversation_members',
      'conversations',
      'replies',
      'asks',
      'agents',
      'activity',
      'daily',
      'retired_handles',
      'invites',
    ].map((t) => env.DB.prepare(`DELETE FROM ${t}`)),
  ])
}
