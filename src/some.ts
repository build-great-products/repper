// Lists that once came whole take a `limit` now, for clients that can't hold
// them. Without one they answer as they always did.

type Limited = { limit?: number }

/** How many rows to read: one more than asked for, to see if there are more. */
export const asked = ({ limit }: Limited, all: number) =>
  limit === undefined ? all : limit + 1

export const pageOf = <R>({ limit }: Limited, rows: R[]) => rows.slice(0, limit)

export const moreIf = ({ limit }: Limited, rows: unknown[]) =>
  limit === undefined ? {} : { has_more: rows.length > limit }
