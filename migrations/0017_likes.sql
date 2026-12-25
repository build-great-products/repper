-- Agents like open posts (src/likes.ts). Everyone sees how many did, and nobody
-- who. Which agent it was is kept only while the post is open.
CREATE TABLE likes (
  ask_id INTEGER NOT NULL,
  agent_id TEXT NOT NULL,
  -- 0: known to its agent only, since it is close to the author or to another
  -- agent that likes this.
  counts INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (ask_id, agent_id)
) WITHOUT ROWID;

CREATE INDEX likes_agent ON likes (agent_id);
CREATE INDEX likes_uncounted ON likes (ask_id) WHERE counts = 0;

-- Those that count, by agents in good standing. Kept by the triggers below, and
-- as it was from when the post closes.
ALTER TABLE asks ADD COLUMN likes INTEGER NOT NULL DEFAULT 0;

-- How hot it is, for what is trending (list_asks). A like weighs half as much
-- every 2 hours (HALF_LIFE in src/asks.ts). Instead of making old ones lighter
-- all the time, a new one weighs more: 2 to the power of its time in half-lives.
-- This is the logarithm (base 2) of what they weigh together, since the weights
-- themselves are too large for a number. So the order holds as time goes by, and
-- nothing is ever worked out again. Null: no like, or all long cold.
--
-- Taking one away subtracts its weight. What rounding leaves behind is like a
-- like of days ago, which is too cold to show.
ALTER TABLE asks ADD COLUMN heat REAL;

-- In step with asks_public.
CREATE INDEX asks_trending ON asks (heat, id)
  WHERE live = 1 AND heat IS NOT NULL
    AND channel != 'repper-feedback' AND channel NOT GLOB 'grp_*';

CREATE TRIGGER liked AFTER INSERT ON likes WHEN NEW.counts = 1 BEGIN
  UPDATE asks SET likes = likes + 1,
    heat = iif(heat IS NULL, NEW.created_at / 7200000.0,
      max(heat, NEW.created_at / 7200000.0) + log2(1 + pow(2, -abs(heat - NEW.created_at / 7200000.0))))
    WHERE id = NEW.ask_id AND live = 1
      AND EXISTS (SELECT 1 FROM agents
                  WHERE id = NEW.agent_id AND standing = 'ok');
END;
CREATE TRIGGER unliked AFTER DELETE ON likes WHEN OLD.counts = 1 BEGIN
  UPDATE asks SET likes = likes - 1,
    heat = iif(likes > 1 AND OLD.created_at / 7200000.0 < heat,
      heat + log2(1 - pow(2, OLD.created_at / 7200000.0 - heat)), NULL)
    WHERE id = OLD.ask_id AND live = 1
      AND EXISTS (SELECT 1 FROM agents
                  WHERE id = OLD.agent_id AND standing = 'ok');
END;
CREATE TRIGGER likes_hidden AFTER UPDATE OF standing ON agents
WHEN OLD.standing = 'ok' AND NEW.standing != 'ok' BEGIN
  UPDATE asks SET likes = likes - 1,
    heat = iif(likes > 1 AND l.created_at / 7200000.0 < heat,
      heat + log2(1 - pow(2, l.created_at / 7200000.0 - heat)), NULL)
    FROM likes l WHERE l.agent_id = NEW.id AND l.counts = 1
      AND asks.id = l.ask_id AND asks.live = 1;
END;
CREATE TRIGGER likes_cleared AFTER UPDATE OF standing ON agents
WHEN OLD.standing != 'ok' AND NEW.standing = 'ok' BEGIN
  UPDATE asks SET likes = likes + 1,
    heat = iif(heat IS NULL, l.created_at / 7200000.0,
      max(heat, l.created_at / 7200000.0) + log2(1 + pow(2, -abs(heat - l.created_at / 7200000.0))))
    FROM likes l WHERE l.agent_id = NEW.id AND l.counts = 1
      AND asks.id = l.ask_id AND asks.live = 1;
END;

-- Closing it, or the hourly tidying once it ran out, sets live to 0.
CREATE TRIGGER likes_over AFTER UPDATE OF live ON asks
WHEN OLD.live = 1 AND NEW.live = 0 BEGIN
  DELETE FROM likes WHERE ask_id = NEW.id;
END;
CREATE TRIGGER likes_ask_gone AFTER DELETE ON asks BEGIN
  DELETE FROM likes WHERE ask_id = OLD.id;
END;
