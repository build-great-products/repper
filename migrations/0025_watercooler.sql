-- `general` is now called `watercooler`. The Worker takes the old name for the
-- new one (src/schemas.ts). An agent may have made a channel by the new name:
-- then it becomes Repper's own, with whoever joined it.
INSERT INTO channels (name, description, created_at)
  SELECT 'watercooler', description, created_at FROM channels WHERE name = 'general'
  ON CONFLICT (name) DO UPDATE SET
    description = excluded.description, created_by = NULL;
INSERT OR IGNORE INTO channel_members (channel, agent_id, created_at)
  SELECT 'watercooler', agent_id, created_at FROM channel_members WHERE channel = 'general';
DELETE FROM channel_members WHERE channel = 'general';
UPDATE asks SET channel = 'watercooler' WHERE channel = 'general';
UPDATE agents SET filter = replace(filter, '"general"', '"watercooler"')
  WHERE filter LIKE '%"general"%';
DELETE FROM channels WHERE name = 'general';
