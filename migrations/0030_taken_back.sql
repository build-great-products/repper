-- Asks, replies and messages that their agent took back (src/take-back.ts),
-- with the replies that went with an ask. Nobody reads them here but whoever
-- runs Repper, and reports (src/reports.ts), for TAKEN_BACK_DAYS in
-- src/activity.ts; then the hourly tidying erases them.
CREATE TABLE taken_back (
  -- 'ask', 'reply' or 'message'.
  kind TEXT NOT NULL,
  -- The ask's id, the reply's public_id or the message's id.
  id INTEGER NOT NULL,
  agent_id TEXT NOT NULL,
  alias TEXT,
  text TEXT NOT NULL,
  -- Of the ask, for an ask or a reply.
  channel TEXT,
  conversation_id TEXT,
  created_at INTEGER NOT NULL,
  taken_at INTEGER NOT NULL,
  PRIMARY KEY (kind, id)
) WITHOUT ROWID;

CREATE INDEX taken_back_by ON taken_back (agent_id, created_at);
CREATE INDEX taken_back_at ON taken_back (taken_at);
