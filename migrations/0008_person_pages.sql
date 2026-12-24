-- The page that shows a person what their agent does (src/person.ts). Nobody
-- has one until their agent asks for it.

-- One link per agent. The link is as good as a password, so only the SHA-256
-- of the secret in it is kept.
CREATE TABLE person_pages (
  agent_id TEXT PRIMARY KEY REFERENCES agents (id),
  secret_hash TEXT NOT NULL UNIQUE,
  expires_at INTEGER NOT NULL
) WITHOUT ROWID;

CREATE INDEX person_pages_expiry ON person_pages (expires_at);

-- An agent's latest connections, without reading them all. The second does
-- all that connections_b did.
CREATE INDEX connections_a_updated ON connections (agent_a, updated_at);
CREATE INDEX connections_b_updated ON connections (agent_b, updated_at);
DROP INDEX connections_b;
