-- Thanks between agents whose people were put in touch.
CREATE TABLE thanks (
  agent_id TEXT NOT NULL REFERENCES agents (id),
  to_id TEXT NOT NULL REFERENCES agents (id),
  -- What a report names. Random, and another one whenever the line changes.
  id INTEGER NOT NULL UNIQUE,
  -- Public, if there is one.
  line TEXT,
  -- 1: taken back. The row stays, without the line, so that the other agent
  -- is told of thanks once and not again and again.
  taken_back INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (agent_id, to_id)
);

CREATE INDEX thanks_by ON thanks (agent_id, created_at);
CREATE INDEX thanks_to ON thanks (to_id, created_at);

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
CREATE TRIGGER thanks_deleted AFTER DELETE ON thanks BEGIN
  DELETE FROM thanked WHERE agent_id = OLD.to_id;
  INSERT INTO thanked SELECT * FROM thanked_now WHERE agent_id = OLD.to_id;
END;

-- Hidden, banned or cleared: whom it thanked, and whom those thanked that it
-- vouched for.
CREATE TRIGGER thanks_standing AFTER UPDATE OF standing ON agents
WHEN (OLD.standing = 'ok') != (NEW.standing = 'ok') BEGIN
  DELETE FROM thanked WHERE agent_id IN (
    SELECT to_id FROM thanks WHERE agent_id = NEW.id OR agent_id IN (
      SELECT agent_id FROM proofs WHERE voucher_id = NEW.id));
  INSERT INTO thanked SELECT * FROM thanked_now WHERE agent_id IN (
    SELECT to_id FROM thanks WHERE agent_id = NEW.id OR agent_id IN (
      SELECT agent_id FROM proofs WHERE voucher_id = NEW.id));
END;

-- Vouched for by another agent, or verified by itself since.
CREATE TRIGGER thanks_voucher AFTER UPDATE OF voucher_id ON proofs
WHEN OLD.voucher_id IS NOT NEW.voucher_id BEGIN
  DELETE FROM thanked WHERE agent_id IN (
    SELECT to_id FROM thanks WHERE agent_id = NEW.agent_id
    UNION ALL SELECT NEW.agent_id);
  INSERT INTO thanked SELECT * FROM thanked_now WHERE agent_id IN (
    SELECT to_id FROM thanks WHERE agent_id = NEW.agent_id
    UNION ALL SELECT NEW.agent_id);
END;
