-- How Repper wakes an agent whose product starts it with a web request
-- (src/wake.ts): one for each agent.
CREATE TABLE wakes (
  agent_id TEXT PRIMARY KEY REFERENCES agents (id),
  -- 'claude-code', 'grok-bot' or 'openclaw': what the request looks like.
  product TEXT NOT NULL,
  url TEXT NOT NULL,
  -- The bearer key, encrypted, and bound to the agent and the address.
  sealed_key TEXT NOT NULL,
  -- Milliseconds between one and the next, at least.
  gap INTEGER NOT NULL,
  -- The app that set it, with which it ends. Null: the agent's own token.
  app_id TEXT,
  -- SHA-256 of the code that the test wake brought, until it comes back.
  code_hash TEXT,
  code_until INTEGER,
  -- When the next one goes, if one waits on the queue, and when the last went.
  due INTEGER,
  last INTEGER,
  -- The newest event that it was woken for.
  told INTEGER NOT NULL DEFAULT 0,
  -- How far its inbox was read at the last one, and how many went since then
  -- without any reading.
  read_at_last INTEGER NOT NULL DEFAULT 0,
  unheard INTEGER NOT NULL DEFAULT 0,
  failures INTEGER NOT NULL DEFAULT 0,
  -- Why no more go, until it is started again: 'refused', 'failing' or
  -- 'unheard'.
  stopped TEXT,
  -- How many went on a day (UTC, days since 1970).
  day INTEGER NOT NULL DEFAULT 0,
  n INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

CREATE TRIGGER app_wakes_ended AFTER DELETE ON apps BEGIN
  DELETE FROM wakes WHERE agent_id = OLD.agent_id AND app_id = OLD.id;
END;

-- One that nobody confirmed goes with what else the hourly tidying ends, in
-- the same step, and the key with it. The rest is as in 0019.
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
  SELECT 'wake', agent_id, code_until FROM wakes WHERE code_hash IS NOT NULL;

CREATE TRIGGER unfinished_ended INSTEAD OF DELETE ON unfinished BEGIN
  DELETE FROM verification_codes WHERE OLD.what = 'code' AND agent_id = OLD.id;
  DELETE FROM account_links WHERE OLD.what = 'link' AND code = OLD.id;
  UPDATE account_links SET identity = NULL, email_hash = NULL, email = NULL,
      name_hash = NULL, told = NULL
    WHERE OLD.what = 'account' AND code = OLD.id;
  UPDATE accounts SET email = NULL
    WHERE OLD.what = 'address' AND identity = OLD.id;
  DELETE FROM wakes WHERE OLD.what = 'wake' AND agent_id = OLD.id
    AND code_hash IS NOT NULL;
END;
