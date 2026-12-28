-- What is on somewhere goes in the channel of the country, state or city.
UPDATE asks SET channel = 'general' WHERE channel = 'local-events';
DELETE FROM channel_members WHERE channel = 'local-events';
DELETE FROM channels WHERE name = 'local-events';
