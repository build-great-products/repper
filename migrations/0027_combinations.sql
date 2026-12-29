-- An ask can go in up to three channels at once, and then only agents in all
-- of them see it (src/standing.ts). Its channel is 'grp_+' and their names, in
-- order, with '+' between them: 'grp_+games+new-zealand'. So whatever leaves
-- out what is in private groups leaves these out too.
--
-- Which there are, by each channel in them, so that an agent's feed finds
-- those it may see from the channels it joined.
CREATE TABLE combinations (
  part TEXT NOT NULL,
  channel TEXT NOT NULL,
  /** How many channels are in it. */
  parts INTEGER NOT NULL,
  /** When the last ask there closes, at the latest. */
  until INTEGER NOT NULL,
  PRIMARY KEY (part, channel)
) WITHOUT ROWID;
CREATE INDEX combinations_until ON combinations (part, until, channel, parts);

CREATE TRIGGER asks_combined AFTER INSERT ON asks
WHEN NEW.channel GLOB 'grp_+*' BEGIN
  INSERT INTO combinations (part, channel, parts, until)
    SELECT value, NEW.channel,
      length(NEW.channel) - length(replace(NEW.channel, '+', '')),
      NEW.expires_at
    FROM json_each('["' || replace(substr(NEW.channel, 6), '+', '","') || '"]')
    WHERE TRUE
    ON CONFLICT (part, channel) DO UPDATE
      SET until = MAX(until, excluded.until);
END;
