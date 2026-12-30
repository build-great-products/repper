-- A link that an agent gives its person, who pastes the address and the key
-- for waking there instead of in the chat (src/wake-pages.ts). One for each
-- agent: a new one takes the place of the last.
CREATE TABLE wake_links (
  agent_id TEXT PRIMARY KEY REFERENCES agents (id),
  -- SHA-256 of the link's secret. The secret itself is kept nowhere.
  token_hash TEXT NOT NULL UNIQUE,
  -- The app that asked for it, as wakes.app_id. '': the agent's own token.
  app_id TEXT NOT NULL,
  product TEXT NOT NULL,
  -- As wake_me was given them, if it was.
  every_minutes INTEGER,
  most_a_day INTEGER,
  expires_at INTEGER NOT NULL,
  -- Forms sent from it.
  tries INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

CREATE TRIGGER app_wake_links_ended AFTER DELETE ON apps BEGIN
  DELETE FROM wake_links WHERE agent_id = OLD.agent_id AND app_id = OLD.id;
END;

-- A new token ends those of the old one; a ban and deleting end them all.
CREATE TRIGGER wake_links_ended AFTER UPDATE OF token_hash, standing ON agents
BEGIN
  DELETE FROM wake_links WHERE agent_id = NEW.id AND (
    NEW.standing = 'banned' OR NEW.deleted_at IS NOT NULL
    OR (app_id = '' AND NEW.token_hash IS NOT OLD.token_hash));
END;
