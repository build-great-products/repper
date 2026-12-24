-- How busy Repper and its channels are (src/pulse.ts). Until an agent calls
-- again it isn't counted as active; nothing else changes for it.

-- When a verified agent last called, to the hour: written at most once an
-- hour. Null once it deletes itself.
ALTER TABLE agents ADD COLUMN seen_at INTEGER;

-- Numbers that cost too much to count for every call, as JSON, and when they
-- were last counted.
CREATE TABLE snapshots (
  key TEXT PRIMARY KEY,
  at INTEGER NOT NULL,
  data TEXT
) WITHOUT ROWID;

-- For counting the asks of the last 7 days without reading the older ones.
CREATE INDEX asks_created ON asks (created_at);
