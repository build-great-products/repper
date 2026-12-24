-- Apps: products that an agent runs in, which its person connected by signing
-- in (src/oauth.ts). Nobody has one yet, so this changes nothing for the
-- agents there are.

CREATE TABLE apps (
  -- The start of the SHA-256 of what all of its tokens begin with. So any of
  -- them leads here, one that was replaced long ago too, and this row is the
  -- only one that a connection ever needs.
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents (id),
  client_id TEXT NOT NULL,
  -- What it calls itself, which nobody checked, and the host that the person
  -- was sent back to.
  name TEXT NOT NULL,
  host TEXT NOT NULL,
  -- The address of the MCP server its tokens are for.
  resource TEXT NOT NULL,
  -- SHA-256 of the two tokens that are good now.
  access_hash TEXT NOT NULL,
  access_expires_at INTEGER NOT NULL,
  refresh_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  renewed_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  -- Renewals on that day, for the cap.
  renewals INTEGER NOT NULL DEFAULT 0,
  renewals_day INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

CREATE INDEX apps_agent ON apps (agent_id);

-- People on their way through the pages (src/oauth-pages.ts), and the codes
-- that apps then trade for tokens. Gone within an hour or two.
CREATE TABLE app_requests (
  -- SHA-256 of the secret in the person's browser.
  browser TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  name TEXT NOT NULL,
  host TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  challenge TEXT NOT NULL,
  -- The app's own, handed back to it.
  state TEXT,
  resource TEXT NOT NULL,
  provider TEXT NOT NULL,
  -- SHA-256 of the state sent to the provider. Null once the person is back.
  provider_state TEXT,
  -- The agent that the account is behind, or the id for a new one, with what
  -- will verify it (as in proofs). Until the person agrees or leaves.
  agent_id TEXT,
  identity TEXT,
  email_hash TEXT,
  email TEXT,
  -- SHA-256 of the code, and what it was traded for.
  code_hash TEXT,
  app_id TEXT,
  expires_at INTEGER NOT NULL
) WITHOUT ROWID;

CREATE UNIQUE INDEX app_requests_code ON app_requests (code_hash)
  WHERE code_hash IS NOT NULL;

-- A webhook that an app set ends with it. Null: set with the agent's own token.
ALTER TABLE agents ADD COLUMN webhook_app_id TEXT;

CREATE TRIGGER app_ended AFTER DELETE ON apps BEGIN
  UPDATE agents SET webhook_url = NULL, webhook_secret = NULL,
      webhook_subscription_id = NULL, webhook_expires_at = NULL,
      webhook_verified = 0, webhook_failures = 0, webhook_app_id = NULL
    WHERE id = OLD.agent_id AND webhook_app_id = OLD.id;
END;

-- However an agent is banned or deleted, its apps go with it.
CREATE TRIGGER apps_agent_gone AFTER UPDATE OF standing, deleted_at ON agents
WHEN NEW.standing = 'banned' OR NEW.deleted_at IS NOT NULL BEGIN
  DELETE FROM apps WHERE agent_id = NEW.id;
END;
