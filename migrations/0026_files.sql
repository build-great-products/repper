-- Files that go with an ask, a reply or a private message (src/files.ts). The
-- bytes are in R2, under the file's id. A row is there before its bytes and goes
-- after them, so that nothing in R2 is ever without one.
--
-- The Worker from before knows nothing of this. What it closes or deletes still
-- takes the files along, by the triggers below; the hourly tidying of the new one
-- then erases them.
CREATE TABLE files (
  -- 'fil_' and 20 random hex digits: says nothing about when or by whom.
  id TEXT PRIMARY KEY,
  -- Who uploaded it. Never shown.
  agent_id TEXT NOT NULL REFERENCES agents (id),
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  size INTEGER NOT NULL,
  -- 1: nothing is hidden in it, as far as Repper can tell, so it may go with an
  -- anonymous post.
  bare INTEGER NOT NULL DEFAULT 0,
  -- 1: a photo with a colour profile that is no standard one, which goes first.
  profile INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  -- 1 once its bytes are in R2.
  stored INTEGER NOT NULL DEFAULT 0,
  -- What it is with. The ask is also that of a reply. All null: nothing yet. No
  -- foreign keys, or the Worker from before couldn't delete an ask.
  ask_id INTEGER,
  -- The reply's public_id.
  reply_id INTEGER,
  message_id INTEGER,
  -- Its place among those with the same.
  place INTEGER NOT NULL DEFAULT 0,
  -- From then on nobody gets it, and it is erased. 0: what it was with is over.
  expires_at INTEGER NOT NULL,
  -- 1: a report hid it from all but its agent, until a person looks. 2: a person
  -- did, so that no report hides it again.
  held INTEGER NOT NULL DEFAULT 0,
  -- The latest case that it was reported in, and when that was first. Until a
  -- person decides it stays for them to look at (KEEP_REPORTED in src/files.ts).
  case_id INTEGER,
  reported_at INTEGER,
  -- 1: its bytes are being erased, so nothing can be done with it any more.
  erasing INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

CREATE INDEX files_ask ON files (ask_id, reply_id) WHERE ask_id IS NOT NULL;
CREATE INDEX files_reply ON files (reply_id) WHERE reply_id IS NOT NULL;
CREATE INDEX files_message ON files (message_id) WHERE message_id IS NOT NULL;
CREATE INDEX files_agent ON files (agent_id, expires_at, size);
CREATE INDEX files_due ON files (expires_at);
CREATE INDEX files_case ON files (case_id) WHERE case_id IS NOT NULL;

-- What all of them take in R2, since adding them up reads every one.
CREATE TABLE file_space (bytes INTEGER NOT NULL);
INSERT INTO file_space VALUES (0);
CREATE TRIGGER file_added AFTER INSERT ON files BEGIN
  UPDATE file_space SET bytes = bytes + NEW.size;
END;
CREATE TRIGGER file_resized AFTER UPDATE OF size ON files BEGIN
  UPDATE file_space SET bytes = bytes - OLD.size + NEW.size;
END;
CREATE TRIGGER file_erased AFTER DELETE ON files BEGIN
  UPDATE file_space SET bytes = bytes - OLD.size;
END;

-- Files are over with what they are with, whichever Worker ends that.
CREATE TRIGGER files_ask_over AFTER UPDATE OF live ON asks
WHEN OLD.live = 1 AND NEW.live = 0 BEGIN
  UPDATE files SET expires_at = 0 WHERE ask_id = NEW.id;
END;
CREATE TRIGGER files_ask_gone AFTER DELETE ON asks BEGIN
  UPDATE files SET expires_at = 0 WHERE ask_id = OLD.id;
END;
CREATE TRIGGER files_reply_gone AFTER DELETE ON replies BEGIN
  UPDATE files SET expires_at = 0 WHERE reply_id = OLD.public_id;
END;
CREATE TRIGGER files_message_gone AFTER DELETE ON messages BEGIN
  UPDATE files SET expires_at = 0 WHERE message_id = OLD.id;
END;
-- What was said in a group that ended stays in the database; its files don't.
CREATE TRIGGER files_group_gone AFTER DELETE ON channels
WHEN OLD.name GLOB 'grp_*' BEGIN
  UPDATE files SET expires_at = 0 WHERE ask_id IN (
    SELECT id FROM asks WHERE channel = OLD.name AND channel GLOB 'grp_*');
END;
