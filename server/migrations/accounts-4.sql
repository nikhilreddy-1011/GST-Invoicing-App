-- Version 4 of the logins: a permanent account number that is never used again, the journal
-- checkpoints and deletion records, and databases that must not be handed out.
ALTER TABLE users ADD COLUMN uid TEXT;
UPDATE users SET uid = lower(hex(randomblob(16)));
CREATE UNIQUE INDEX users_uid ON users (uid);
CREATE TRIGGER users_uid_new AFTER INSERT ON users WHEN NEW.uid IS NULL BEGIN
  UPDATE users SET uid = lower(hex(randomblob(16))) WHERE id = NEW.id;
END;
CREATE TRIGGER users_uid_fixed BEFORE UPDATE OF uid ON users WHEN OLD.uid IS NOT NULL BEGIN
  SELECT RAISE(ABORT, 'the account number is permanent');
END;

CREATE TABLE journal_checkpoints (
  account TEXT PRIMARY KEY,
  n       INTEGER NOT NULL,
  mac     TEXT NOT NULL
) STRICT;

CREATE TABLE deleted_accounts (
  account    TEXT PRIMARY KEY,
  deleted_at TEXT NOT NULL
) STRICT;

CREATE TABLE quarantined_slots (
  slot_id INTEGER PRIMARY KEY,
  reason  TEXT NOT NULL
) STRICT;

-- A restore into a spare database, so that an interrupted one can be finished.
CREATE TABLE restores (
  user_id    INTEGER PRIMARY KEY,
  new_slot   INTEGER,
  old_slot   INTEGER,
  state      TEXT NOT NULL CHECK (state IN ('loading', 'switched')),
  changed_at TEXT NOT NULL DEFAULT (datetime('now'))
) STRICT;
