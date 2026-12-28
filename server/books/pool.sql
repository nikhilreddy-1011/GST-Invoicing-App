-- The pool of business databases. It exists only in the central database of a Turso setup.
-- The databases are made by hand in Turso and registered here. The app never creates one.

CREATE TABLE IF NOT EXISTS book_slots (
  id             INTEGER PRIMARY KEY,
  name           TEXT NOT NULL UNIQUE,
  url            TEXT NOT NULL UNIQUE,
  -- The token of this one database, encrypted with TURSO_TOKEN_KEY, which is not stored here.
  token_sealed   TEXT NOT NULL,
  state          TEXT NOT NULL DEFAULT 'free' CHECK (state IN ('free', 'reserved', 'assigned', 'wiping')),
  role           TEXT CHECK (role IN ('active', 'spare')),
  user_id        INTEGER REFERENCES users(id),
  -- Written into the business database too. User numbers can be used again, this cannot.
  claim          TEXT UNIQUE,
  -- Set once the tables exist. An empty database after that means data went missing.
  prepared       INTEGER NOT NULL DEFAULT 0 CHECK (prepared IN (0, 1)),
  reserved_for   TEXT UNIQUE COLLATE NOCASE,
  reserved_until INTEGER,
  CHECK (
    CASE state
      WHEN 'free' THEN user_id IS NULL AND role IS NULL AND claim IS NULL AND prepared = 0 AND reserved_for IS NULL AND reserved_until IS NULL
      WHEN 'reserved' THEN user_id IS NULL AND role IS NULL AND claim IS NULL AND prepared = 0 AND reserved_for IS NOT NULL AND reserved_until IS NOT NULL
      ELSE user_id IS NOT NULL AND role IS NOT NULL AND claim IS NOT NULL AND reserved_for IS NULL AND reserved_until IS NULL
    END
  )
) STRICT;

-- One account has one database in use. It may also have any number of spares.
CREATE UNIQUE INDEX IF NOT EXISTS book_slots_one_active ON book_slots (user_id) WHERE role = 'active';
CREATE INDEX IF NOT EXISTS book_slots_user ON book_slots (user_id);

-- Accounts that asked to be deleted and whose data is not all removed yet.
CREATE TABLE IF NOT EXISTS account_deletions (
  user_id      INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  requested_at TEXT NOT NULL DEFAULT (datetime('now'))
) STRICT;
