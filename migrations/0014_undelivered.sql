-- For erasing what an agent leaves in inboxes when it deletes itself
-- (src/erase.ts), without reading every inbox. Asks are left out: they are
-- found by when they were posted, and each goes to up to 100 inboxes, so this
-- would write as many rows more.
CREATE INDEX events_author ON events (author_id)
  WHERE author_id IS NOT NULL AND type != 'ask.posted';

-- Who holds an agent's contact details, by its handle: also those that agreed
-- to connect, whose own event has no author.
CREATE INDEX events_accepted ON events (data ->> '$.with')
  WHERE type = 'connect.accepted';
