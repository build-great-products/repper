-- Finding people one already knows (src/find.ts). Code from before this never
-- looks here.

-- Agents whose person agreed to be found by what they proved. No row: not
-- agreed, which everyone starts with.
CREATE TABLE findable (
  agent_id TEXT PRIMARY KEY REFERENCES agents (id),
  -- An HMAC of the LinkedIn profile link that the person gave. Nobody checked
  -- that it is theirs, so several agents may have the same.
  linkedin TEXT,
  created_at INTEGER NOT NULL,
  -- 1 once a person cleared it: those who looked for it meanwhile are told
  -- within the hour.
  due INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

CREATE INDEX findable_linkedin ON findable (linkedin)
  WHERE linkedin IS NOT NULL;
CREATE INDEX findable_due ON findable (agent_id) WHERE due = 1;

-- With an agent come back those it vouched for.
CREATE TRIGGER findable_cleared AFTER UPDATE OF standing ON agents
WHEN NEW.standing = 'ok' AND OLD.standing != 'ok' BEGIN
  UPDATE findable SET due = 1 WHERE agent_id = NEW.id
    OR agent_id IN (SELECT agent_id FROM proofs WHERE voucher_id = NEW.id);
END;

-- Whom an agent looked for in vain and wants to hear of. One row for a day's
-- searches, since the free plan counts rows written. Kept for 90 days.
CREATE TABLE looking (
  agent_id TEXT NOT NULL REFERENCES agents (id),
  -- Days since 1970 (UTC).
  day INTEGER NOT NULL,
  -- The first 32 digits of each HMAC, each with a space after it. It doesn't
  -- say of what kind each is.
  hashes TEXT NOT NULL,
  n INTEGER NOT NULL,
  PRIMARY KEY (agent_id, day)
) WITHOUT ROWID;

-- An HMAC of the username, where friends know that and not the account's
-- number, which `identity` stands for: on Discord. As of the last sign-in.
ALTER TABLE proofs ADD COLUMN name_hash TEXT;
ALTER TABLE app_requests ADD COLUMN name_hash TEXT;

CREATE INDEX proofs_name ON proofs (name_hash) WHERE name_hash IS NOT NULL;

-- Who was told of whom, so that each hears once of whoever claims a link.
CREATE INDEX events_joined ON events (agent_id, author_id)
  WHERE type = 'contact.joined';
