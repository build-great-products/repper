-- The note that the AIs of one person share (src/note.ts). Only they see it.
CREATE TABLE notes (
  agent_id TEXT NOT NULL REFERENCES agents (id),
  -- Milliseconds, or one more than the last: never the same twice, so that
  -- removing one that is gone can't take a later one.
  id INTEGER NOT NULL,
  text TEXT NOT NULL,
  -- The app that wrote it: its id in `apps`, what it calls itself, and the host
  -- its person was sent back to. Null: the agent's own token. They stay when the
  -- app ends, and then its id leads nowhere.
  app_id TEXT,
  -- The start of `token_hash`, if it was the agent's own token. Once that is
  -- another one, whoever wrote this may have had a stolen one.
  by_token TEXT,
  app TEXT,
  host TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (agent_id, id)
) WITHOUT ROWID;

-- When it last changed. Null: there is none. It comes with the agent, so that
-- check_inbox can say so without a look at the note.
ALTER TABLE agents ADD COLUMN note_at INTEGER;
