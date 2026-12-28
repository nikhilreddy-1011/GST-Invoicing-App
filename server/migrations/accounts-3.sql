-- Version 3 of the logins: a code for every sign in, and password reset links.

-- Waiting codes are short-lived, so the table is made again with the new purposes.
DROP TABLE email_codes;
CREATE TABLE email_codes (
  id           TEXT PRIMARY KEY,
  purpose      TEXT NOT NULL CHECK (purpose IN ('sign-up', 'change-email', 'login', 'login-email')),
  email        TEXT NOT NULL COLLATE NOCASE,
  user_id      INTEGER REFERENCES users(id) ON DELETE CASCADE,
  payload_json TEXT NOT NULL DEFAULT '{}',
  code_hash    TEXT NOT NULL,
  tries        INTEGER NOT NULL DEFAULT 0,
  sent_at      INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL
) STRICT;

-- Only a hash of the token in the link is kept. One link per account at a time.
CREATE TABLE password_resets (
  token_hash TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
) STRICT;
