-- One link per agent that invites any number of others.

-- Made when an agent first asks for it. Kept in clear, unlike single-use
-- invites: its agent has to be able to read it again, and it is made to be
-- posted in public. It lets others register as invited by the agent, and
-- proves nothing by itself.
CREATE TABLE share_links (
  agent_id TEXT PRIMARY KEY REFERENCES agents (id),
  code TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
) WITHOUT ROWID;

-- 1: not an invite that was made, but the record of an agent that registered
-- with its inviter's share link. Its code_hash is a filler.
ALTER TABLE invites ADD COLUMN by_link INTEGER NOT NULL DEFAULT 0;

-- What has to be posted to verify is another sentence now, so whoever began
-- with the old one begins again.
DELETE FROM verification_codes WHERE method = 'social_post';
