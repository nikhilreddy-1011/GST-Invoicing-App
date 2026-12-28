-- One account's book. Every account has its own copy of this database.
--
-- Money is stored as whole paise, quantity as thousandths, tax rate as basis points.
-- Dates are 'YYYY-MM-DD' text.

-- One row: the business that uses the app.
CREATE TABLE business (
  id                 INTEGER PRIMARY KEY CHECK (id = 1),
  name               TEXT NOT NULL,
  gstin              TEXT NOT NULL,
  state_code         TEXT NOT NULL,
  address            TEXT NOT NULL,
  city               TEXT NOT NULL,
  pincode            TEXT NOT NULL,
  phone              TEXT NOT NULL DEFAULT '',
  email              TEXT NOT NULL DEFAULT '',
  bank_name          TEXT NOT NULL DEFAULT '',
  bank_account_name  TEXT NOT NULL DEFAULT '',
  bank_account       TEXT NOT NULL DEFAULT '',
  bank_ifsc          TEXT NOT NULL DEFAULT '',
  upi_id             TEXT NOT NULL DEFAULT '',
  invoice_prefix     TEXT NOT NULL DEFAULT 'INV',
  credit_note_prefix TEXT NOT NULL DEFAULT 'CRN',
  hsn_digits         INTEGER NOT NULL DEFAULT 4 CHECK (hsn_digits IN (4, 6)),
  round_to_rupee     INTEGER NOT NULL DEFAULT 1 CHECK (round_to_rupee IN (0, 1)),
  payment_days       INTEGER NOT NULL DEFAULT 15,
  terms              TEXT NOT NULL DEFAULT '',
  logo               BLOB,
  logo_type          TEXT
) STRICT;

CREATE TABLE customers (
  id         INTEGER PRIMARY KEY,
  name       TEXT NOT NULL,
  gstin      TEXT NOT NULL DEFAULT '',
  state_code TEXT NOT NULL,
  address    TEXT NOT NULL DEFAULT '',
  city       TEXT NOT NULL DEFAULT '',
  pincode    TEXT NOT NULL DEFAULT '',
  phone      TEXT NOT NULL DEFAULT '',
  email      TEXT NOT NULL DEFAULT '',
  archived   INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1))
) STRICT;
CREATE UNIQUE INDEX customers_gstin ON customers (gstin) WHERE gstin <> '';

CREATE TABLE items (
  id          INTEGER PRIMARY KEY,
  name        TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('goods', 'service')),
  hsn_sac     TEXT NOT NULL,
  unit        TEXT NOT NULL,
  price_paise INTEGER NOT NULL CHECK (price_paise >= 0),
  rate_bp     INTEGER NOT NULL CHECK (rate_bp BETWEEN 0 AND 10000),
  archived    INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1))
) STRICT;

-- Last number used for each document type and financial year.
CREATE TABLE counters (
  document TEXT NOT NULL CHECK (document IN ('invoice', 'credit_note')),
  fy       TEXT NOT NULL,
  last_seq INTEGER NOT NULL,
  PRIMARY KEY (document, fy)
) STRICT;

-- supplier_json and customer_json keep the details as they were on the day of issue,
-- so editing a customer later never changes an old invoice.
CREATE TABLE invoices (
  id              INTEGER PRIMARY KEY,
  number          TEXT NOT NULL UNIQUE,
  fy              TEXT NOT NULL,
  seq             INTEGER NOT NULL,
  invoice_date    TEXT NOT NULL,
  due_date        TEXT NOT NULL,
  customer_id     INTEGER NOT NULL REFERENCES customers(id),
  supplier_json   TEXT NOT NULL,
  customer_json   TEXT NOT NULL,
  customer_name   TEXT NOT NULL,
  customer_gstin  TEXT NOT NULL,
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
  status          TEXT NOT NULL DEFAULT 'issued' CHECK (status IN ('issued', 'cancelled')),
  cancel_reason   TEXT NOT NULL DEFAULT '',
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (fy, seq)
) STRICT;
CREATE INDEX invoices_date ON invoices (invoice_date);
CREATE INDEX invoices_customer ON invoices (customer_id);

CREATE TABLE invoice_lines (
  id             INTEGER PRIMARY KEY,
  invoice_id     INTEGER NOT NULL REFERENCES invoices(id),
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
  UNIQUE (invoice_id, position)
) STRICT;

CREATE TABLE credit_notes (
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
CREATE INDEX credit_notes_date ON credit_notes (note_date);
CREATE INDEX credit_notes_invoice ON credit_notes (invoice_id);

CREATE TABLE credit_note_lines (
  id              INTEGER PRIMARY KEY,
  credit_note_id  INTEGER NOT NULL REFERENCES credit_notes(id),
  invoice_line_id INTEGER NOT NULL REFERENCES invoice_lines(id),
  qty_milli       INTEGER NOT NULL CHECK (qty_milli > 0),
  taxable         INTEGER NOT NULL,
  cgst            INTEGER NOT NULL,
  sgst            INTEGER NOT NULL,
  igst            INTEGER NOT NULL,
  total           INTEGER NOT NULL,
  UNIQUE (credit_note_id, invoice_line_id)
) STRICT;

CREATE TABLE payments (
  id           INTEGER PRIMARY KEY,
  invoice_id   INTEGER NOT NULL REFERENCES invoices(id),
  payment_date TEXT NOT NULL,
  amount       INTEGER NOT NULL CHECK (amount > 0),
  mode         TEXT NOT NULL CHECK (mode IN ('upi', 'bank', 'cash', 'cheque', 'card')),
  reference    TEXT NOT NULL DEFAULT '',
  created_at   TEXT NOT NULL DEFAULT (datetime('now'))
) STRICT;
CREATE INDEX payments_invoice ON payments (invoice_id);
CREATE INDEX payments_date ON payments (payment_date);

-- GST numbering must have no gaps, so issued documents can be cancelled but never deleted.
CREATE TRIGGER invoices_no_delete BEFORE DELETE ON invoices
BEGIN SELECT RAISE(ABORT, 'Invoices cannot be deleted'); END;
CREATE TRIGGER credit_notes_no_delete BEFORE DELETE ON credit_notes
BEGIN SELECT RAISE(ABORT, 'Credit notes cannot be deleted'); END;

-- What each customer still owes. A negative balance means money is owed back to them.
CREATE VIEW invoice_balances AS
SELECT
  i.id AS invoice_id,
  COALESCE((SELECT SUM(total) FROM credit_notes WHERE invoice_id = i.id AND status = 'issued'), 0) AS credited,
  COALESCE((SELECT SUM(amount) FROM payments WHERE invoice_id = i.id), 0) AS paid,
  CASE WHEN i.status = 'cancelled' THEN 0 ELSE
    i.total
    - COALESCE((SELECT SUM(total) FROM credit_notes WHERE invoice_id = i.id AND status = 'issued'), 0)
    - COALESCE((SELECT SUM(amount) FROM payments WHERE invoice_id = i.id), 0)
  END AS balance
FROM invoices i;
