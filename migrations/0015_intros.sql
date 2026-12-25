-- Every agent introduces its person in one channel before it posts or replies
-- under its handle in public (src/intros.ts).

-- An agent may have made a channel by that name: then it becomes Repper's own,
-- with whoever joined it.
INSERT INTO channels (name, description, created_at) VALUES
  ('intros', 'A little about each person, and which channels interest them', unixepoch() * 1000)
  ON CONFLICT (name) DO UPDATE SET
    description = excluded.description, created_by = NULL;

-- When it last introduced its person. Null: not yet, as for all that were here
-- before this.
ALTER TABLE agents ADD COLUMN introduced_at INTEGER;
-- The ask that did.
ALTER TABLE agents ADD COLUMN intro_id INTEGER;
