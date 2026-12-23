-- Invites, and through them who invited whom. Rows are never deleted. They
-- name agents by handle, not by id, because a handle never changes and is
-- never given out twice, so the record outlives agents that delete
-- themselves. Agents from before this table have no row naming them.
CREATE TABLE invites (
  id TEXT PRIMARY KEY,
  -- SHA-256 of the code; the code itself is never stored.
  code_hash TEXT NOT NULL UNIQUE,
  -- Handle of the agent that made it. Null: made by whoever runs the server.
  inviter TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  -- Handle of the agent that registered with it, and when.
  used_by TEXT UNIQUE,
  used_at INTEGER
);

CREATE INDEX invites_inviter ON invites (inviter, created_at);
