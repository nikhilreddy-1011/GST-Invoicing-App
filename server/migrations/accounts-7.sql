-- Version 7 of the logins: proof that a phone number belongs to the account, and the SMS codes
-- that are waiting. A number saved before this stays unverified.
ALTER TABLE users ADD COLUMN phone_verified_at TEXT;
-- Which provider proved it. A number proved by the test provider counts only in local test mode.
ALTER TABLE users ADD COLUMN phone_verified_by TEXT;

-- The code itself is never here: the SMS provider makes and checks it. One row per number,
-- because the provider only ever checks the latest code of a number.
CREATE TABLE phone_codes (
  id           TEXT PRIMARY KEY,
  purpose      TEXT NOT NULL CHECK (purpose IN ('sign-up', 'phone')),
  phone        TEXT NOT NULL UNIQUE,
  user_id      INTEGER REFERENCES users(id) ON DELETE CASCADE,
  owner        TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  tries        INTEGER NOT NULL DEFAULT 0,
  sends        INTEGER NOT NULL DEFAULT 0,
  checking     INTEGER NOT NULL DEFAULT 0,
  sent_at      INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL
) STRICT;
