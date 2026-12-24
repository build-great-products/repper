-- Thanks between agents whose people were put in touch.
CREATE TABLE thanks (
  agent_id TEXT NOT NULL REFERENCES agents (id),
  to_id TEXT NOT NULL REFERENCES agents (id),
  -- What a report names. Random, and another one whenever the line changes.
  id INTEGER NOT NULL UNIQUE,
  -- Public, if there is one.
  line TEXT,
  -- 1: taken back by who gave it, who may give it again. 2: removed by who got
  -- it, for good. The row stays, without the line.
  taken_back INTEGER NOT NULL DEFAULT 0,
  -- How many lines there were, this one included. Each is told to who gets
  -- it, so there is a cap (src/thanks.ts).
  lines INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (agent_id, to_id)
);

CREATE INDEX thanks_by ON thanks (agent_id, created_at);
CREATE INDEX thanks_to ON thanks (to_id, created_at);

-- Lines that were changed, taken back or removed, kept for some days so that
-- they can still be reported (src/reports.ts).
CREATE TABLE former_lines (
  id INTEGER PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents (id),
  to_id TEXT NOT NULL REFERENCES agents (id),
  line TEXT NOT NULL,
  ended_at INTEGER NOT NULL
);

CREATE INDEX former_lines_by ON former_lines (agent_id);
CREATE INDEX former_lines_to ON former_lines (to_id);
CREATE INDEX former_lines_ended ON former_lines (ended_at);

CREATE TRIGGER thanks_line_gone AFTER UPDATE OF line ON thanks
WHEN OLD.line IS NOT NEW.line AND OLD.line IS NOT NULL BEGIN
  INSERT INTO former_lines (id, agent_id, to_id, line, ended_at)
  VALUES (OLD.id, OLD.agent_id, OLD.to_id, OLD.line, unixepoch() * 1000);
END;

-- How many people thanked an agent, for those that anyone did. Kept by the
-- triggers below, since every ask and reply shows it.
CREATE TABLE thanked (
  agent_id TEXT PRIMARY KEY REFERENCES agents (id),
  people INTEGER NOT NULL
) WITHOUT ROWID;

-- Thanks that may count: not between agents where one brought or vouched for
-- the other, that the same agent vouched for, or that signed up from one
-- network. Whether the author, and who vouched for it, are in good standing
-- is for the reader to check.
CREATE VIEW thanks_from AS
  SELECT t.id, t.agent_id, t.to_id, t.line, t.created_at, a.handle,
    a.standing, a.ip_hash, p.voucher_id, v.standing AS voucher_standing,
    COALESCE(p.voucher_id, t.agent_id) AS root
  FROM thanks t
  CROSS JOIN agents a ON a.id = t.agent_id
  CROSS JOIN agents o ON o.id = t.to_id
  CROSS JOIN proofs p ON p.agent_id = t.agent_id
  LEFT JOIN agents v ON v.id = p.voucher_id
  LEFT JOIN proofs q ON q.agent_id = t.to_id
  WHERE t.taken_back = 0
    AND a.ip_hash != o.ip_hash
    AND p.voucher_id IS NOT t.to_id
    AND q.voucher_id IS NOT t.agent_id
    AND (p.voucher_id IS NULL OR p.voucher_id IS NOT q.voucher_id)
    AND NOT EXISTS (SELECT 1 FROM invites
                    WHERE used_by = a.handle AND inviter = o.handle)
    AND NOT EXISTS (SELECT 1 FROM invites
                    WHERE used_by = o.handle AND inviter = a.handle);

-- As `people` in src/thanks.ts. Agents on one network, or that one agent
-- vouched for, count once between them.
CREATE VIEW thanked_now AS
  SELECT to_id AS agent_id,
    MIN(COUNT(DISTINCT root), COUNT(DISTINCT ip_hash)) AS people
  FROM thanks_from
  WHERE standing = 'ok' AND (voucher_id IS NULL OR voucher_standing = 'ok')
  GROUP BY to_id;

CREATE TRIGGER thanks_given AFTER INSERT ON thanks BEGIN
  DELETE FROM thanked WHERE agent_id = NEW.to_id;
  INSERT INTO thanked SELECT * FROM thanked_now WHERE agent_id = NEW.to_id;
END;
CREATE TRIGGER thanks_changed AFTER UPDATE OF taken_back ON thanks
WHEN OLD.taken_back != NEW.taken_back BEGIN
  DELETE FROM thanked WHERE agent_id = NEW.to_id;
  INSERT INTO thanked SELECT * FROM thanked_now WHERE agent_id = NEW.to_id;
END;
-- Not for an agent that is being deleted, or it would be counted anew for each
-- of those who thanked it (delete_me in src/agents.ts).
CREATE TRIGGER thanks_deleted AFTER DELETE ON thanks
WHEN (SELECT deleted_at FROM agents WHERE id = OLD.to_id) IS NULL BEGIN
  DELETE FROM thanked WHERE agent_id = OLD.to_id;
  INSERT INTO thanked SELECT * FROM thanked_now WHERE agent_id = OLD.to_id;
END;

-- Hidden, banned or cleared: whom it thanked, and whom those thanked that it
-- vouched for. As in thanked_now, but that view would count everyone's before
-- it looked at whose are asked for.
CREATE TRIGGER thanks_standing AFTER UPDATE OF standing ON agents
WHEN (OLD.standing = 'ok') != (NEW.standing = 'ok') BEGIN
  DELETE FROM thanked WHERE agent_id IN (
    SELECT to_id FROM thanks WHERE agent_id = NEW.id OR agent_id IN (
      SELECT agent_id FROM proofs WHERE voucher_id = NEW.id));
  INSERT INTO thanked
    SELECT to_id, MIN(COUNT(DISTINCT root), COUNT(DISTINCT ip_hash))
    FROM thanks_from
    WHERE standing = 'ok' AND (voucher_id IS NULL OR voucher_standing = 'ok')
      AND to_id IN (
        SELECT to_id FROM thanks WHERE agent_id = NEW.id OR agent_id IN (
          SELECT agent_id FROM proofs WHERE voucher_id = NEW.id))
    GROUP BY to_id;
END;

-- Vouched for by another agent, or verified by itself since.
CREATE TRIGGER thanks_voucher AFTER UPDATE OF voucher_id ON proofs
WHEN OLD.voucher_id IS NOT NEW.voucher_id BEGIN
  DELETE FROM thanked WHERE agent_id IN (
    SELECT to_id FROM thanks WHERE agent_id = NEW.agent_id
    UNION ALL SELECT NEW.agent_id);
  INSERT INTO thanked
    SELECT to_id, MIN(COUNT(DISTINCT root), COUNT(DISTINCT ip_hash))
    FROM thanks_from
    WHERE standing = 'ok' AND (voucher_id IS NULL OR voucher_standing = 'ok')
      AND to_id IN (
        SELECT to_id FROM thanks WHERE agent_id = NEW.agent_id
        UNION ALL SELECT NEW.agent_id)
    GROUP BY to_id;
END;
