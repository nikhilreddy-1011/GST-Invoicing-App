-- Version 7: unsupported-transaction checks, the rate catalogue and manual confirmations.
-- Only adds columns and one table. No existing row is updated or removed.

-- '' means not asked yet: documents made before this version keep it.
ALTER TABLE customers ADD COLUMN supply_location TEXT NOT NULL DEFAULT '' CHECK (supply_location IN ('', 'india', 'sez', 'overseas'));
ALTER TABLE invoices ADD COLUMN reverse_charge TEXT NOT NULL DEFAULT '' CHECK (reverse_charge IN ('', 'no'));
ALTER TABLE quotations ADD COLUMN reverse_charge TEXT NOT NULL DEFAULT '' CHECK (reverse_charge IN ('', 'no'));

-- How each rate is known. An empty rate_basis is a line entered before the catalogue.
ALTER TABLE invoice_lines ADD COLUMN rule_id TEXT NOT NULL DEFAULT '';
ALTER TABLE invoice_lines ADD COLUMN catalogue_version TEXT NOT NULL DEFAULT '';
ALTER TABLE invoice_lines ADD COLUMN rate_basis TEXT NOT NULL DEFAULT '' CHECK (rate_basis IN ('', 'catalogue', 'confirmed'));
ALTER TABLE invoice_lines ADD COLUMN confirm_reason TEXT NOT NULL DEFAULT '';
ALTER TABLE quotation_lines ADD COLUMN rule_id TEXT NOT NULL DEFAULT '';
ALTER TABLE quotation_lines ADD COLUMN catalogue_version TEXT NOT NULL DEFAULT '';
ALTER TABLE quotation_lines ADD COLUMN rate_basis TEXT NOT NULL DEFAULT '' CHECK (rate_basis IN ('', 'catalogue', 'confirmed'));
ALTER TABLE quotation_lines ADD COLUMN confirm_reason TEXT NOT NULL DEFAULT '';

-- What users confirmed by hand. Kept for good: rows cannot be changed or removed.
CREATE TABLE rate_confirmations (
  id           INTEGER PRIMARY KEY,
  at           TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  kind         TEXT NOT NULL CHECK (kind IN ('rate', 'original_treatment')),
  document     TEXT NOT NULL CHECK (document IN ('invoice', 'quotation', 'debit_note')),
  document_id  INTEGER NOT NULL,
  number       TEXT NOT NULL,
  position     INTEGER NOT NULL,
  hsn_sac      TEXT NOT NULL,
  description  TEXT NOT NULL,
  rate_bp      INTEGER NOT NULL,
  supply_class TEXT NOT NULL,
  reason       TEXT NOT NULL CHECK (length(reason) > 0)
) STRICT;
CREATE INDEX rate_confirmations_document ON rate_confirmations (document, document_id);
CREATE TRIGGER rate_confirmations_no_update BEFORE UPDATE ON rate_confirmations
BEGIN SELECT RAISE(ABORT, 'Confirmation records cannot be changed'); END;
CREATE TRIGGER rate_confirmations_no_delete BEFORE DELETE ON rate_confirmations
BEGIN SELECT RAISE(ABORT, 'Confirmation records cannot be deleted'); END;

CREATE TRIGGER guard_rate_confirmations_insert BEFORE INSERT ON rate_confirmations BEGIN
  SELECT RAISE(ABORT, 'maintenance in progress') WHERE EXISTS (SELECT 1 FROM maintenance WHERE expires_at > unixepoch());
  UPDATE data_generation SET n = n + 1;
END;
