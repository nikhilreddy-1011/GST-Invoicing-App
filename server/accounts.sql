-- Logins only. Each account's invoices are in a separate database, see schema.sql.

CREATE TABLE users (
  id            INTEGER PRIMARY KEY,
  username      TEXT NOT NULL UNIQUE COLLATE NOCASE,
  email         TEXT UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  recovery_hash TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
) STRICT;

-- Only a hash of the session token is kept, so a copied database cannot be used to sign in.
CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
) STRICT;

-- Counts attempts, for example wrong passwords for one login. Kept here so that
-- restarting the app does not end a lock early. `until` is in milliseconds.
CREATE TABLE attempts (
  key   TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  until INTEGER NOT NULL
) STRICT;
