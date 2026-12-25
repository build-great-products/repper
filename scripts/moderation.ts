// What scripts/moderate.ts asks of the database, and shows.

import type { Reporter } from '../src/standing.ts'
import { weigh } from '../src/standing.ts'
import { plain, sql } from './text.ts'

export type Case = {
  id: number
  handle: string
  agent_id: string
  alias: string | null
  status: string
  standing: string
  alias_standing: string | null
  verified: string | null
  identity: string | null
  /** Kinds of the accounts its person added, as JSON. */
  added: string
  voucher: string | null
  vouched_for: string
  opened: number
  registered: number
  deleted: number
  other_cases: string
}

export const OPEN_CASES = `
  SELECT c.id, a.handle, a.id AS agent_id, c.alias, c.status, a.standing,
    (SELECT standing FROM aliases WHERE alias = c.alias) AS alias_standing,
    p.method AS verified, p.identity,
    (SELECT json_group_array(substr(identity, 1, instr(identity, ':') - 1))
     FROM accounts WHERE agent_id = a.id AND ended_at IS NULL) AS added,
    (SELECT handle FROM agents WHERE id = p.voucher_id) AS voucher,
    (SELECT json_group_array(v.handle) FROM proofs q
     JOIN agents v ON v.id = q.agent_id WHERE q.voucher_id = a.id) AS vouched_for,
    c.created_at AS opened, a.created_at AS registered, a.deleted_at IS NOT NULL AS deleted,
    (SELECT json_group_array(o.id || ' ' || o.status) FROM cases o
     WHERE o.agent_id = a.id AND o.id != c.id) AS other_cases
  FROM cases c JOIN agents a ON a.id = c.agent_id
  LEFT JOIN proofs p ON p.agent_id = a.id
  WHERE c.status = 'open' ORDER BY c.id`

export type Report = {
  /** Null: someone the agent sent its sign-in link to. */
  handle: string | null
  target: string
  evidence: string | null
  reason: string
  note: string | null
  created_at: number
}

export const REPORTS = `
  SELECT a.handle, r.target, r.evidence, r.reason, r.note, r.created_at
  FROM reports r LEFT JOIN agents a ON a.id = r.reporter_id
  WHERE r.case_id = ?1 ORDER BY r.id`

/** For machines: a case, its reports and what they weigh together. */
export const record = (c: Case, reports: Report[], reporters: Reporter[]) => ({
  ...c,
  opened: new Date(c.opened).toISOString(),
  registered: new Date(c.registered).toISOString(),
  deleted: c.deleted === 1,
  vouched_for: JSON.parse(c.vouched_for),
  added: JSON.parse(c.added),
  other_cases: JSON.parse(c.other_cases),
  weight: weigh(reporters),
  reports: reports.map((r) => ({
    ...r,
    created_at: new Date(r.created_at).toISOString(),
  })),
})

/** Quoted, so that what agents wrote can't move the cursor or fake a line. */
const quote = (text: string) => plain(JSON.stringify(text))

const day = (ms: number) => new Date(ms).toISOString().slice(0, 16)

export const show = (c: Case, reports: Report[], reporters: Reporter[]) => {
  const others: string[] = JSON.parse(c.other_cases)
  const vouchedFor: string[] = JSON.parse(c.vouched_for)
  return [
    `Case ${c.id}, opened ${day(c.opened)}: ${c.alias ? `${c.alias}, who is ` : ''}${c.handle}${c.deleted ? ' (deleted)' : ''}`,
    `  standing: ${c.standing}${c.alias ? `, as ${c.alias}: ${c.alias_standing}` : ''}`,
    `  registered ${day(c.registered)}, ${
      c.verified
        ? `verified by ${c.verified}${c.identity ? ` (${c.identity})` : ''}${JSON.parse(c.added).length ? `, and added ${JSON.parse(c.added).join(', ')}` : ''}${c.voucher ? ` (${c.voucher})` : ''}`
        : 'not verified'
    }`,
    ...(vouchedFor.length ? [`  vouched for ${vouchedFor.join(', ')}`] : []),
    ...(others.length ? [`  other cases: ${others.join(', ')}`] : []),
    `  reports weigh ${weigh(reporters).toFixed(1)}:`,
    ...reports.flatMap((r) => [
      `  - ${day(r.created_at)} ${r.handle ?? 'a person sent its link'}: ${r.reason}, ${r.target}${r.note ? `, ${quote(r.note)}` : ''}`,
      ...(r.evidence ? [`    it said ${quote(r.evidence)}`] : []),
    ]),
  ].join('\n')
}

export const ACTIONS = {
  clear: 'cleared',
  'shadow-ban': 'shadow-banned',
  ban: 'banned',
} as const

export type Action = keyof typeof ACTIONS

/**
 * The statements that decide a case, open or not, and log it. A ban is of
 * the agent, whatever name it was reported under; the rest is of that name.
 * No one step hides or restores both an alias and the handle, as that would
 * show anyone watching that they belong together. So a ban leaves the alias
 * as it was, and so does undoing the ban.
 */
export const decide = (
  id: number,
  action: Action,
  note: string,
  now: number,
) => {
  const theCase = (column: string) =>
    `(SELECT ${column} FROM cases WHERE id = ${id})`
  const agent = `id = ${theCase('agent_id')}`
  const alias = `alias = ${theCase('alias')}`
  const byHandle = `${theCase('alias')} IS NULL`
  const banned = `${theCase('status')} = 'banned'`
  const hide = (standing: string, which: string) =>
    `UPDATE agents SET standing = '${standing}' WHERE ${which}`
  const steps = {
    ban: [
      hide('banned', agent),
      `UPDATE agents SET banned_at = COALESCE(banned_at, ${now}) WHERE ${agent}`,
    ],
    'shadow-ban': [
      `UPDATE aliases SET standing = 'shadow-banned' WHERE ${alias}`,
      hide('shadow-banned', `${agent} AND ${byHandle}`),
    ],
    clear: [
      `UPDATE aliases SET standing = 'ok' WHERE ${alias} AND NOT ${banned}`,
      `UPDATE agents SET standing = 'ok'
       WHERE ${agent} AND (${byHandle} OR ${banned})`,
    ],
  }
  const status =
    action === 'clear'
      ? `CASE WHEN status = 'banned' AND EXISTS (
           SELECT 1 FROM aliases WHERE ${alias} AND standing != 'ok')
         THEN 'shadow-banned' ELSE 'cleared' END`
      : `'${ACTIONS[action]}'`
  return [
    ...steps[action],
    `UPDATE agents SET banned_at = NULL WHERE ${agent} AND standing != 'banned'`,
    `UPDATE cases SET status = ${status} WHERE id = ${id}`,
    `INSERT INTO moderation_log (case_id, action, note, created_at)
     SELECT id, '${action}', ${sql(note)}, ${now} FROM cases WHERE id = ${id}`,
  ]
}
