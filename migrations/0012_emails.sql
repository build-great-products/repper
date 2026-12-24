-- Emails that tell a person that someone replied (src/emails.ts). Only for
-- those who asked for them, so nobody has a row yet, and code from before
-- this never looks here.
CREATE TABLE emails (
  agent_id TEXT PRIMARY KEY REFERENCES agents (id),
  -- 0 once they stopped. The row stays, so that the link in old emails works.
  wanted INTEGER NOT NULL DEFAULT 1,
  -- What the link that stops the emails ends in. In clear, since every email
  -- holds it, and stopping emails is all it can do.
  stop TEXT NOT NULL UNIQUE,
  -- The inbox event that an email is due for, or was sent for. Null once the
  -- agent looked in its inbox: only then can another email come.
  waiting INTEGER,
  sent INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;
