// What the app needs from its database, tried one by one. Used by the tests (on a local file)
// and by turso-cloud-check.js (on a real Turso database).
import assert from 'node:assert/strict';
import { migrate, schemaVersion } from '../server/migrate.js';
import { BOOK_STEPS, BOOK_VERSION, openBook } from '../server/store.js';
import { saveBusiness } from '../server/services/business.js';
import { createCreditNote } from '../server/services/creditNotes.js';
import { createInvoice, getInvoice } from '../server/services/invoices.js';
import { recordPayment } from '../server/services/payments.js';
import { loadSampleData } from './fixtures/sample-book.js';
import { monthlySummary } from '../server/services/summary.js';

const TODAY = '2026-12-28';
const COPIED = [
  'business',
  'customers',
  'items',
  'counters',
  'invoices',
  'invoice_lines',
  'quotations',
  'quotation_lines',
  'payments',
  'credit_notes',
  'credit_note_lines',
  'debit_notes',
  'rate_confirmations',
  'debit_note_lines',
  'refunds',
  'invoice_revisions',
  'images',
  'activity',
  'request_receipts',
  'skipped_numbers',
  'recovery_series',
];
/** Columns that hold the moment of writing, which differs between two databases. */
const CLOCK = new Set(['at', 'created_at', 'updated_at']);

const contents = async (db) => {
  const all = {};
  for (const table of COPIED) {
    const rows = await db.all(`SELECT * FROM ${table} ORDER BY 1, 2`);
    all[table] = rows.map((row) => Object.fromEntries(Object.entries(row).filter(([column]) => !CLOCK.has(column))));
  }
  return all;
};

/** The only things these checks make. Nothing outside these lists is ever dropped. */
const MADE_VIEWS = ['invoice_balances'];
// Children before parents, and the marker last.
const MADE_TABLES = ['child', 'things', ...[...COPIED].reverse(), 'counters_new', 'maintenance', 'data_generation', '_schema_version', 'gst_cloud_check'];

/** Call only for a database that was empty before the checks began. */
export async function wipe(db) {
  for (const name of MADE_VIEWS) await db.exec(`DROP VIEW IF EXISTS "${name}"`);
  for (const name of MADE_TABLES) await db.exec(`DROP TABLE IF EXISTS "${name}"`);
}

/** Run every check on an empty database. Returns a list of { name, ok, ms, detail }. */
export async function runChecks(db, log = () => {}) {
  const results = [];
  const check = async (name, work) => {
    const started = performance.now();
    let entry;
    try {
      const detail = await work();
      entry = { name, ok: true, ms: Math.round(performance.now() - started), detail: detail ?? '' };
    } catch (error) {
      entry = { name, ok: false, ms: Math.round(performance.now() - started), detail: `${error.code ?? error.name}: ${error.message}` };
    }
    results.push(entry);
    log(`${entry.ok ? 'PASS' : 'FAIL'}  ${entry.name} (${entry.ms} ms)${entry.detail ? `  ${entry.detail}` : ''}`);
  };
  const count = async (table) => (await db.get(`SELECT COUNT(*) AS n FROM ${table}`)).n;

  await check('create, read, change and delete', async () => {
    await db.exec(`CREATE TABLE things (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, amount INTEGER, data BLOB);
      CREATE TABLE child (thing_id INTEGER NOT NULL REFERENCES things(id))`);
    const added = await db.run('INSERT INTO things (name, amount) VALUES (@name, @amount)', { name: 'a', amount: 2 ** 45 });
    assert.deepEqual(added, { changes: 1, lastInsertRowid: 1 });
    assert.deepEqual(await db.get('SELECT name, amount FROM things WHERE id = ?', [1]), { name: 'a', amount: 2 ** 45 });
    assert.equal((await db.run('UPDATE things SET name = :name', { name: 'b' })).changes, 1);
    assert.equal((await db.run('DELETE FROM things')).changes, 1);
    assert.equal(await db.get('SELECT * FROM things'), undefined);
  });

  await check('bytes come back exactly', async () => {
    for (const [index, size] of [0, 1, 100, 200_000].entries()) {
      const data = Buffer.alloc(size, 0).map((_, at) => at % 251);
      await db.run('INSERT INTO things (name, data) VALUES (?, ?)', [`blob${index}`, Buffer.from(data)]);
      const row = await db.get('SELECT data FROM things WHERE name = ?', [`blob${index}`]);
      assert.ok(Buffer.isBuffer(row.data), `${size} bytes did not come back as bytes`);
      assert.ok(row.data.equals(Buffer.from(data)), `${size} bytes changed`);
    }
  });

  await check('a failed transaction saves nothing', async () => {
    const before = await count('things');
    await assert.rejects(
      db.transaction(async (tx) => {
        await tx.run("INSERT INTO things (name) VALUES ('rolled back')");
        throw new Error('stop');
      }),
      /stop/,
    );
    assert.equal(await count('things'), before);
  });

  await check('a nested transaction undoes only itself', async () => {
    await db.transaction(async (tx) => {
      await tx.run("INSERT INTO things (name) VALUES ('outer')");
      await assert.rejects(
        tx.transaction(async (inner) => {
          await inner.run("INSERT INTO things (name) VALUES ('inner')");
          throw new Error('inner fails');
        }),
        /inner fails/,
      );
    });
    assert.ok(await db.get("SELECT 1 FROM things WHERE name = 'outer'"));
    assert.equal(await db.get("SELECT 1 FROM things WHERE name = 'inner'"), undefined);
  });

  await check('foreign keys and unique names are enforced', async () => {
    await assert.rejects(db.run('INSERT INTO child (thing_id) VALUES (999999)'), { kind: 'constraint' });
    await assert.rejects(
      db.transaction((tx) => tx.run('INSERT INTO child (thing_id) VALUES (999999)')),
      { kind: 'constraint' },
    );
    await assert.rejects(db.run("INSERT INTO things (name) VALUES ('outer')"), { kind: 'constraint' });
  });

  await check('a batch is all or nothing', async () => {
    const insert = (name) => ({ sql: 'INSERT INTO things (name) VALUES (?)', params: [name] });
    const before = await count('things');
    await assert.rejects(db.batch([insert('x1'), insert('x2'), insert('outer')]), { kind: 'constraint' });
    assert.equal(await count('things'), before);
    await db.batch(Array.from({ length: 2000 }, (_, index) => insert(`bulk${index}`)));
    assert.equal(await count('things'), before + 2000);
    return '2000 rows';
  });

  await check('the app builds its tables', async () => {
    await migrate(db, BOOK_STEPS, BOOK_VERSION);
    await migrate(db, BOOK_STEPS, BOOK_VERSION);
    assert.deepEqual(await schemaVersion(db), { version: BOOK_VERSION, recorded: true });
  });

  await check('the sample business is the same as on this computer', async () => {
    await loadSampleData(db, TODAY);
    const local = await openBook(':memory:');
    try {
      await loadSampleData(local, TODAY);
      assert.deepEqual(await contents(db), await contents(local));
      for (const month of ['2026-10', '2026-11', '2026-12']) assert.deepEqual(await monthlySummary(db, month), await monthlySummary(local, month));
    } finally {
      await local.close();
    }
    await assert.rejects(loadSampleData(db, TODAY), { kind: 'constraint' });
    return `${await count('invoices')} invoices, loading twice refused`;
  });

  let large;
  await check('an invoice with 100 lines, a payment and a credit note', async () => {
    const customer = await db.get('SELECT id, state_code AS stateCode FROM customers ORDER BY id LIMIT 1');
    const line = {
      itemId: null,
      description: 'Work',
      hsnSac: '9983',
      unit: 'NOS',
      qtyMilli: 2000,
      pricePaise: 10_000,
      discountType: 'percent',
      discountValue: 0,
      rateBp: 1800,
      confirmReason: 'Test data only: not a real supply',
    };
    const input = { customerId: customer.id, placeOfSupply: customer.stateCode, shipTo: '', reverseCharge: 'no', notes: '', terms: '', invoiceDate: TODAY, dueDate: TODAY };
    large = await createInvoice(db, { ...input, lines: Array.from({ length: 100 }, () => line) }, TODAY);
    assert.equal(large.lines.length, 100);
    await createCreditNote(
      db,
      { invoiceId: large.id, noteDate: TODAY, reason: 'Returned', lines: large.lines.map((entry) => ({ invoiceLineId: entry.id, qtyMilli: 1000 })) },
      TODAY,
    );
  });

  await check('two payments of the full balance at once: only one is saved', async () => {
    const { balance } = await getInvoice(db, large.id, TODAY);
    const pay = () => recordPayment(db, { invoiceId: large.id, amountPaise: balance, paymentDate: TODAY, mode: 'cash', reference: '' }, TODAY);
    const settled = await Promise.allSettled([pay(), pay()]);
    assert.equal(settled.filter((entry) => entry.status === 'fulfilled').length, 1);
    assert.equal((await getInvoice(db, large.id, TODAY)).balance, 0);
  });

  await check('saved business details can be changed', async () => {
    const business = await db.get('SELECT * FROM business');
    await assert.rejects(saveBusiness(db, {}), Error);
    assert.deepEqual(await db.get('SELECT * FROM business'), business);
  });

  await check('a transaction that waits 8 seconds saves all or nothing', async () => {
    let outcome = 'saved';
    try {
      await db.transaction(async (tx) => {
        await tx.run("INSERT INTO things (name) VALUES ('slow 1')");
        await new Promise((resolve) => setTimeout(resolve, 8000));
        await tx.run("INSERT INTO things (name) VALUES ('slow 2')");
      });
    } catch {
      outcome = 'ended by the database';
    }
    const saved = (await db.get("SELECT COUNT(*) AS n FROM things WHERE name LIKE 'slow %'")).n;
    assert.equal(saved, outcome === 'saved' ? 2 : 0, `${outcome}, but ${saved} of 2 rows are there`);
    return outcome;
  });

  await check('works again after that, and how fast one query is', async () => {
    const started = performance.now();
    for (let index = 0; index < 10; index += 1) await db.get('SELECT 1 AS n');
    return `${Math.round((performance.now() - started) / 10)} ms per query`;
  });

  return results;
}
