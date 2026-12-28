-- Version 4: safe retries, numbers that were skipped, recovery series and the backup pause.
CREATE TABLE request_receipts (
  request_id   TEXT PRIMARY KEY,
  document     TEXT NOT NULL CHECK (document IN ('invoice', 'credit_note', 'quotation')),
  document_id  INTEGER NOT NULL,
  payload_hash TEXT NOT NULL,
  at           TEXT NOT NULL DEFAULT (datetime('now'))
) STRICT;

-- Numbers that were reserved and never became a document. They are never used again.
CREATE TABLE skipped_numbers (
  document TEXT NOT NULL,
  fy       TEXT NOT NULL,
  first    INTEGER NOT NULL,
  last     INTEGER NOT NULL,
  prefix   TEXT NOT NULL,
  on_date  TEXT NOT NULL,
  PRIMARY KEY (document, fy, first)
) STRICT;

-- Set by the person who runs the app after data was restored to an earlier time.
CREATE TABLE recovery_series (
  document TEXT PRIMARY KEY CHECK (document IN ('invoice', 'credit_note', 'quotation')),
  prefix   TEXT NOT NULL
) STRICT;

-- While a backup is being taken, or a restore is replacing the data, nothing else may write.
-- The lease ends by itself, so a backup that dies cannot lock the books for good.
CREATE TABLE maintenance (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  owner      TEXT NOT NULL,
  expires_at INTEGER NOT NULL
) STRICT;

-- Goes up with every change. A backup that sees it move throws its copy away.
CREATE TABLE data_generation (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  n  INTEGER NOT NULL
) STRICT;
INSERT INTO data_generation (id, n) VALUES (1, 0);

CREATE TRIGGER guard_business_insert BEFORE INSERT ON business BEGIN
  SELECT RAISE(ABORT, 'maintenance in progress') WHERE EXISTS (SELECT 1 FROM maintenance WHERE expires_at > unixepoch());
  UPDATE data_generation SET n = n + 1;
END;

CREATE TRIGGER guard_business_update BEFORE UPDATE ON business BEGIN
  SELECT RAISE(ABORT, 'maintenance in progress') WHERE EXISTS (SELECT 1 FROM maintenance WHERE expires_at > unixepoch());
  UPDATE data_generation SET n = n + 1;
END;

CREATE TRIGGER guard_business_delete BEFORE DELETE ON business BEGIN
  SELECT RAISE(ABORT, 'maintenance in progress') WHERE EXISTS (SELECT 1 FROM maintenance WHERE expires_at > unixepoch());
  UPDATE data_generation SET n = n + 1;
END;

CREATE TRIGGER guard_customers_insert BEFORE INSERT ON customers BEGIN
  SELECT RAISE(ABORT, 'maintenance in progress') WHERE EXISTS (SELECT 1 FROM maintenance WHERE expires_at > unixepoch());
  UPDATE data_generation SET n = n + 1;
END;

CREATE TRIGGER guard_customers_update BEFORE UPDATE ON customers BEGIN
  SELECT RAISE(ABORT, 'maintenance in progress') WHERE EXISTS (SELECT 1 FROM maintenance WHERE expires_at > unixepoch());
  UPDATE data_generation SET n = n + 1;
END;

CREATE TRIGGER guard_customers_delete BEFORE DELETE ON customers BEGIN
  SELECT RAISE(ABORT, 'maintenance in progress') WHERE EXISTS (SELECT 1 FROM maintenance WHERE expires_at > unixepoch());
  UPDATE data_generation SET n = n + 1;
END;

CREATE TRIGGER guard_items_insert BEFORE INSERT ON items BEGIN
  SELECT RAISE(ABORT, 'maintenance in progress') WHERE EXISTS (SELECT 1 FROM maintenance WHERE expires_at > unixepoch());
  UPDATE data_generation SET n = n + 1;
END;

CREATE TRIGGER guard_items_update BEFORE UPDATE ON items BEGIN
  SELECT RAISE(ABORT, 'maintenance in progress') WHERE EXISTS (SELECT 1 FROM maintenance WHERE expires_at > unixepoch());
  UPDATE data_generation SET n = n + 1;
END;

CREATE TRIGGER guard_items_delete BEFORE DELETE ON items BEGIN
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

CREATE TRIGGER guard_invoices_insert BEFORE INSERT ON invoices BEGIN
  SELECT RAISE(ABORT, 'maintenance in progress') WHERE EXISTS (SELECT 1 FROM maintenance WHERE expires_at > unixepoch());
  UPDATE data_generation SET n = n + 1;
END;

CREATE TRIGGER guard_invoices_update BEFORE UPDATE ON invoices BEGIN
  SELECT RAISE(ABORT, 'maintenance in progress') WHERE EXISTS (SELECT 1 FROM maintenance WHERE expires_at > unixepoch());
  UPDATE data_generation SET n = n + 1;
END;

CREATE TRIGGER guard_invoices_delete BEFORE DELETE ON invoices BEGIN
  SELECT RAISE(ABORT, 'maintenance in progress') WHERE EXISTS (SELECT 1 FROM maintenance WHERE expires_at > unixepoch());
  UPDATE data_generation SET n = n + 1;
END;

CREATE TRIGGER guard_invoice_lines_insert BEFORE INSERT ON invoice_lines BEGIN
  SELECT RAISE(ABORT, 'maintenance in progress') WHERE EXISTS (SELECT 1 FROM maintenance WHERE expires_at > unixepoch());
  UPDATE data_generation SET n = n + 1;
END;

CREATE TRIGGER guard_invoice_lines_update BEFORE UPDATE ON invoice_lines BEGIN
  SELECT RAISE(ABORT, 'maintenance in progress') WHERE EXISTS (SELECT 1 FROM maintenance WHERE expires_at > unixepoch());
  UPDATE data_generation SET n = n + 1;
END;

CREATE TRIGGER guard_invoice_lines_delete BEFORE DELETE ON invoice_lines BEGIN
  SELECT RAISE(ABORT, 'maintenance in progress') WHERE EXISTS (SELECT 1 FROM maintenance WHERE expires_at > unixepoch());
  UPDATE data_generation SET n = n + 1;
END;

CREATE TRIGGER guard_quotations_insert BEFORE INSERT ON quotations BEGIN
  SELECT RAISE(ABORT, 'maintenance in progress') WHERE EXISTS (SELECT 1 FROM maintenance WHERE expires_at > unixepoch());
  UPDATE data_generation SET n = n + 1;
END;

CREATE TRIGGER guard_quotations_update BEFORE UPDATE ON quotations BEGIN
  SELECT RAISE(ABORT, 'maintenance in progress') WHERE EXISTS (SELECT 1 FROM maintenance WHERE expires_at > unixepoch());
  UPDATE data_generation SET n = n + 1;
END;

CREATE TRIGGER guard_quotations_delete BEFORE DELETE ON quotations BEGIN
  SELECT RAISE(ABORT, 'maintenance in progress') WHERE EXISTS (SELECT 1 FROM maintenance WHERE expires_at > unixepoch());
  UPDATE data_generation SET n = n + 1;
END;

CREATE TRIGGER guard_quotation_lines_insert BEFORE INSERT ON quotation_lines BEGIN
  SELECT RAISE(ABORT, 'maintenance in progress') WHERE EXISTS (SELECT 1 FROM maintenance WHERE expires_at > unixepoch());
  UPDATE data_generation SET n = n + 1;
END;

CREATE TRIGGER guard_quotation_lines_update BEFORE UPDATE ON quotation_lines BEGIN
  SELECT RAISE(ABORT, 'maintenance in progress') WHERE EXISTS (SELECT 1 FROM maintenance WHERE expires_at > unixepoch());
  UPDATE data_generation SET n = n + 1;
END;

CREATE TRIGGER guard_quotation_lines_delete BEFORE DELETE ON quotation_lines BEGIN
  SELECT RAISE(ABORT, 'maintenance in progress') WHERE EXISTS (SELECT 1 FROM maintenance WHERE expires_at > unixepoch());
  UPDATE data_generation SET n = n + 1;
END;

CREATE TRIGGER guard_payments_insert BEFORE INSERT ON payments BEGIN
  SELECT RAISE(ABORT, 'maintenance in progress') WHERE EXISTS (SELECT 1 FROM maintenance WHERE expires_at > unixepoch());
  UPDATE data_generation SET n = n + 1;
END;

CREATE TRIGGER guard_payments_update BEFORE UPDATE ON payments BEGIN
  SELECT RAISE(ABORT, 'maintenance in progress') WHERE EXISTS (SELECT 1 FROM maintenance WHERE expires_at > unixepoch());
  UPDATE data_generation SET n = n + 1;
END;

CREATE TRIGGER guard_payments_delete BEFORE DELETE ON payments BEGIN
  SELECT RAISE(ABORT, 'maintenance in progress') WHERE EXISTS (SELECT 1 FROM maintenance WHERE expires_at > unixepoch());
  UPDATE data_generation SET n = n + 1;
END;

CREATE TRIGGER guard_credit_notes_insert BEFORE INSERT ON credit_notes BEGIN
  SELECT RAISE(ABORT, 'maintenance in progress') WHERE EXISTS (SELECT 1 FROM maintenance WHERE expires_at > unixepoch());
  UPDATE data_generation SET n = n + 1;
END;

CREATE TRIGGER guard_credit_notes_update BEFORE UPDATE ON credit_notes BEGIN
  SELECT RAISE(ABORT, 'maintenance in progress') WHERE EXISTS (SELECT 1 FROM maintenance WHERE expires_at > unixepoch());
  UPDATE data_generation SET n = n + 1;
END;

CREATE TRIGGER guard_credit_notes_delete BEFORE DELETE ON credit_notes BEGIN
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

CREATE TRIGGER guard_activity_insert BEFORE INSERT ON activity BEGIN
  SELECT RAISE(ABORT, 'maintenance in progress') WHERE EXISTS (SELECT 1 FROM maintenance WHERE expires_at > unixepoch());
  UPDATE data_generation SET n = n + 1;
END;

CREATE TRIGGER guard_activity_update BEFORE UPDATE ON activity BEGIN
  SELECT RAISE(ABORT, 'maintenance in progress') WHERE EXISTS (SELECT 1 FROM maintenance WHERE expires_at > unixepoch());
  UPDATE data_generation SET n = n + 1;
END;

CREATE TRIGGER guard_activity_delete BEFORE DELETE ON activity BEGIN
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

CREATE TRIGGER guard_skipped_numbers_insert BEFORE INSERT ON skipped_numbers BEGIN
  SELECT RAISE(ABORT, 'maintenance in progress') WHERE EXISTS (SELECT 1 FROM maintenance WHERE expires_at > unixepoch());
  UPDATE data_generation SET n = n + 1;
END;

CREATE TRIGGER guard_skipped_numbers_update BEFORE UPDATE ON skipped_numbers BEGIN
  SELECT RAISE(ABORT, 'maintenance in progress') WHERE EXISTS (SELECT 1 FROM maintenance WHERE expires_at > unixepoch());
  UPDATE data_generation SET n = n + 1;
END;

CREATE TRIGGER guard_skipped_numbers_delete BEFORE DELETE ON skipped_numbers BEGIN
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
