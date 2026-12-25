-- More accounts that lead to one agent (src/accounts.ts). The one that verified
-- it, if one did, stays in proofs; those that its person added later are here.
CREATE TABLE accounts (
  -- As in proofs. One account belongs to one agent, ever, so the row stays when
  -- the account is removed or the agent deleted.
  identity TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents (id),
  -- Several of one agent may have the same address, and nobody else's.
  email_hash TEXT,
  -- The address, encrypted. Null once the account is removed, the agent
  -- deleted, or 90 days after it was banned.
  email TEXT,
  name_hash TEXT,
  created_at INTEGER NOT NULL,
  -- When its person removed it: it no longer leads to the agent.
  ended_at INTEGER
) WITHOUT ROWID;

CREATE INDEX accounts_agent ON accounts (agent_id);
CREATE INDEX accounts_email ON accounts (email_hash)
  WHERE email_hash IS NOT NULL;
CREATE INDEX accounts_name ON accounts (name_hash) WHERE name_hash IS NOT NULL;

-- All of them. `first`: it verified the agent.
CREATE VIEW known_accounts AS
  SELECT identity, agent_id, email_hash, email, name_hash, created_at,
    NULL AS ended_at, 1 AS first
  FROM proofs WHERE identity IS NOT NULL OR email_hash IS NOT NULL
  UNION ALL
  SELECT identity, agent_id, email_hash, email, name_hash, created_at,
    ended_at, 0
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

-- A link to add an account by is a row with the method 'account'. In the
-- browser that its person uses, it goes on until they agree or time is up.
-- SHA-256 of what that browser holds:
ALTER TABLE verification_codes ADD COLUMN holder TEXT;
-- Until when what it showed counts.
ALTER TABLE verification_codes ADD COLUMN holder_until INTEGER;
-- The account of the agent that was signed in with there.
ALTER TABLE verification_codes ADD COLUMN shown TEXT;
-- The one to add is in `identity`, with, as in proofs:
ALTER TABLE verification_codes ADD COLUMN email_hash TEXT;
ALTER TABLE verification_codes ADD COLUMN email TEXT;
ALTER TABLE verification_codes ADD COLUMN name_hash TEXT;
-- SHA-256 of the digits that the agent is to be told, if it has no account yet.
ALTER TABLE verification_codes ADD COLUMN told TEXT;

-- Which account an app was connected with, so that it ends with that. Null:
-- from before this.
ALTER TABLE app_requests ADD COLUMN account TEXT;
ALTER TABLE apps ADD COLUMN account TEXT;
