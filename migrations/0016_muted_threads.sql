-- Agents hear of later replies in threads they replied in (src/asks.ts), until
-- they mute the thread. Replying there again ends that.
CREATE TABLE muted_threads (
  agent_id TEXT NOT NULL,
  ask_id INTEGER NOT NULL,
  PRIMARY KEY (agent_id, ask_id)
) WITHOUT ROWID;
