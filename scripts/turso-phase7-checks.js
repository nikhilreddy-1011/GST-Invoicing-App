// Backup, restore, recovery and deletion, tried end to end. Used by turso-phase7-check.js on
// real Turso databases, and by the tests on local stand-ins.
import { randomBytes } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { Accounts } from '../server/accounts.js';
import { takeLease } from '../server/backup/snapshot.js';
import { listSets, makeSet, readBackup } from '../server/backup/sets.js';
import { dumpTables, loadTables } from '../server/backup/tables.js';
import { registerSlot, sameDatabase } from '../server/books/register.js';
import { DROP_BOOK, userObjects } from '../server/books/remote.js';
import { SqliteDatabase } from '../server/db/sqlite.js';
import { hashPassword } from '../server/passwords.js';
import { recoverCentral } from '../server/recovery/central.js';
import { withRequest } from '../server/recovery/numbering.js';
import { declareRecovery } from '../server/recovery/series.js';
import { createInvoice } from '../server/services/invoices.js';
import { loadSampleData } from './fixtures/sample-book.js';
import { invoiceSchema, parse } from '../server/validation.js';

const TODAY = '2026-12-28';
const MARKER = 'gst_p7_check';
const PASSWORD = 'check only password 2026';
const CENTRAL_TABLES = [
  'recoveries',
  'lost_databases',
  'restores',
  'quarantined_slots',
  'deleted_accounts',
  'journal_checkpoints',
  'account_deletions',
  'book_slots',
  'password_resets',
  'phone_codes',
  'email_codes',
  'attempts',
  'sessions',
  'users',
  '_schema_version',
  MARKER,
];
const JOURNAL_TABLES = ['events', MARKER];

const ensure = (condition, message) => {
  if (!condition) throw new Error(message);
};

export async function runPhase7Check({ connect, central, journal, books, dir, invoices = 60, log = () => {} }) {
  const all = [central, journal, ...books];
  ensure(
    all.every((one, index) => all.slice(index + 1).every((other) => !sameDatabase(one.url, other.url))),
    'The four addresses must be four different databases.',
  );
  const using = async ({ url, token }, work) => {
    const db = await connect({ url, authToken: token });
    try {
      return await work(db);
    } finally {
      await db.close();
    }
  };
  for (const [index, one] of all.entries()) {
    if ((await using(one, userObjects)).length) return { refused: true, which: ['central', 'journal', 'business 1', 'business 2'][index] };
  }

  const run = randomBytes(8).toString('hex');
  const key = randomBytes(32);
  const tokenKey = randomBytes(32).toString('hex');
  const mark = (one) => using(one, (db) => db.exec(`CREATE TABLE ${MARKER} (run TEXT NOT NULL); INSERT INTO ${MARKER} VALUES ('${run}')`));
  /** Drops only from a database that carries this run's marker. */
  const clear = (one, tables) =>
    using(one, async (db) => {
      if (!(await userObjects(db)).length) return;
      ensure((await db.get(`SELECT run FROM ${MARKER}`))?.run === run, 'Its marker is not from this run, so it was left as it is.');
      for (const table of tables) await db.exec(`DROP TABLE IF EXISTS "${table}"`);
    });

  const results = [];
  const claims = new Set();
  // Set to a database address to make the copy into it fail half way.
  let breakCopyInto = '';
  const faulty = async (options) => {
    const db = await connect(options);
    if (options.url === breakCopyInto) {
      const real = db.run.bind(db);
      db.run = (sql, args) =>
        sql.startsWith('INSERT INTO "invoice_lines"') ? Promise.reject(Object.assign(new Error('the network failed'), { kind: 'network' })) : real(sql, args);
    }
    return db;
  };
  const openAccounts = () =>
    Accounts.open(dir, {
      turso: { url: central.url, authToken: central.token, tokenKey, journal: { url: journal.url, authToken: journal.token }, connect: faulty },
      recovery: { key },
    });

  let accounts;
  let userId;
  const check = async (name, work) => {
    const started = performance.now();
    let entry;
    try {
      entry = { name, ok: true, detail: (await work()) ?? '' };
    } catch (error) {
      entry = { name, ok: false, detail: `${error.code ?? error.name}: ${error.message}` };
    }
    entry.ms = Math.round(performance.now() - started);
    results.push(entry);
    log(`${entry.ok ? 'PASS' : 'FAIL'}  ${entry.name} (${entry.ms} ms)${entry.detail ? `  ${entry.detail}` : ''}`);
    for (const { claim } of (await accounts?.db.all('SELECT claim FROM book_slots WHERE claim IS NOT NULL').catch(() => [])) ?? []) claims.add(claim);
    return entry.ok;
  };

  const book = async () => (await accounts.book(userId)).db;
  const count = async (table) => (await (await book()).get(`SELECT COUNT(*) AS n FROM ${table}`)).n;
  const numbers = async () => (await (await book()).all('SELECT number FROM invoices ORDER BY id')).map((row) => row.number);
  const draft = async () => ({
    customerId: (await (await book()).get('SELECT id FROM customers ORDER BY id LIMIT 1')).id,
    invoiceDate: TODAY,
    dueDate: TODAY,
    placeOfSupply: '27',
    reverseCharge: 'no',
    lines: [
      {
        itemId: null,
        description: 'Paper',
        hsnSac: '4802',
        unit: 'NOS',
        qtyMilli: 1000,
        pricePaise: 10000,
        discountType: 'percent',
        discountValue: 0,
        rateBp: 1800,
      },
    ],
  });
  const invoice = async (requestId = randomBytes(16).toString('hex'), input) => {
    const body = parse(invoiceSchema, input ?? (await draft()));
    const db = await book();
    return withRequest({ ledger: await accounts.ledger(userId), requestId, payload: body }, () => createInvoice(db, body, TODAY));
  };
  let backup;
  let backupNumbers;
  const takeBackup = async () => {
    const file = await (await accounts.book(userId)).createBackup();
    const bytes = readFileSync(file);
    return { file, bytes: bytes.length };
  };

  try {
    await mark(central);
    await mark(journal);
    const ready = await check('open central and journal, register two databases', async () => {
      accounts = await openAccounts();
      for (const [index, one] of books.entries()) await registerSlot(accounts.pool, faulty, central.url, { name: `p7-book-${index + 1}`, ...one });
    });
    if (!ready) return { results, cleaned: false };

    await check('create an account with sample data', async () => {
      ({ userId } = await accounts.create({ username: 'p7check', email: 'p7check@example.com', passwordHash: await hashPassword(PASSWORD) }));
      await loadSampleData(await book(), TODAY);
      ensure(await (await book()).get('SELECT 1 FROM business WHERE id = 1'), 'the sample data did not load');
    });

    await check(`create ${invoices} invoices with journal reservations`, async () => {
      const times = [];
      for (let n = 0; n < invoices; n += 1) {
        const started = performance.now();
        await invoice();
        times.push(performance.now() - started);
      }
      times.sort((a, b) => a - b);
      return `median ${Math.round(times[times.length >> 1])} ms, p95 ${Math.round(times[Math.floor(times.length * 0.95)])} ms each`;
    });

    await check('a repeated request creates nothing new', async () => {
      const before = await count('invoices');
      const input = await draft();
      const first = await invoice('a'.repeat(32), input);
      const second = await invoice('a'.repeat(32), input);
      ensure(first.id === second.id && (await count('invoices')) === before + 1, 'a second invoice appeared');
    });

    await check('a backup is complete and the pause is released', async () => {
      backup = await takeBackup();
      backupNumbers = await numbers();
      const copy = new SqliteDatabase(backup.file, { fileMustExist: true, wal: false });
      try {
        for (const table of ['invoices', 'invoice_lines', 'payments', 'credit_notes', 'customers', 'items', 'activity']) {
          const n = (await copy.get(`SELECT COUNT(*) AS n FROM ${table}`)).n;
          ensure(n === (await count(table)), `${table} differs`);
        }
        const totals = 'SELECT SUM(total) AS total, SUM(cgst) AS cgst, SUM(sgst) AS sgst, SUM(igst) AS igst FROM invoices';
        ensure(JSON.stringify(await copy.get(totals)) === JSON.stringify(await (await book()).get(totals)), 'amounts differ');
      } finally {
        await copy.close();
      }
      ensure(!(await (await book()).get('SELECT 1 FROM maintenance')), 'the pause was not released');
      return `${backupNumbers.length} invoices, ${backup.bytes} bytes`;
    });

    await check('writes are refused while a backup holds the pause', async () => {
      const db = await book();
      const lease = await takeLease(db, 60);
      try {
        const refused = await db.run('UPDATE customers SET city = city').then(
          () => false,
          (error) => error.message.includes('maintenance in progress'),
        );
        ensure(refused, 'the write was not refused');
      } finally {
        await lease.release();
      }
    });

    await check('restore switches to the spare database and keeps the old one', async () => {
      await invoice();
      const before = await accounts.pool.activeSlot(userId);
      await (await accounts.book(userId)).restore(backup.file);
      const after = await accounts.pool.activeSlot(userId);
      ensure(before.id !== after.id, 'the database did not change');
      ensure(JSON.stringify(await numbers()) === JSON.stringify(backupNumbers), 'the restored invoices differ');
    });

    await check('numbering after the restore skips the number the old database had used', async () => {
      const next = await invoice();
      const seq = (number) => Number(number.split('/').at(-1));
      ensure(seq(next.number) === seq(backupNumbers.at(-1)) + 2, `got ${next.number} after ${backupNumbers.at(-1)}`);
      return next.number;
    });

    await check('an interrupted restore changes nothing and can be repeated', async () => {
      const current = await numbers();
      const active = await accounts.pool.activeSlot(userId);
      breakCopyInto = books.find((one) => one.url !== active.url).url;
      const failed = await (await accounts.book(userId)).restore(backup.file).then(
        () => false,
        () => true,
      );
      breakCopyInto = '';
      ensure(failed, 'the restore did not fail');
      ensure(JSON.stringify(await numbers()) === JSON.stringify(current), 'the data changed');
      await accounts.remote.tidyRestores();
      await (await accounts.book(userId)).restore(backup.file);
      ensure(JSON.stringify(await numbers()) === JSON.stringify(backupNumbers), 'the second try did not restore');
    });

    let set;
    await check('a full backup set is written and encrypted', async () => {
      const made = await makeSet(accounts, { key, dir: path.join(dir, 'sets') });
      ensure(made.complete, 'the set is incomplete');
      set = path.join(dir, 'sets', listSets(path.join(dir, 'sets')).at(-1));
      for (const file of made.files) ensure(!readFileSync(path.join(set, file)).includes('p7check'), `${file} is readable`);
      return `${made.files.length} files`;
    });

    await check('central and journal restore into emptied databases', async () => {
      const centralCopy = readBackup(key, path.join(set, 'central.gstbk'));
      const journalCopy = readBackup(key, path.join(set, 'journal.gstbk'));
      const before = await dumpTables(accounts.journal.db, 'journal');
      await accounts.close();
      accounts = null;
      await clear(central, CENTRAL_TABLES);
      await clear(journal, JOURNAL_TABLES);
      await mark(central);
      await mark(journal);
      accounts = await openAccounts();
      await loadTables(accounts.journal.db, 'journal', journalCopy.content);
      await loadTables(accounts.db, 'central', centralCopy.content);
      const report = await recoverCentral(accounts, { since: centralCopy.description.createdAt });
      ensure(!report.quarantined.length, `quarantined: ${report.quarantined.map((one) => `${one.name} ${one.reason}`).join('; ')}`);
      ensure((await dumpTables(accounts.journal.db, 'journal')).equals(before), 'the journal differs');
      ensure((await accounts.journal.verify(await accounts.uid(userId))).ok, 'the journal chain is not intact');
      ensure(JSON.stringify(await numbers()) === JSON.stringify(backupNumbers), 'the business data is not reachable');
    });

    await check('a declared recovery starts a new series', async () => {
      await declareRecovery(accounts, userId, 'check');
      const next = await invoice();
      ensure(next.number.startsWith('R-01/'), `got ${next.number}`);
      return next.number;
    });

    await check('deleting the account empties both databases and is remembered', async () => {
      const uid = await accounts.uid(userId);
      await accounts.remove(userId, PASSWORD);
      for (const one of books) ensure(!(await using(one, userObjects)).length, 'a business database still holds data');
      ensure(await accounts.journal.isDeleted(uid), 'the deletion is not recorded');
    });
  } finally {
    await accounts?.close().catch(() => {});
    if (backup) rmSync(backup.file, { force: true });
  }

  let cleaned = true;
  for (const one of books) {
    await using(one, async (db) => {
      if (!(await userObjects(db)).length) return;
      const owner = await db.get('SELECT claim FROM _owner WHERE id = 1').catch(() => null);
      ensure(owner && claims.has(owner.claim), 'A business database is not one this run made, so it was left as it is.');
      await db.exec(DROP_BOOK);
    }).catch((error) => {
      cleaned = false;
      log(`CLEANUP  ${error.message}`);
    });
  }
  for (const [one, tables] of [
    [central, CENTRAL_TABLES],
    [journal, JOURNAL_TABLES],
  ]) {
    await clear(one, tables).catch((error) => {
      cleaned = false;
      log(`CLEANUP  ${error.message}`);
    });
  }
  return { results, cleaned };
}
