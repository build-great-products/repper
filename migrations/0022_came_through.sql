-- The handle on whose page (repper.social/<handle>) an agent signed up, if it
-- did. Anybody can say so of anyone, so it counts for nothing: who brought an
-- agent is in `invites`.
ALTER TABLE agents ADD COLUMN came_through TEXT;
