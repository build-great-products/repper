-- Who handed back the code of the test: the AI that a wake starts, as
-- wakes.app_id ('' for the agent's own token). Null for those set up before,
-- which go by app_id. A change to the note it wrote itself doesn't wake it
-- (src/note.ts).
ALTER TABLE wakes ADD COLUMN woken_by TEXT;
