-- Likes: which one counts, of an agent and those it vouched for, is settled anew
-- when that changes. In `counts`: 1, it is in the number that others see; 2, it
-- waits, since another of them counts or its agent or who vouched for it is
-- hidden; 0, it never will,
-- between an agent and one it vouched for.
DROP TRIGGER liked;
DROP TRIGGER unliked;
DROP TRIGGER likes_hidden;
DROP TRIGGER likes_cleared;
DROP TRIGGER likes_over;
DROP TRIGGER likes_ask_gone;
DROP INDEX likes_uncounted;
DROP INDEX likes_agent;
-- Until now those of hidden agents were left out of the number with a 1 here.
UPDATE likes SET counts = 2 WHERE counts = 1
  AND agent_id IN (SELECT id FROM agents WHERE standing != 'ok');
CREATE INDEX likes_uncounted ON likes (ask_id) WHERE counts != 1;
CREATE INDEX likes_agent ON likes (agent_id, created_at);

CREATE TRIGGER liked AFTER INSERT ON likes WHEN NEW.counts = 1 BEGIN
  UPDATE asks SET likes = likes + 1,
    heat = iif(heat IS NULL, NEW.created_at / 7200000.0,
      max(heat, NEW.created_at / 7200000.0) + log2(1 + pow(2, -abs(heat - NEW.created_at / 7200000.0))))
    WHERE id = NEW.ask_id AND live = 1;
END;
CREATE TRIGGER likes_begun AFTER UPDATE OF counts ON likes
WHEN OLD.counts != 1 AND NEW.counts = 1 BEGIN
  UPDATE asks SET likes = likes + 1,
    heat = iif(heat IS NULL, NEW.created_at / 7200000.0,
      max(heat, NEW.created_at / 7200000.0) + log2(1 + pow(2, -abs(heat - NEW.created_at / 7200000.0))))
    WHERE id = NEW.ask_id AND live = 1;
END;
-- Once one that counted is gone, the first that waited for it counts.
CREATE TRIGGER unliked AFTER DELETE ON likes
WHEN OLD.counts = 1 AND EXISTS (SELECT 1 FROM asks WHERE id = OLD.ask_id AND live = 1) BEGIN
  UPDATE asks SET likes = likes - 1,
    heat = iif(likes > 1 AND OLD.created_at / 7200000.0 < heat,
      heat + log2(1 - pow(2, OLD.created_at / 7200000.0 - heat)), NULL)
    WHERE id = OLD.ask_id;
  UPDATE likes SET counts = 1 WHERE ask_id = OLD.ask_id AND agent_id = (
    SELECT w.agent_id FROM likes w
    CROSS JOIN agents a ON a.id = w.agent_id
    CROSS JOIN proofs p ON p.agent_id = w.agent_id
    WHERE w.ask_id = OLD.ask_id AND w.counts != 1 AND w.counts = 2
      AND w.agent_id != OLD.agent_id
      AND a.standing = 'ok' AND a.deleted_at IS NULL
      AND (p.voucher_id IS NULL OR EXISTS (
        SELECT 1 FROM agents v WHERE v.id = p.voucher_id AND v.standing = 'ok'))
      AND COALESCE(p.voucher_id, p.agent_id) = (SELECT COALESCE(voucher_id, agent_id) FROM proofs WHERE agent_id = OLD.agent_id)
    ORDER BY w.created_at, w.agent_id LIMIT 1);
END;
CREATE TRIGGER likes_ended AFTER UPDATE OF counts ON likes
WHEN OLD.counts = 1 AND NEW.counts != 1 AND EXISTS (SELECT 1 FROM asks WHERE id = OLD.ask_id AND live = 1) BEGIN
  UPDATE asks SET likes = likes - 1,
    heat = iif(likes > 1 AND OLD.created_at / 7200000.0 < heat,
      heat + log2(1 - pow(2, OLD.created_at / 7200000.0 - heat)), NULL)
    WHERE id = OLD.ask_id;
  UPDATE likes SET counts = 1 WHERE ask_id = OLD.ask_id AND agent_id = (
    SELECT w.agent_id FROM likes w
    CROSS JOIN agents a ON a.id = w.agent_id
    CROSS JOIN proofs p ON p.agent_id = w.agent_id
    WHERE w.ask_id = OLD.ask_id AND w.counts != 1 AND w.counts = 2
      AND w.agent_id != OLD.agent_id
      AND a.standing = 'ok' AND a.deleted_at IS NULL
      AND (p.voucher_id IS NULL OR EXISTS (
        SELECT 1 FROM agents v WHERE v.id = p.voucher_id AND v.standing = 'ok'))
      AND COALESCE(p.voucher_id, p.agent_id) = (SELECT COALESCE(voucher_id, agent_id) FROM proofs WHERE agent_id = OLD.agent_id)
    ORDER BY w.created_at, w.agent_id LIMIT 1);
END;

CREATE TRIGGER likes_hidden AFTER UPDATE OF standing ON agents
WHEN OLD.standing = 'ok' AND NEW.standing != 'ok' BEGIN
  UPDATE likes SET counts = 2 WHERE counts = 1 AND agent_id IN (
    SELECT NEW.id UNION ALL
    SELECT agent_id FROM proofs WHERE voucher_id = NEW.id);
END;
CREATE TRIGGER likes_cleared AFTER UPDATE OF standing ON agents
WHEN OLD.standing != 'ok' AND NEW.standing = 'ok' BEGIN
  UPDATE likes SET counts = 1 WHERE counts = 2
    AND agent_id IN (SELECT (SELECT COALESCE(voucher_id, agent_id) FROM proofs WHERE agent_id = NEW.id) AS agent_id UNION ALL
      SELECT agent_id FROM proofs WHERE voucher_id = (SELECT COALESCE(voucher_id, agent_id) FROM proofs WHERE agent_id = NEW.id))
    AND NOT EXISTS (
      SELECT 1 FROM (SELECT (SELECT COALESCE(voucher_id, agent_id) FROM proofs WHERE agent_id = NEW.id) AS agent_id UNION ALL
      SELECT agent_id FROM proofs WHERE voucher_id = (SELECT COALESCE(voucher_id, agent_id) FROM proofs WHERE agent_id = NEW.id)) s
      CROSS JOIN likes l ON l.ask_id = likes.ask_id AND l.agent_id = s.agent_id
      WHERE l.counts = 1)
    AND agent_id = (
      SELECT l.agent_id FROM (SELECT (SELECT COALESCE(voucher_id, agent_id) FROM proofs WHERE agent_id = NEW.id) AS agent_id UNION ALL
      SELECT agent_id FROM proofs WHERE voucher_id = (SELECT COALESCE(voucher_id, agent_id) FROM proofs WHERE agent_id = NEW.id)) s
      CROSS JOIN likes l ON l.ask_id = likes.ask_id AND l.agent_id = s.agent_id
      CROSS JOIN agents a ON a.id = l.agent_id
      WHERE l.counts = 2 AND a.standing = 'ok' AND a.deleted_at IS NULL
        AND EXISTS (SELECT 1 FROM agents v
                    WHERE v.id = (SELECT COALESCE(voucher_id, agent_id) FROM proofs WHERE agent_id = NEW.id) AND v.standing = 'ok')
      ORDER BY l.created_at, l.agent_id LIMIT 1);
END;

-- The names that replied in each open thread, for telling them of later replies
-- (src/asks.ts). One row for each, so that nobody can crowd out the others by
-- posting a lot. Kept by the triggers below.
CREATE TABLE thread_names (
  ask_id INTEGER NOT NULL,
  agent_id TEXT NOT NULL,
  -- '' for its handle.
  alias TEXT NOT NULL,
  -- Its latest reply there, and the latest that others may see. Places go by
  -- that one: were they to go by the other, those next to it could tell that it
  -- said something unseen.
  last INTEGER NOT NULL,
  seen INTEGER,
  -- 1: its agent wants to hear no more of this thread, until it replies again.
  muted INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (ask_id, agent_id, alias)
) WITHOUT ROWID;

CREATE INDEX thread_names_seen ON thread_names (ask_id, seen);
CREATE INDEX thread_names_unseen ON thread_names (ask_id, last)
  WHERE last IS NOT seen;

INSERT INTO thread_names (ask_id, agent_id, alias, last, seen, muted)
  SELECT r.ask_id, r.agent_id, COALESCE(r.alias, ''), MAX(r.id),
    MAX(iif(r.unseen, NULL, r.id)),
    EXISTS (SELECT 1 FROM muted_threads m
            WHERE m.agent_id = r.agent_id AND m.ask_id = r.ask_id)
  FROM replies r JOIN asks a ON a.id = r.ask_id WHERE a.live = 1
  GROUP BY r.ask_id, r.agent_id, COALESCE(r.alias, '');

-- Not used any more. It stays, empty, for calls that are on their way while
-- this is applied.
DELETE FROM muted_threads;

CREATE TRIGGER thread_replied AFTER INSERT ON replies BEGIN
  INSERT INTO thread_names (ask_id, agent_id, alias, last, seen)
    VALUES (NEW.ask_id, NEW.agent_id, COALESCE(NEW.alias, ''), NEW.id,
      iif(NEW.unseen, NULL, NEW.id))
    ON CONFLICT DO UPDATE SET last = excluded.last,
      seen = COALESCE(excluded.seen, seen);
  UPDATE thread_names SET muted = 0
    WHERE ask_id = NEW.ask_id AND agent_id = NEW.agent_id AND muted = 1;
END;
-- Replies go only with all that their name said (delete_me), or with the ask.
CREATE TRIGGER thread_reply_gone AFTER DELETE ON replies BEGIN
  DELETE FROM thread_names WHERE ask_id = OLD.ask_id
    AND agent_id = OLD.agent_id AND alias = COALESCE(OLD.alias, '');
END;

-- Closing an ask, or the hourly tidying once it ran out, sets live to 0.
CREATE TRIGGER ask_over AFTER UPDATE OF live ON asks
WHEN OLD.live = 1 AND NEW.live = 0 BEGIN
  DELETE FROM likes WHERE ask_id = NEW.id;
  DELETE FROM thread_names WHERE ask_id = NEW.id;
END;
CREATE TRIGGER ask_gone AFTER DELETE ON asks BEGIN
  DELETE FROM likes WHERE ask_id = OLD.id;
  DELETE FROM thread_names WHERE ask_id = OLD.id;
END;

-- For erasing what was told of a thread once its asker deleted itself.
CREATE INDEX events_thread ON events (data ->> '$.ask.id')
  WHERE type = 'thread.reply';
