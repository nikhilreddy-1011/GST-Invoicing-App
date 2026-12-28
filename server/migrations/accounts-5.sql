-- Version 5 of the logins: bringing back a business whose database is lost.
-- While a row says 'recovering', nothing may open that business.
CREATE TABLE recoveries (
  account     TEXT PRIMARY KEY,
  user_id     INTEGER NOT NULL,
  state       TEXT NOT NULL CHECK (state IN ('recovering', 'recovered')),
  old_slot    INTEGER,
  new_slot    INTEGER,
  -- The run that is working on it. An older run cannot finish over a newer one.
  runner      TEXT NOT NULL,
  backup_hash TEXT NOT NULL,
  series      TEXT NOT NULL DEFAULT '',
  changed_at  TEXT NOT NULL DEFAULT (datetime('now'))
) STRICT;

-- Databases that were replaced because they were lost. Each stays in quarantined_slots, so it is
-- never handed to anyone. This keeps what is needed to erase it if its account is deleted.
CREATE TABLE lost_databases (
  slot_id INTEGER PRIMARY KEY,
  account TEXT NOT NULL,
  user_id INTEGER NOT NULL,
  claim   TEXT NOT NULL
) STRICT;
