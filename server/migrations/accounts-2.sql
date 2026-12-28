-- Version 2 of the logins: confirmed email addresses, email codes and a list of devices.

ALTER TABLE users ADD COLUMN email_verified_at TEXT;

ALTER TABLE sessions ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sessions ADD COLUMN last_seen_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sessions ADD COLUMN user_agent TEXT NOT NULL DEFAULT '';

-- A six-digit code that was sent to an address and is waiting to be typed in.
-- For a new account, payload_json holds what was entered. The account is created only after the code.
CREATE TABLE email_codes (
  id           TEXT PRIMARY KEY,
  purpose      TEXT NOT NULL CHECK (purpose IN ('sign-up', 'change-email', 'reset-password')),
  email        TEXT NOT NULL COLLATE NOCASE,
  user_id      INTEGER REFERENCES users(id) ON DELETE CASCADE,
  payload_json TEXT NOT NULL DEFAULT '{}',
  code_hash    TEXT NOT NULL,
  tries        INTEGER NOT NULL DEFAULT 0,
  sent_at      INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL
) STRICT;
