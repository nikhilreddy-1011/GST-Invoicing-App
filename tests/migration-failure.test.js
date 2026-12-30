// The real steps from version 5 to 6 and from 6 to 7, stopped part way on a file with data in it.
// The version 5 file is made the way tests/line-endings.test.js makes one: with the app's own steps.
import { afterEach, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SqliteDatabase } from '../server/db/sqlite.js';
import { migrate, schemaVersion, VERSION_TABLE } from '../server/migrate.js';
import { BOOK_STEPS } from '../server/store.js';

let dir;
let open;
let files;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'gst-migfail-'));
  open = new Set();
  files = 0;
});

// Runs after a failed assertion too. Windows cannot remove a folder with an open database in it.
afterEach(async () => {
  for (const db of open) await db.close();
  rmSync(dir, { recursive: true, force: true });
});

function connect(file) {
  const db = new SqliteDatabase(file);
  open.add(db);
  return db;
}

async function disconnect(db) {
  open.delete(db);
  await db.close();
}

const DOCUMENT = `'{"name":"x"}', '{"name":"y"}'`;
const TOTALS = '10000, 0, 10000, 900, 900, 0, 0, 11800';

/** At least one row in every table of a version 5 book. */
const VERSION_5_ROWS = `
  INSERT INTO business (id, name, gstin, state_code, address, city, pincode, logo, logo_type, locked_until)
    VALUES (1, 'Asha Traders', '27ABCDE1234F1Z5', '27', 'Road 1', 'Pune', '411001', x'89504e47', 'image/png', '2026-03-31');
  INSERT INTO customers (id, name, gstin, state_code) VALUES (1, 'Two
lines', '29ABCDE1234F1Z5', '29'), (2, 'Ravi', '', '27');
  INSERT INTO items (id, name, kind, hsn_sac, unit, price_paise, rate_bp) VALUES (1, 'Pen', 'goods', '9608', 'NOS', 10000, 1800);
  INSERT INTO counters (document, fy, last_seq) VALUES ('invoice', '2026-27', 2), ('credit_note', '2026-27', 1), ('quotation', '2026-27', 1);
  INSERT INTO invoices (id, number, fy, seq, invoice_date, due_date, customer_id, supplier_json, customer_json, customer_name, customer_gstin,
      place_of_supply, is_inter_state, gross, discount, taxable, cgst, sgst, igst, round_off, total, status, cancel_reason)
    VALUES (1, 'INV-1', '2026-27', 1, '2026-05-01', '2026-05-16', 1, ${DOCUMENT}, 'Ravi', '', '27', 0, ${TOTALS}, 'issued', ''),
           (2, 'INV-2', '2026-27', 2, '2026-05-02', '2026-05-17', 2, ${DOCUMENT}, 'Ravi', '', '27', 0, ${TOTALS}, 'cancelled', 'typed twice');
  INSERT INTO invoice_lines (id, invoice_id, position, item_id, description, hsn_sac, unit, qty_milli, price_paise, discount_type, discount_value,
      rate_bp, gross, discount, taxable, cgst, sgst, igst, total)
    VALUES (1, 1, 1, 1, 'Pen', '9608', 'NOS', 1000, 10000, 'percent', 0, 1800, 10000, 0, 10000, 900, 900, 0, 11800);
  INSERT INTO credit_notes (id, number, fy, seq, note_date, invoice_id, reason, taxable, cgst, sgst, igst, round_off, total)
    VALUES (1, 'CRN-1', '2026-27', 1, '2026-05-03', 1, 'returned', 5000, 450, 450, 0, 0, 5900);
  INSERT INTO credit_note_lines (id, credit_note_id, invoice_line_id, qty_milli, taxable, cgst, sgst, igst, total)
    VALUES (1, 1, 1, 500, 5000, 450, 450, 0, 5900);
  INSERT INTO payments (id, invoice_id, payment_date, amount, mode, reference) VALUES (1, 1, '2026-05-04', 2000, 'upi', 'ref-1');
  INSERT INTO quotations (id, number, fy, seq, quotation_date, valid_until, customer_id, supplier_json, customer_json, customer_name,
      place_of_supply, is_inter_state, gross, discount, taxable, cgst, sgst, igst, round_off, total)
    VALUES (1, 'QTN-1', '2026-27', 1, '2026-05-05', '2026-06-05', 2, ${DOCUMENT}, 'Ravi', '27', 0, ${TOTALS});
  INSERT INTO quotation_lines (id, quotation_id, position, item_id, description, hsn_sac, unit, qty_milli, price_paise, discount_type, discount_value,
      rate_bp, gross, discount, taxable, cgst, sgst, igst, total)
    VALUES (1, 1, 1, 1, 'Pen', '9608', 'NOS', 1000, 10000, 'amount', 0, 1800, 10000, 0, 10000, 900, 900, 0, 11800);
  INSERT INTO activity (id, action, subject, detail) VALUES (1, 'invoice.created', 'INV-1', 'first');
  INSERT INTO request_receipts (request_id, document, document_id, payload_hash) VALUES ('r-1', 'invoice', 1, 'h1'), ('r-2', 'payment', 1, 'h2');
  INSERT INTO skipped_numbers (document, fy, first, last, prefix, on_date) VALUES ('invoice', '2026-27', 3, 4, 'INV', '2026-05-06');
  INSERT INTO recovery_series (document, prefix) VALUES ('invoice', 'R-01');
  INSERT INTO maintenance (id, owner, expires_at) VALUES (1, 'an old backup', 0);
`;

/** Rows in the tables and values that only a version 6 book has. */
const VERSION_6_ROWS = `
  INSERT INTO images (hash, type, bytes) VALUES ('abc', 'image/png', x'89504e47');
  INSERT INTO invoice_revisions (id, invoice_id, revision, reason, snapshot_json) VALUES (1, 1, 1, 'address', '{}');
  INSERT INTO debit_notes (id, number, fy, seq, note_date, invoice_id, reason, taxable, cgst, sgst, igst, round_off, total)
    VALUES (1, 'DBN-1', '2026-27', 1, '2026-05-07', 1, 'price', 1000, 90, 90, 0, 0, 1180);
  INSERT INTO debit_note_lines (id, debit_note_id, invoice_line_id, taxable, cgst, sgst, igst, total) VALUES (1, 1, 1, 1000, 90, 90, 0, 1180);
  INSERT INTO refunds (id, invoice_id, credit_note_id, refund_date, amount, mode) VALUES (1, 1, 1, '2026-05-08', 500, 'cash');
  INSERT INTO counters (document, fy, last_seq) VALUES ('debit_note', '2026-27', 1);
  UPDATE payments SET voided_at = '2026-05-09', void_reason = 'wrong' WHERE id = 1;
`;

/** A closed file at version 5 or 6, holding the rows above. */
async function book(version, { versionTable = true } = {}) {
  const file = path.join(dir, `${(files += 1)}.db`);
  const db = connect(file);
  await migrate(db, BOOK_STEPS, 5, { copy: false });
  await db.exec(VERSION_5_ROWS);
  if (version === 6) {
    await migrate(db, BOOK_STEPS, 6, { copy: false });
    await db.exec(VERSION_6_ROWS);
  }
  if (!versionTable) await db.exec(`DROP TABLE ${VERSION_TABLE}`);
  await disconnect(db);
  return file;
}

const tableNames = async (db) =>
  (await db.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")).map((row) => row.name);

/** Everything in the file: the schema text, every row of every table, and SQLite's own number. */
async function snapshot(db) {
  const rows = {};
  for (const name of await tableNames(db)) rows[name] = await db.all(`SELECT * FROM "${name}" ORDER BY 1, 2`);
  return {
    schema: await db.all('SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name'),
    rows,
    userVersion: (await db.get('PRAGMA user_version')).user_version,
  };
}

async function read(file) {
  const db = connect(file);
  const found = await snapshot(db);
  await disconnect(db);
  return found;
}

async function assertHealthy(db) {
  assert.deepEqual(await db.all('PRAGMA foreign_key_check'), []);
  assert.equal((await db.get('PRAGMA integrity_check')).integrity_check, 'ok');
}

async function assertVersion(db, version) {
  assert.deepEqual(await schemaVersion(db), { version, recorded: true });
  assert.equal((await db.get(`SELECT version FROM ${VERSION_TABLE} WHERE id = 1`)).version, version);
  assert.equal((await db.get('PRAGMA user_version')).user_version, version);
}

/**
 * The real steps, except that the script of step `from` runs only up to `before` and then meets a
 * real SQLite error, inside the migration's own transaction. `probe` reads what had changed by then.
 */
function stoppedSteps(from, before, probe, seen) {
  return {
    ...BOOK_STEPS,
    [from]: (tx) =>
      BOOK_STEPS[from]({
        exec: async (script) => {
          const at = script.indexOf(before);
          assert.ok(at > 0 && script.indexOf(before, at + 1) === -1, `"${before}" must appear exactly once in the migration`);
          await tx.exec(script.slice(0, at));
          seen.push(await tx.get(probe));
          await tx.exec('SELECT * FROM deliberately_missing_table');
        },
      }),
  };
}

const column = (table, name) => `SELECT COUNT(*) AS n FROM pragma_table_info('${table}') WHERE name = '${name}'`;
const object = (name) => `SELECT COUNT(*) AS n FROM sqlite_master WHERE name = '${name}'`;

const STOPS = {
  5: [
    ['after the view is dropped and the first columns are added', 'CREATE TABLE images (', column('business', 'debit_note_prefix'), 1],
    ['with the old credit note lines table dropped and the new one not yet renamed', 'ALTER TABLE credit_note_lines_next RENAME TO', object('credit_note_lines'), 0],
    ['with the old counters table dropped and the new one not yet renamed', 'ALTER TABLE counters_next RENAME TO', object('counters'), 0],
    ['with the receipts copied and the old table dropped', 'ALTER TABLE request_receipts_next RENAME TO', object('request_receipts'), 0],
    ['with the new view made and the guards still missing', 'CREATE TRIGGER guard_images_insert', object('invoice_balances'), 1],
  ],
  6: [
    ['after the first column is added', 'ALTER TABLE invoices ADD COLUMN reverse_charge', column('customers', 'supply_location'), 1],
    ['between the invoice and quotation line columns', 'ALTER TABLE quotation_lines ADD COLUMN rule_id', column('invoice_lines', 'rate_basis'), 1],
    ['with the confirmations table made and its guard missing', 'CREATE TRIGGER guard_rate_confirmations_insert', object('rate_confirmations'), 1],
  ],
};

const NEW_TABLES = {
  5: ['debit_note_lines', 'debit_notes', 'images', 'invoice_revisions', 'refunds'],
  6: ['rate_confirmations'],
};

/** Upgrade for real, and check that it matches an upgrade that never failed and that every old value is still there. */
async function assertRetry(file, from, before) {
  const to = from + 1;
  const untouched = await book(from);
  const reference = connect(untouched);
  await migrate(reference, BOOK_STEPS, to);
  const expected = await snapshot(reference);
  await disconnect(reference);

  const db = connect(file);
  await migrate(db, BOOK_STEPS, to);
  await assertVersion(db, to);
  await assertHealthy(db);
  const after = await snapshot(db);
  assert.deepEqual(after.schema, expected.schema);
  for (const [table, rows] of Object.entries(before.rows)) {
    if (table === VERSION_TABLE) continue;
    // Only the columns that existed before: an upgrade may add more.
    const old = after.rows[table].map((row, i) => Object.fromEntries(Object.keys(rows[i] ?? row).map((key) => [key, row[key]])));
    assert.deepEqual(old, rows, `rows of ${table}`);
  }
  for (const table of NEW_TABLES[from]) assert.deepEqual(after.rows[table], [], `${table} starts empty`);
  await disconnect(db);
}

for (const from of [5, 6]) {
  const to = from + 1;
  describe(`the migration from version ${from} to ${to}`, () => {
    test(`starts from a version ${from} file with a row in every table`, async () => {
      const found = await read(await book(from));
      assert.equal(found.userVersion, from);
      for (const [table, rows] of Object.entries(found.rows)) assert.ok(rows.length > 0, `${table} has no test row`);
    });

    for (const [where, marker, probe, halfway] of STOPS[from]) {
      test(`stopped ${where}, changes nothing and can be run again`, async () => {
        const file = await book(from);
        const before = await read(file);

        const seen = [];
        const db = connect(file);
        await assert.rejects(migrate(db, stoppedSteps(from, marker, probe, seen), to), /deliberately_missing_table/);
        assert.deepEqual(seen, [{ n: halfway }], 'the migration really was half done');
        await assertVersion(db, from);
        await disconnect(db);

        // Read again through a new connection: what is on disk, not what one connection remembers.
        assert.deepEqual(await read(file), before);
        await assertRetry(file, from, before);
      });
    }

    test('stopped after both version numbers are written, takes both back', async () => {
      const file = await book(from);
      const before = await read(file);

      const db = connect(file);
      const transaction = db.transaction.bind(db);
      db.transaction = (work) =>
        transaction(async (tx) => {
          await work(tx);
          await assertVersion(tx, to);
          throw new Error('stopped before the commit');
        });
      await assert.rejects(migrate(db, BOOK_STEPS, to), /stopped before the commit/);
      delete db.transaction;
      await assertVersion(db, from);
      await disconnect(db);

      assert.deepEqual(await read(file), before);
      await assertRetry(file, from, before);
    });

    test('stopped on a file without the version table, leaves it recorded at the old version', async () => {
      const file = await book(from, { versionTable: false });
      const before = await read(file);
      const [, marker, probe] = STOPS[from][1];

      const db = connect(file);
      await assert.rejects(migrate(db, stoppedSteps(from, marker, probe, []), to), /deliberately_missing_table/);
      await assertVersion(db, from);
      await disconnect(db);

      // migrate() records the old number in a transaction of its own first. Nothing else may differ.
      const after = await read(file);
      assert.deepEqual(after.rows[VERSION_TABLE], [{ id: 1, version: from }]);
      delete after.rows[VERSION_TABLE];
      after.schema = after.schema.filter((entry) => entry.tbl_name !== VERSION_TABLE);
      assert.deepEqual(after, before);
      await assertRetry(file, from, before);
    });
  });
}
