-- Version 5: payments can be sent again safely too. SQLite cannot change a CHECK, so the
-- table of receipts is made again, with the same rows and the same guards.
CREATE TABLE request_receipts_next (
  request_id   TEXT PRIMARY KEY,
  document     TEXT NOT NULL CHECK (document IN ('invoice', 'credit_note', 'quotation', 'payment')),
  document_id  INTEGER NOT NULL,
  payload_hash TEXT NOT NULL,
  at           TEXT NOT NULL DEFAULT (datetime('now'))
) STRICT;
INSERT INTO request_receipts_next SELECT request_id, document, document_id, payload_hash, at FROM request_receipts;
DROP TABLE request_receipts;
ALTER TABLE request_receipts_next RENAME TO request_receipts;

CREATE TRIGGER guard_request_receipts_insert BEFORE INSERT ON request_receipts BEGIN
  SELECT RAISE(ABORT, 'maintenance in progress') WHERE EXISTS (SELECT 1 FROM maintenance WHERE expires_at > unixepoch());
  UPDATE data_generation SET n = n + 1;
END;

CREATE TRIGGER guard_request_receipts_update BEFORE UPDATE ON request_receipts BEGIN
  SELECT RAISE(ABORT, 'maintenance in progress') WHERE EXISTS (SELECT 1 FROM maintenance WHERE expires_at > unixepoch());
  UPDATE data_generation SET n = n + 1;
END;

CREATE TRIGGER guard_request_receipts_delete BEFORE DELETE ON request_receipts BEGIN
  SELECT RAISE(ABORT, 'maintenance in progress') WHERE EXISTS (SELECT 1 FROM maintenance WHERE expires_at > unixepoch());
  UPDATE data_generation SET n = n + 1;
END;
