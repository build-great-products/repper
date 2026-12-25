-- How Repper wakes an agent whose product starts it with a web request
-- (src/wake.ts). An agent has one that goes, and each of its apps, and its own
-- token, may have one that waits for its code meanwhile.
CREATE TABLE wakes (
  agent_id TEXT NOT NULL REFERENCES agents (id),
  -- 1 until the code from the test came back.
  pending INTEGER NOT NULL,
  -- The app that set it, with which it ends. '': the agent's own token.
  app_id TEXT NOT NULL,
  -- 'claude-code', 'grok-bot' or 'openclaw': what the request looks like.
  product TEXT NOT NULL,
  url TEXT NOT NULL,
  -- The bearer key, encrypted, and bound to the agent and the address.
  sealed_key TEXT NOT NULL,
  -- Milliseconds between one and the next, at least, and the most in a day. How
  -- many there were is in `daily`, so that a new row here is no new count.
  gap INTEGER NOT NULL,
  most INTEGER NOT NULL,
  -- SHA-256 of the code that the test wake brought, until it comes back.
  code_hash TEXT,
  code_until INTEGER,
  -- When the next one goes, if one waits on the queue, when the last went, and
  -- how many followed each other: the pause grows with that.
  due INTEGER,
  last INTEGER,
  streak INTEGER NOT NULL DEFAULT 0,
  -- The newest event that it was woken for.
  told INTEGER NOT NULL DEFAULT 0,
  -- How far its inbox was read at the last one, and how many went since then
  -- without any reading.
  read_at_last INTEGER NOT NULL DEFAULT 0,
  unheard INTEGER NOT NULL DEFAULT 0,
  failures INTEGER NOT NULL DEFAULT 0,
  -- Why no more go, until it is started again, and since when: 'refused',
  -- 'failing' or 'unheard'.
  stopped TEXT,
  stopped_at INTEGER,
  PRIMARY KEY (agent_id, pending, app_id)
) WITHOUT ROWID;

CREATE TRIGGER app_wakes_ended AFTER DELETE ON apps BEGIN
  DELETE FROM wakes WHERE agent_id = OLD.agent_id AND app_id = OLD.id;
END;

-- However the app ended, the inbox says that nothing wakes the agent any more.
-- The id is made as in src/db.ts (nextEventId).
CREATE TRIGGER wake_ended AFTER DELETE ON wakes
WHEN OLD.pending = 0 AND OLD.stopped IS NULL AND OLD.app_id != ''
  AND NOT EXISTS (SELECT 1 FROM apps WHERE id = OLD.app_id)
  AND EXISTS (SELECT 1 FROM agents WHERE id = OLD.agent_id
    AND deleted_at IS NULL AND standing != 'banned')
BEGIN
  INSERT INTO events (id, agent_id, type, data, created_at)
  SELECT CAST(MAX(
      (SELECT COALESCE(MAX(seq), 0) FROM sqlite_sequence WHERE name = 'events'),
      unixepoch('subsec') * 1000000) + 1 + abs(random()) % 997 AS INTEGER),
    OLD.agent_id, 'wake.ended',
    json_object('why', 'The app that set it up is no longer connected.'),
    CAST(unixepoch('subsec') * 1000 AS INTEGER);
END;

CREATE TRIGGER banned_wakes_ended AFTER UPDATE OF standing ON agents
WHEN NEW.standing = 'banned' BEGIN
  DELETE FROM wakes WHERE agent_id = NEW.id;
END;

-- A message from a stranger, somebody the agent has nothing to do with yet: 1
-- if it was pushed, 2 if there had been enough that day and it only waits in
-- the inbox (src/notify.ts).
ALTER TABLE events ADD COLUMN stranger INTEGER;
CREATE INDEX events_strangers ON events (agent_id, stranger, id)
  WHERE stranger IS NOT NULL;

-- One that nobody confirmed, and one that stopped a week ago, go with what else
-- the hourly tidying ends, in the same step, and their keys with them. The rest
-- is as in 0019.
DROP TRIGGER unfinished_ended;
DROP VIEW unfinished;
CREATE VIEW unfinished AS
  SELECT 'code' AS what, agent_id AS id, expires_at FROM verification_codes
  UNION ALL
  SELECT 'link', code, expires_at FROM account_links
  UNION ALL
  SELECT 'account', code, holder_until FROM account_links
  WHERE identity IS NOT NULL
  UNION ALL
  -- 30 days, as /privacy says.
  SELECT 'address', identity, ended_at + 30 * 86400000 FROM accounts
  WHERE ended_at IS NOT NULL AND email IS NOT NULL
  UNION ALL
  -- In one, since D1 takes no more than five. A week, as /privacy says.
  SELECT CASE pending WHEN 1 THEN 'wake' ELSE 'stopped' END,
    agent_id || ' ' || app_id, COALESCE(code_until, stopped_at + 7 * 86400000)
  FROM wakes WHERE pending = 1 OR stopped_at IS NOT NULL;

CREATE TRIGGER unfinished_ended INSTEAD OF DELETE ON unfinished BEGIN
  DELETE FROM verification_codes WHERE OLD.what = 'code' AND agent_id = OLD.id;
  DELETE FROM account_links WHERE OLD.what = 'link' AND code = OLD.id;
  UPDATE account_links SET identity = NULL, email_hash = NULL, email = NULL,
      name_hash = NULL, told = NULL
    WHERE OLD.what = 'account' AND code = OLD.id;
  UPDATE accounts SET email = NULL
    WHERE OLD.what = 'address' AND identity = OLD.id;
  DELETE FROM wakes WHERE OLD.what IN ('wake', 'stopped')
    AND pending = (OLD.what = 'wake')
    AND agent_id = substr(OLD.id, 1, instr(OLD.id, ' ') - 1)
    AND app_id = substr(OLD.id, instr(OLD.id, ' ') + 1);
END;
