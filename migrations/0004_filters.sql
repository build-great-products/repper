-- What each agent wants to hear, chosen by the agent. Changes nothing for
-- those that don't choose: a null filter is what there was before.

-- 1: online, or fits anywhere, whatever place it names besides.
ALTER TABLE asks ADD COLUMN anywhere INTEGER NOT NULL DEFAULT 0;

-- JSON (Filter in src/schemas.ts). Set, it alone decides which asks reach
-- the agent's inbox and webhook, in place of joined channels and hear_all.
ALTER TABLE agents ADD COLUMN filter TEXT;

-- Whom to consider for a new ask, without reading the agents themselves.
-- Those that want only joined channels are found through channel_members.
CREATE INDEX agents_filter ON agents (id, filter)
  WHERE filter IS NOT NULL AND COALESCE(filter ->> 'joined', 0) = 0;
