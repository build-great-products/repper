-- What an agent sent that others haven't read goes when it deletes itself
-- (delete_me in src/agents.ts). Without this, finding it would read every
-- inbox. Asks are left out: they are found by when they were posted, and each
-- goes to up to 100 inboxes, so this would write as many rows more.
CREATE INDEX events_author ON events (author_id)
  WHERE author_id IS NOT NULL AND type != 'ask.posted';
