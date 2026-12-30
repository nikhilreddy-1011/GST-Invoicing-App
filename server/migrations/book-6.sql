-- Version 6: invoice editing, value credit notes, debit notes, refunds, voided payments,
-- invoice discounts, 0% classifications and saved logos. Every existing row is kept.

DROP VIEW invoice_balances;

ALTER TABLE business ADD COLUMN debit_note_prefix TEXT NOT NULL DEFAULT 'DBN';
ALTER TABLE business ADD COLUMN declaration TEXT NOT NULL DEFAULT '';
ALTER TABLE business ADD COLUMN signature BLOB;
ALTER TABLE business ADD COLUMN signature_type TEXT;

-- The logo and signature as they were when a document was issued.
CREATE TABLE images (
  hash  TEXT PRIMARY KEY,
  type  TEXT NOT NULL,
  bytes BLOB NOT NULL
) STRICT;

ALTER TABLE items ADD COLUMN description TEXT NOT NULL DEFAULT '';
ALTER TABLE items ADD COLUMN supply_class TEXT NOT NULL DEFAULT '' CHECK (supply_class IN ('', 'nil', 'exempt', 'non_gst'));

ALTER TABLE invoices ADD COLUMN revision INTEGER NOT NULL DEFAULT 0;
ALTER TABLE invoices ADD COLUMN discount_type TEXT NOT NULL DEFAULT 'amount' CHECK (discount_type IN ('percent', 'amount'));
ALTER TABLE invoices ADD COLUMN discount_value INTEGER NOT NULL DEFAULT 0;
ALTER TABLE invoice_lines ADD COLUMN supply_class TEXT NOT NULL DEFAULT '';
ALTER TABLE invoice_lines ADD COLUMN invoice_discount INTEGER NOT NULL DEFAULT 0;
ALTER TABLE quotations ADD COLUMN discount_type TEXT NOT NULL DEFAULT 'amount' CHECK (discount_type IN ('percent', 'amount'));
ALTER TABLE quotations ADD COLUMN discount_value INTEGER NOT NULL DEFAULT 0;
ALTER TABLE quotation_lines ADD COLUMN supply_class TEXT NOT NULL DEFAULT '';
ALTER TABLE quotation_lines ADD COLUMN invoice_discount INTEGER NOT NULL DEFAULT 0;

-- A payment typed in by mistake is voided, not erased, so the history stays complete.
ALTER TABLE payments ADD COLUMN voided_at TEXT NOT NULL DEFAULT '';
ALTER TABLE payments ADD COLUMN void_reason TEXT NOT NULL DEFAULT '';

-- Each earlier version of an edited invoice, exactly as it was.
CREATE TABLE invoice_revisions (
  id            INTEGER PRIMARY KEY,
  invoice_id    INTEGER NOT NULL REFERENCES invoices(id),
  revision      INTEGER NOT NULL,
  at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  reason        TEXT NOT NULL,
  snapshot_json TEXT NOT NULL,
  UNIQUE (invoice_id, revision)
) STRICT;
CREATE TRIGGER invoice_revisions_no_delete BEFORE DELETE ON invoice_revisions
BEGIN SELECT RAISE(ABORT, 'Invoice history cannot be changed'); END;

-- 'return' credits a quantity; 'value' reduces the price without goods coming back (quantity 0).
ALTER TABLE credit_notes ADD COLUMN kind TEXT NOT NULL DEFAULT 'return' CHECK (kind IN ('return', 'value'));

CREATE TABLE credit_note_lines_next (
  id              INTEGER PRIMARY KEY,
  credit_note_id  INTEGER NOT NULL REFERENCES credit_notes(id),
  invoice_line_id INTEGER NOT NULL REFERENCES invoice_lines(id),
  qty_milli       INTEGER NOT NULL CHECK (qty_milli >= 0),
  taxable         INTEGER NOT NULL,
  cgst            INTEGER NOT NULL,
  sgst            INTEGER NOT NULL,
  igst            INTEGER NOT NULL,
  total           INTEGER NOT NULL,
  UNIQUE (credit_note_id, invoice_line_id)
) STRICT;
INSERT INTO credit_note_lines_next SELECT id, credit_note_id, invoice_line_id, qty_milli, taxable, cgst, sgst, igst, total FROM credit_note_lines;
DROP TABLE credit_note_lines;
ALTER TABLE credit_note_lines_next RENAME TO credit_note_lines;

CREATE TABLE debit_notes (
  id            INTEGER PRIMARY KEY,
  number        TEXT NOT NULL UNIQUE,
  fy            TEXT NOT NULL,
  seq           INTEGER NOT NULL,
  note_date     TEXT NOT NULL,
  invoice_id    INTEGER NOT NULL REFERENCES invoices(id),
  reason        TEXT NOT NULL,
  taxable       INTEGER NOT NULL,
  cgst          INTEGER NOT NULL,
  sgst          INTEGER NOT NULL,
  igst          INTEGER NOT NULL,
  round_off     INTEGER NOT NULL,
  total         INTEGER NOT NULL,
  status        TEXT NOT NULL DEFAULT 'issued' CHECK (status IN ('issued', 'cancelled')),
  cancel_reason TEXT NOT NULL DEFAULT '',
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (fy, seq)
) STRICT;
CREATE INDEX debit_notes_date ON debit_notes (note_date);
CREATE INDEX debit_notes_invoice ON debit_notes (invoice_id);
CREATE TRIGGER debit_notes_no_delete BEFORE DELETE ON debit_notes
BEGIN SELECT RAISE(ABORT, 'Debit notes cannot be deleted'); END;

CREATE TABLE debit_note_lines (
  id              INTEGER PRIMARY KEY,
  debit_note_id   INTEGER NOT NULL REFERENCES debit_notes(id),
  invoice_line_id INTEGER NOT NULL REFERENCES invoice_lines(id),
  taxable         INTEGER NOT NULL CHECK (taxable > 0),
  cgst            INTEGER NOT NULL,
  sgst            INTEGER NOT NULL,
  igst            INTEGER NOT NULL,
  total           INTEGER NOT NULL,
  UNIQUE (debit_note_id, invoice_line_id)
) STRICT;

-- Money actually returned to a customer. A credit note alone never means money moved.
CREATE TABLE refunds (
  id             INTEGER PRIMARY KEY,
  invoice_id     INTEGER NOT NULL REFERENCES invoices(id),
  credit_note_id INTEGER NOT NULL REFERENCES credit_notes(id),
  refund_date    TEXT NOT NULL,
  amount         INTEGER NOT NULL CHECK (amount > 0),
  mode           TEXT NOT NULL CHECK (mode IN ('upi', 'bank', 'cash', 'cheque', 'card')),
  reference      TEXT NOT NULL DEFAULT '',
  voided_at      TEXT NOT NULL DEFAULT '',
  void_reason    TEXT NOT NULL DEFAULT '',
  created_at     TEXT NOT NULL DEFAULT (datetime('now'))
) STRICT;
CREATE INDEX refunds_invoice ON refunds (invoice_id);
CREATE INDEX refunds_date ON refunds (refund_date);
CREATE TRIGGER refunds_no_delete BEFORE DELETE ON refunds
BEGIN SELECT RAISE(ABORT, 'Refunds cannot be deleted'); END;

-- Debit notes have a number series of their own. SQLite cannot change a CHECK, so three tables are made again.
CREATE TABLE counters_next (
  document TEXT NOT NULL CHECK (document IN ('invoice', 'credit_note', 'quotation', 'debit_note')),
  fy       TEXT NOT NULL,
  last_seq INTEGER NOT NULL,
  PRIMARY KEY (document, fy)
) STRICT;
INSERT INTO counters_next SELECT document, fy, last_seq FROM counters;
DROP TABLE counters;
ALTER TABLE counters_next RENAME TO counters;

CREATE TABLE recovery_series_next (
  document TEXT PRIMARY KEY CHECK (document IN ('invoice', 'credit_note', 'quotation', 'debit_note')),
  prefix   TEXT NOT NULL
) STRICT;
INSERT INTO recovery_series_next SELECT document, prefix FROM recovery_series;
DROP TABLE recovery_series;
ALTER TABLE recovery_series_next RENAME TO recovery_series;

CREATE TABLE request_receipts_next (
  request_id   TEXT PRIMARY KEY,
  document     TEXT NOT NULL CHECK (document IN ('invoice', 'credit_note', 'quotation', 'payment', 'debit_note', 'refund')),
  document_id  INTEGER NOT NULL,
  payload_hash TEXT NOT NULL,
  at           TEXT NOT NULL DEFAULT (datetime('now'))
) STRICT;
INSERT INTO request_receipts_next SELECT request_id, document, document_id, payload_hash, at FROM request_receipts;
DROP TABLE request_receipts;
ALTER TABLE request_receipts_next RENAME TO request_receipts;

-- What each customer still owes. A negative balance means money is owed back to them.
CREATE VIEW invoice_balances AS
SELECT
  invoice_id, credited, debited, paid, refunded,
  CASE WHEN status = 'cancelled' THEN 0 ELSE total + debited - credited - paid + refunded END AS balance
FROM (
  SELECT
    i.id AS invoice_id,
    i.status AS status,
    i.total AS total,
    COALESCE((SELECT SUM(total) FROM credit_notes WHERE invoice_id = i.id AND status = 'issued'), 0) AS credited,
    COALESCE((SELECT SUM(total) FROM debit_notes WHERE invoice_id = i.id AND status = 'issued'), 0) AS debited,
    COALESCE((SELECT SUM(amount) FROM payments WHERE invoice_id = i.id AND voided_at = ''), 0) AS paid,
    COALESCE((SELECT SUM(amount) FROM refunds WHERE invoice_id = i.id AND voided_at = ''), 0) AS refunded
  FROM invoices i
);

CREATE TRIGGER guard_images_insert BEFORE INSERT ON images BEGIN
  SELECT RAISE(ABORT, 'maintenance in progress') WHERE EXISTS (SELECT 1 FROM maintenance WHERE expires_at > unixepoch());
  UPDATE data_generation SET n = n + 1;
END;

CREATE TRIGGER guard_images_update BEFORE UPDATE ON images BEGIN
  SELECT RAISE(ABORT, 'maintenance in progress') WHERE EXISTS (SELECT 1 FROM maintenance WHERE expires_at > unixepoch());
  UPDATE data_generation SET n = n + 1;
END;

CREATE TRIGGER guard_images_delete BEFORE DELETE ON images BEGIN
  SELECT RAISE(ABORT, 'maintenance in progress') WHERE EXISTS (SELECT 1 FROM maintenance WHERE expires_at > unixepoch());
  UPDATE data_generation SET n = n + 1;
END;

CREATE TRIGGER guard_invoice_revisions_insert BEFORE INSERT ON invoice_revisions BEGIN
  SELECT RAISE(ABORT, 'maintenance in progress') WHERE EXISTS (SELECT 1 FROM maintenance WHERE expires_at > unixepoch());
  UPDATE data_generation SET n = n + 1;
END;

CREATE TRIGGER guard_invoice_revisions_update BEFORE UPDATE ON invoice_revisions BEGIN
  SELECT RAISE(ABORT, 'maintenance in progress') WHERE EXISTS (SELECT 1 FROM maintenance WHERE expires_at > unixepoch());
  UPDATE data_generation SET n = n + 1;
END;

CREATE TRIGGER guard_invoice_revisions_delete BEFORE DELETE ON invoice_revisions BEGIN
  SELECT RAISE(ABORT, 'maintenance in progress') WHERE EXISTS (SELECT 1 FROM maintenance WHERE expires_at > unixepoch());
  UPDATE data_generation SET n = n + 1;
END;

CREATE TRIGGER guard_credit_note_lines_insert BEFORE INSERT ON credit_note_lines BEGIN
  SELECT RAISE(ABORT, 'maintenance in progress') WHERE EXISTS (SELECT 1 FROM maintenance WHERE expires_at > unixepoch());
  UPDATE data_generation SET n = n + 1;
END;

CREATE TRIGGER guard_credit_note_lines_update BEFORE UPDATE ON credit_note_lines BEGIN
  SELECT RAISE(ABORT, 'maintenance in progress') WHERE EXISTS (SELECT 1 FROM maintenance WHERE expires_at > unixepoch());
  UPDATE data_generation SET n = n + 1;
END;

CREATE TRIGGER guard_credit_note_lines_delete BEFORE DELETE ON credit_note_lines BEGIN
  SELECT RAISE(ABORT, 'maintenance in progress') WHERE EXISTS (SELECT 1 FROM maintenance WHERE expires_at > unixepoch());
  UPDATE data_generation SET n = n + 1;
END;

CREATE TRIGGER guard_debit_notes_insert BEFORE INSERT ON debit_notes BEGIN
  SELECT RAISE(ABORT, 'maintenance in progress') WHERE EXISTS (SELECT 1 FROM maintenance WHERE expires_at > unixepoch());
  UPDATE data_generation SET n = n + 1;
END;

CREATE TRIGGER guard_debit_notes_update BEFORE UPDATE ON debit_notes BEGIN
  SELECT RAISE(ABORT, 'maintenance in progress') WHERE EXISTS (SELECT 1 FROM maintenance WHERE expires_at > unixepoch());
  UPDATE data_generation SET n = n + 1;
END;

CREATE TRIGGER guard_debit_notes_delete BEFORE DELETE ON debit_notes BEGIN
  SELECT RAISE(ABORT, 'maintenance in progress') WHERE EXISTS (SELECT 1 FROM maintenance WHERE expires_at > unixepoch());
  UPDATE data_generation SET n = n + 1;
END;

CREATE TRIGGER guard_debit_note_lines_insert BEFORE INSERT ON debit_note_lines BEGIN
  SELECT RAISE(ABORT, 'maintenance in progress') WHERE EXISTS (SELECT 1 FROM maintenance WHERE expires_at > unixepoch());
  UPDATE data_generation SET n = n + 1;
END;

CREATE TRIGGER guard_debit_note_lines_update BEFORE UPDATE ON debit_note_lines BEGIN
  SELECT RAISE(ABORT, 'maintenance in progress') WHERE EXISTS (SELECT 1 FROM maintenance WHERE expires_at > unixepoch());
  UPDATE data_generation SET n = n + 1;
END;

CREATE TRIGGER guard_debit_note_lines_delete BEFORE DELETE ON debit_note_lines BEGIN
  SELECT RAISE(ABORT, 'maintenance in progress') WHERE EXISTS (SELECT 1 FROM maintenance WHERE expires_at > unixepoch());
  UPDATE data_generation SET n = n + 1;
END;

CREATE TRIGGER guard_refunds_insert BEFORE INSERT ON refunds BEGIN
  SELECT RAISE(ABORT, 'maintenance in progress') WHERE EXISTS (SELECT 1 FROM maintenance WHERE expires_at > unixepoch());
  UPDATE data_generation SET n = n + 1;
END;

CREATE TRIGGER guard_refunds_update BEFORE UPDATE ON refunds BEGIN
  SELECT RAISE(ABORT, 'maintenance in progress') WHERE EXISTS (SELECT 1 FROM maintenance WHERE expires_at > unixepoch());
  UPDATE data_generation SET n = n + 1;
END;

CREATE TRIGGER guard_refunds_delete BEFORE DELETE ON refunds BEGIN
  SELECT RAISE(ABORT, 'maintenance in progress') WHERE EXISTS (SELECT 1 FROM maintenance WHERE expires_at > unixepoch());
  UPDATE data_generation SET n = n + 1;
END;

CREATE TRIGGER guard_counters_insert BEFORE INSERT ON counters BEGIN
  SELECT RAISE(ABORT, 'maintenance in progress') WHERE EXISTS (SELECT 1 FROM maintenance WHERE expires_at > unixepoch());
  UPDATE data_generation SET n = n + 1;
END;

CREATE TRIGGER guard_counters_update BEFORE UPDATE ON counters BEGIN
  SELECT RAISE(ABORT, 'maintenance in progress') WHERE EXISTS (SELECT 1 FROM maintenance WHERE expires_at > unixepoch());
  UPDATE data_generation SET n = n + 1;
END;

CREATE TRIGGER guard_counters_delete BEFORE DELETE ON counters BEGIN
  SELECT RAISE(ABORT, 'maintenance in progress') WHERE EXISTS (SELECT 1 FROM maintenance WHERE expires_at > unixepoch());
  UPDATE data_generation SET n = n + 1;
END;

CREATE TRIGGER guard_recovery_series_insert BEFORE INSERT ON recovery_series BEGIN
  SELECT RAISE(ABORT, 'maintenance in progress') WHERE EXISTS (SELECT 1 FROM maintenance WHERE expires_at > unixepoch());
  UPDATE data_generation SET n = n + 1;
END;

CREATE TRIGGER guard_recovery_series_update BEFORE UPDATE ON recovery_series BEGIN
  SELECT RAISE(ABORT, 'maintenance in progress') WHERE EXISTS (SELECT 1 FROM maintenance WHERE expires_at > unixepoch());
  UPDATE data_generation SET n = n + 1;
END;

CREATE TRIGGER guard_recovery_series_delete BEFORE DELETE ON recovery_series BEGIN
  SELECT RAISE(ABORT, 'maintenance in progress') WHERE EXISTS (SELECT 1 FROM maintenance WHERE expires_at > unixepoch());
  UPDATE data_generation SET n = n + 1;
END;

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
