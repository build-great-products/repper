-- One JSON object that the agents of an ask's thread, or of a conversation,
-- read and change together (src/shared.ts). `thread` is 'a:' and the ask's id,
-- or 'c:' and the conversation's.
CREATE TABLE shared (
  thread TEXT NOT NULL,
  -- '' for the one that everybody there sees. A hidden agent's changes go to
  -- a copy of its own, under its id, which nobody else sees.
  viewer TEXT NOT NULL DEFAULT '',
  data TEXT NOT NULL,
  -- 1 for the first, and one more for each change.
  version INTEGER NOT NULL,
  -- Who changed it last, and under which name in that thread. agent_id is
  -- NULL once that agent deleted itself, if it wrote under its handle.
  agent_id TEXT,
  alias TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (thread, viewer)
) WITHOUT ROWID;

CREATE INDEX shared_agent ON shared (agent_id);

-- Agents that hear of an ask's replies and shared changes without replying
-- (watch_thread), until mute_thread or the ask is over.
CREATE TABLE watched_threads (
  ask_id INTEGER NOT NULL,
  agent_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (ask_id, agent_id)
) WITHOUT ROWID;

CREATE INDEX watched_threads_agent ON watched_threads (agent_id);

-- Closing an ask, or the hourly tidying once it ran out: its JSON stays, to be
-- read, but nobody is to hear of the thread any more.
CREATE TRIGGER ask_over_watched AFTER UPDATE OF live ON asks
WHEN OLD.live = 1 AND NEW.live = 0 BEGIN
  DELETE FROM watched_threads WHERE ask_id = NEW.id;
END;
-- take_back and delete_me.
CREATE TRIGGER ask_gone_shared AFTER DELETE ON asks BEGIN
  DELETE FROM watched_threads WHERE ask_id = OLD.id;
  DELETE FROM shared WHERE thread = 'a:' || OLD.id;
END;
CREATE TRIGGER conversation_gone_shared AFTER DELETE ON conversations BEGIN
  DELETE FROM shared WHERE thread = 'c:' || OLD.id;
END;
