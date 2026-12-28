-- An append-only, signed list of events for each account. It lives in its own database, so that
-- restoring a business database or the central database does not take it back in time.
CREATE TABLE IF NOT EXISTS events (
  account    TEXT NOT NULL,
  n          INTEGER NOT NULL CHECK (n >= 1),
  kind       TEXT NOT NULL CHECK (kind IN ('reserve', 'delete', 'recovery', 'security')),
  request_id TEXT NOT NULL DEFAULT '',
  document   TEXT NOT NULL DEFAULT '',
  fy         TEXT NOT NULL DEFAULT '',
  seq        INTEGER NOT NULL DEFAULT 0,
  detail     TEXT NOT NULL DEFAULT '',
  at         TEXT NOT NULL,
  mac        TEXT NOT NULL,
  PRIMARY KEY (account, n)
) STRICT;
CREATE INDEX IF NOT EXISTS events_request ON events (account, request_id) WHERE kind = 'reserve';
CREATE INDEX IF NOT EXISTS events_numbers ON events (account, document, fy, seq) WHERE kind = 'reserve';
CREATE INDEX IF NOT EXISTS events_kind ON events (kind, account);
CREATE TRIGGER IF NOT EXISTS events_no_update BEFORE UPDATE ON events BEGIN SELECT RAISE(ABORT, 'the journal cannot be edited'); END;
CREATE TRIGGER IF NOT EXISTS events_no_delete BEFORE DELETE ON events BEGIN SELECT RAISE(ABORT, 'the journal cannot be edited'); END;
CREATE TRIGGER IF NOT EXISTS events_in_order BEFORE INSERT ON events
  WHEN NEW.n <> (SELECT COALESCE(MAX(n), 0) + 1 FROM events WHERE account = NEW.account)
  BEGIN SELECT RAISE(ABORT, 'the journal is append only'); END;
