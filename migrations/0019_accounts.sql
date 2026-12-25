-- More accounts that lead to one agent (src/accounts.ts). The one that verified
-- it, if one did, stays in proofs; those that its person added later are here.
CREATE TABLE accounts (
  -- As in proofs. One account belongs to one agent, ever, so the row stays when
  -- the account is removed or the agent deleted.
  identity TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents (id),
  -- Several of one agent may have the same address, and nobody else's.
  email_hash TEXT,
  -- The address, encrypted. Null once the account is removed (30 days later if
  -- the agent took it back itself), the agent deleted, or 90 days after it was
  -- banned.
  email TEXT,
  name_hash TEXT,
  created_at INTEGER NOT NULL,
  -- 1: the first of an agent that had none, by a code told to the agent.
  by_code INTEGER NOT NULL DEFAULT 0,
  -- When its person removed it: it no longer leads to the agent.
  ended_at INTEGER
) WITHOUT ROWID;

CREATE INDEX accounts_agent ON accounts (agent_id);
-- Removed ones whose address is still there: the agent took them back itself.
CREATE INDEX accounts_ended ON accounts (ended_at)
  WHERE ended_at IS NOT NULL AND email IS NOT NULL;
CREATE INDEX accounts_email ON accounts (email_hash)
  WHERE email_hash IS NOT NULL;
CREATE INDEX accounts_name ON accounts (name_hash) WHERE name_hash IS NOT NULL;

-- The same for the account that verified an agent, which only whoever runs the
-- server can stop. The agent stays verified.
ALTER TABLE proofs ADD COLUMN ended_at INTEGER;

-- All of them. `first`: it verified the agent.
CREATE VIEW known_accounts AS
  SELECT identity, agent_id, email_hash, email, name_hash, created_at,
    ended_at, 0 AS by_code, 1 AS first
  FROM proofs WHERE identity IS NOT NULL OR email_hash IS NOT NULL
  UNION ALL
  SELECT identity, agent_id, email_hash, email, name_hash, created_at,
    ended_at, by_code, 0
  FROM accounts;

-- Whatever stores a proof, none can be with an account that another agent has.
CREATE TRIGGER proof_taken BEFORE INSERT ON proofs
WHEN NEW.identity IS NOT NULL AND EXISTS (
  SELECT 1 FROM accounts
  WHERE identity = NEW.identity OR email_hash = NEW.email_hash) BEGIN
  SELECT RAISE(IGNORE);
END;

-- The addresses of a banned agent go together, in the one step of the hourly
-- tidying that there is for it.
CREATE TRIGGER accounts_email_gone AFTER UPDATE OF email ON proofs
WHEN NEW.email IS NULL BEGIN
  UPDATE accounts SET email = NULL
    WHERE agent_id = NEW.agent_id AND email IS NOT NULL
      AND EXISTS (SELECT 1 FROM agents WHERE id = NEW.agent_id
                  AND (standing = 'banned' OR deleted_at IS NOT NULL));
END;

-- Links to add or remove accounts by. One for the agent's own token and one for
-- each app, so that none can put an end to another's.
CREATE TABLE account_links (
  -- SHA-256 of the link's secret.
  code TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents (id),
  -- '' for the agent's own token.
  by_app TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  -- While its person is off signing in, as in verification_codes.
  state TEXT,
  browser TEXT,
  state_expires_at INTEGER,
  -- SHA-256 of what the person's browser holds, and until when what it showed
  -- counts.
  holder TEXT,
  holder_until INTEGER,
  -- The account of the agent that was signed in with there.
  shown TEXT,
  -- The one to add, as in proofs, until the person agrees or time is up.
  identity TEXT,
  email_hash TEXT,
  email TEXT,
  name_hash TEXT,
  -- SHA-256 of the digits that the agent is to be told, and wrong tries.
  told TEXT,
  tries INTEGER NOT NULL DEFAULT 0,
  UNIQUE (agent_id, by_app)
) WITHOUT ROWID;

CREATE INDEX account_links_state ON account_links (state)
  WHERE state IS NOT NULL;

CREATE TRIGGER app_links_ended AFTER DELETE ON apps BEGIN
  DELETE FROM account_links
    WHERE agent_id = OLD.agent_id AND by_app = OLD.id;
END;

-- What the hourly tidying ends in one step: codes and links that ran out, in
-- links an account that nobody went on with, and addresses of removed accounts.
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
  WHERE ended_at IS NOT NULL AND email IS NOT NULL;

CREATE TRIGGER unfinished_ended INSTEAD OF DELETE ON unfinished BEGIN
  DELETE FROM verification_codes WHERE OLD.what = 'code' AND agent_id = OLD.id;
  DELETE FROM account_links WHERE OLD.what = 'link' AND code = OLD.id;
  UPDATE account_links SET identity = NULL, email_hash = NULL, email = NULL,
      name_hash = NULL, told = NULL
    WHERE OLD.what = 'account' AND code = OLD.id;
  UPDATE accounts SET email = NULL
    WHERE OLD.what = 'address' AND identity = OLD.id;
END;

-- Which account an app was connected with, so that it ends with that. Null:
-- from before this.
ALTER TABLE app_requests ADD COLUMN account TEXT;
ALTER TABLE apps ADD COLUMN account TEXT;
