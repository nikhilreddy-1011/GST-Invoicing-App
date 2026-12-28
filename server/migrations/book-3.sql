-- Version 3 of a book: quotations, locked months and the activity log.

ALTER TABLE business ADD COLUMN quotation_prefix TEXT NOT NULL DEFAULT 'QTN';

-- Invoices and credit notes dated on or before this day cannot be added or cancelled. Empty: nothing is locked.
ALTER TABLE business ADD COLUMN locked_until TEXT NOT NULL DEFAULT '';

-- The old table allowed only two kinds of document.
CREATE TABLE counters_new (
  document TEXT NOT NULL CHECK (document IN ('invoice', 'credit_note', 'quotation')),
  fy       TEXT NOT NULL,
  last_seq INTEGER NOT NULL,
  PRIMARY KEY (document, fy)
) STRICT;
INSERT INTO counters_new SELECT document, fy, last_seq FROM counters;
DROP TABLE counters;
ALTER TABLE counters_new RENAME TO counters;

-- A quotation is an offer, not a tax document, so it can be edited until it becomes an invoice.
CREATE TABLE quotations (
  id              INTEGER PRIMARY KEY,
  number          TEXT NOT NULL UNIQUE,
  fy              TEXT NOT NULL,
  seq             INTEGER NOT NULL,
  quotation_date  TEXT NOT NULL,
  valid_until     TEXT NOT NULL,
  customer_id     INTEGER NOT NULL REFERENCES customers(id),
  supplier_json   TEXT NOT NULL,
  customer_json   TEXT NOT NULL,
  customer_name   TEXT NOT NULL,
  place_of_supply TEXT NOT NULL,
  is_inter_state  INTEGER NOT NULL CHECK (is_inter_state IN (0, 1)),
  ship_to         TEXT NOT NULL DEFAULT '',
  notes           TEXT NOT NULL DEFAULT '',
  terms           TEXT NOT NULL DEFAULT '',
  gross           INTEGER NOT NULL,
  discount        INTEGER NOT NULL,
  taxable         INTEGER NOT NULL,
  cgst            INTEGER NOT NULL,
  sgst            INTEGER NOT NULL,
  igst            INTEGER NOT NULL,
  round_off       INTEGER NOT NULL,
  total           INTEGER NOT NULL,
  status          TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'accepted', 'declined', 'invoiced')),
  invoice_id      INTEGER UNIQUE REFERENCES invoices(id),
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (fy, seq)
) STRICT;
CREATE INDEX quotations_date ON quotations (quotation_date);

CREATE TABLE quotation_lines (
  id             INTEGER PRIMARY KEY,
  quotation_id   INTEGER NOT NULL REFERENCES quotations(id) ON DELETE CASCADE,
  position       INTEGER NOT NULL,
  item_id        INTEGER REFERENCES items(id),
  description    TEXT NOT NULL,
  hsn_sac        TEXT NOT NULL,
  unit           TEXT NOT NULL,
  qty_milli      INTEGER NOT NULL CHECK (qty_milli > 0),
  price_paise    INTEGER NOT NULL CHECK (price_paise >= 0),
  discount_type  TEXT NOT NULL CHECK (discount_type IN ('percent', 'amount')),
  discount_value INTEGER NOT NULL CHECK (discount_value >= 0),
  rate_bp        INTEGER NOT NULL,
  gross          INTEGER NOT NULL,
  discount       INTEGER NOT NULL,
  taxable        INTEGER NOT NULL CHECK (taxable >= 0),
  cgst           INTEGER NOT NULL,
  sgst           INTEGER NOT NULL,
  igst           INTEGER NOT NULL,
  total          INTEGER NOT NULL,
  UNIQUE (quotation_id, position)
) STRICT;

-- What was changed and when. Entries can be added but never changed or removed.
CREATE TABLE activity (
  id      INTEGER PRIMARY KEY,
  at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  action  TEXT NOT NULL,
  subject TEXT NOT NULL,
  detail  TEXT NOT NULL DEFAULT ''
) STRICT;
CREATE TRIGGER activity_no_update BEFORE UPDATE ON activity
BEGIN SELECT RAISE(ABORT, 'The activity log cannot be changed'); END;
CREATE TRIGGER activity_no_delete BEFORE DELETE ON activity
BEGIN SELECT RAISE(ABORT, 'The activity log cannot be changed'); END;
