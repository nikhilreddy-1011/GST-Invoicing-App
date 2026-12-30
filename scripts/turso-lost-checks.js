// Restoring a business whose database is lost, tried end to end. Used by turso-lost-check.js on
// real Turso databases, and by the tests on local stand-ins.
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Accounts } from '../server/accounts.js';
import { listSets, makeSet } from '../server/backup/sets.js';
import { restoreLost } from '../server/books/lost.js';
import { registerSlot, sameDatabase } from '../server/books/register.js';
import { DROP_BOOK, userObjects } from '../server/books/remote.js';
import { seal } from '../server/books/secrets.js';
import { hashPassword } from '../server/passwords.js';
import { withRequest } from '../server/recovery/numbering.js';
import { createInvoice } from '../server/services/invoices.js';
import { loadSampleData } from './fixtures/sample-book.js';
import { invoiceSchema, parse } from '../server/validation.js';

const TODAY = '2026-12-29';
const MARKER = 'gst_lost_check';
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
/** The work must fail, with a message that matches. */
async function refused(work, pattern) {
  try {
    await work();
  } catch (error) {
    ensure(pattern.test(error.message), `refused for another reason: ${error.message}`);
    return;
  }
  throw new Error(`it was not refused (${pattern})`);
}

export async function runLostCheck({ connect, central, journal, books, dir, log = () => {} }) {
  const all = [central, journal, ...books];
  ensure(books.length === 3, 'This check needs three business databases.');
  ensure(
    all.every((one, index) => all.slice(index + 1).every((other) => !sameDatabase(one.url, other.url))),
    'The five addresses must be five different databases.',
  );
  const using = async ({ url, token }, work) => {
    const db = await connect({ url, authToken: token });
    try {
      return await work(db);
    } finally {
      await db.close();
    }
  };
  const labels = ['central', 'journal', 'business 1', 'business 2', 'business 3'];
  for (const [index, one] of all.entries()) {
    if ((await using(one, userObjects)).length) return { refused: true, which: labels[index] };
  }

  const run = randomBytes(8).toString('hex');
  const key = randomBytes(32);
  const tokenKey = randomBytes(32).toString('hex');
  const mark = (one) => using(one, (db) => db.exec(`CREATE TABLE ${MARKER} (run TEXT NOT NULL); INSERT INTO ${MARKER} VALUES ('${run}')`));
  const clear = (one, tables) =>
    using(one, async (db) => {
      if (!(await userObjects(db)).length) return;
      ensure((await db.get(`SELECT run FROM ${MARKER}`))?.run === run, 'Its marker is not from this run, so it was left as it is.');
      for (const table of tables) await db.exec(`DROP TABLE IF EXISTS "${table}"`);
    });

  const results = [];
  const claims = new Set();
  let breakCopyInto = '';
  /** Every address that was connected to, so that a step can show it never touched one. */
  let visited = [];
  const spying = async (options) => {
    visited.push(options.url);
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
      turso: { url: central.url, authToken: central.token, tokenKey, journal: { url: journal.url, authToken: journal.token }, connect: spying },
      recovery: { key },
    });

  let accounts;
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

  const register = (n) => registerSlot(accounts.pool, spying, central.url, { name: `lost-book-${n}`, ...books[n - 1] });
  const book = async (userId) => (await accounts.book(userId)).db;
  const numbers = async (userId) => (await (await book(userId)).all('SELECT number FROM invoices ORDER BY id')).map((row) => row.number);
  const invoice = async (userId) => {
    const db = await book(userId);
    const body = parse(invoiceSchema, {
      customerId: (await db.get('SELECT id FROM customers ORDER BY id LIMIT 1')).id,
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
    const requestId = randomBytes(16).toString('hex');
    return withRequest({ ledger: await accounts.ledger(userId), requestId, payload: body }, () => createInvoice(db, body, TODAY));
  };
  const users = {};
  const files = {};
  const saved = {};
  const restore = (who, changes = {}) => restoreLost(accounts, { userId: users[who], key, file: files[who], tries: 2, pauseMs: 100, ...changes });
  const active = (who) => accounts.pool.activeSlot(users[who]);
  const slotNamed = (name) => accounts.db.get('SELECT * FROM book_slots WHERE name = ?', [name]);
  const databaseOf = (slot) => books[Number(slot.name.at(-1)) - 1];
  const isProtected = () => refused(() => accounts.book(users.a), /being restored/);
  const otherIsUntouched = async () => {
    ensure(JSON.stringify(await numbers(users.b)) === JSON.stringify(saved.b), 'the other business changed');
    ensure((await active('b')).id === saved.bSlot, 'the other business moved');
  };
  const pointAt = (slot, url, token) =>
    accounts.db.run('UPDATE book_slots SET url = ?, token_sealed = ? WHERE id = ?', [url, seal(accounts.pool.tokenKey, token, url), slot.id]);
  /** Test only: empty a database that was set aside, and allow it to be used by the next case. */
  const release = async (slot) => {
    const lost = await accounts.db.get('SELECT * FROM lost_databases WHERE slot_id = ?', [slot.id]);
    ensure(lost, `${slot.name} has no record of being set aside`);
    await accounts.remote.wipe({ ...(await slotNamed(slot.name)), user_id: lost.user_id, claim: lost.claim });
    await accounts.db.run('DELETE FROM lost_databases WHERE slot_id = ?', [slot.id]);
    await accounts.db.run('DELETE FROM quarantined_slots WHERE slot_id = ?', [slot.id]);
  };
  const restoredWell = async (result, before) => {
    const now = await active('a');
    ensure(now.name !== before.name, 'the business did not move');
    const aside = await accounts.db.get('SELECT reason FROM quarantined_slots WHERE slot_id = ?', [before.id]);
    ensure(aside, 'the lost database was not set aside');
    ensure((await slotNamed(before.name)).user_id === null, 'the lost database still belongs to the account');
    ensure(JSON.stringify(await numbers(users.a)) === JSON.stringify(saved.a), 'the restored invoices differ from the backup');
    ensure(result.totals.invoices.count === saved.a.length, 'the invoice count differs');
    const copied = await (await book(users.a)).get('SELECT COALESCE(SUM(total), 0) AS paise FROM invoices');
    ensure(copied.paise === saved.total, 'the invoice total differs');
  };
  const nextNumberIsNew = async (result) => {
    const next = await invoice(users.a);
    ensure(!saved.given.has(next.number), `${next.number} was given out before`);
    const seq = (number) => Number(number.split('/').at(-1));
    ensure(seq(next.number) > Math.max(...[...saved.given].map(seq)), `${next.number} does not follow the numbers already given`);
    saved.given.add(next.number);
    ensure(result.series && next.number.startsWith(`R-${result.series}/`), `expected series ${result.series}, got ${next.number}`);
    return next.number;
  };

  try {
    await mark(central);
    await mark(journal);
    const ready = await check('open central and journal, register two business databases', async () => {
      accounts = await openAccounts();
      await register(1);
      await register(2);
    });
    if (!ready) return { results, cleaned: false };

    await check('two businesses with data, a backup set, and invoices made after it', async () => {
      for (const who of ['a', 'b']) {
        const account = { username: `lost${who}`, email: `lost${who}@example.com`, passwordHash: await hashPassword(PASSWORD) };
        ({ userId: users[who] } = await accounts.create(account));
        await loadSampleData(await book(users[who]), TODAY);
        await invoice(users[who]);
        await invoice(users[who]);
      }
      const made = await makeSet(accounts, { key, dir: path.join(dir, 'sets') });
      ensure(made.complete, 'the backup set is incomplete');
      const folder = path.join(dir, 'sets', listSets(path.join(dir, 'sets')).at(-1));
      for (const who of ['a', 'b']) files[who] = path.join(folder, `book-${await accounts.uid(users[who])}.gstbk`);
      saved.a = await numbers(users.a);
      saved.b = await numbers(users.b);
      saved.bSlot = (await active('b')).id;
      saved.total = (await (await book(users.a)).get('SELECT SUM(total) AS paise FROM invoices')).paise;
      saved.given = new Set(saved.a);
      saved.given.add((await invoice(users.a)).number);
      saved.given.add((await invoice(users.a)).number);
    });

    await check('wrong key, damaged file, another account and a working database are refused', async () => {
      const before = await active('a');
      await refused(() => restore('a', { key: randomBytes(32) }), /RECOVERY_KEY is not the one/);
      const damaged = path.join(dir, 'damaged.gstbk');
      const bytes = readFileSync(files.a);
      bytes[bytes.length - 5] ^= 1;
      writeFileSync(damaged, bytes);
      await refused(() => restore('a', { file: damaged }), /damaged/);
      await refused(() => restore('a', { file: files.b }), /not a backup of that account/);
      await refused(() => restore('a', { originalIsGone: true }), /works, so nothing was changed/);
      ensure(!(await accounts.db.get('SELECT 1 FROM recoveries')), 'a refusal left the business in recovery');
      ensure((await active('a')).id === before.id, 'a refusal moved the business');
    });

    let before;
    await check('emptied original with no free database: fails, and the business stays protected', async () => {
      before = await active('a');
      await using(databaseOf(before), (db) => db.transaction((tx) => tx.exec(DROP_BOOK)));
      await refused(() => restore('a'), /No empty database is free/);
      await isProtected();
      await otherIsUntouched();
    });

    let result;
    await check('emptied original: restored once a database is added', async () => {
      await register(3);
      result = await restore('a');
      ensure(result.found === 'empty', `found ${result.found}`);
      ensure(result.numbersNotInTheBackup.length === 2, `${result.numbersNotInTheBackup.length} numbers reported as missing`);
      await restoredWell(result, before);
      await otherIsUntouched();
      return `series ${result.series}, ${result.rows.invoices} invoices`;
    });

    await check('running the same recovery again changes nothing', async () => {
      const slot = await active('a');
      ensure((await restore('a')).alreadyDone, 'it restored again');
      ensure((await active('a')).id === slot.id, 'the business moved');
    });

    await check('invoice numbers given out before are not used again', () => nextNumberIsNew(result));

    await check('damaged original, copy interrupted: protected, also after a server restart', async () => {
      await release(before);
      before = await active('a');
      await using(databaseOf(before), (db) => db.exec('DROP TABLE activity'));
      breakCopyInto = databaseOf(await slotNamed('lost-book-1')).url;
      await refused(() => restore('a'), /network failed/);
      breakCopyInto = '';
      await isProtected();
      await accounts.close();
      accounts = null;
      accounts = await openAccounts();
      await isProtected();
      await otherIsUntouched();
    });

    await check('the next run finishes the interrupted recovery', async () => {
      result = await restore('a');
      ensure(result.found === 'damaged', `found ${result.found}`);
      await restoredWell(result, before);
      ensure(result.database === 'lost-book-1', `used ${result.database}`);
      await otherIsUntouched();
      return nextNumberIsNew(result);
    });

    await check('original not available at all: restored without connecting to it', async () => {
      await release(before);
      before = await active('a');
      const real = databaseOf(before);
      const host = new URL(real.url).host.split('.').slice(1).join('.');
      const gone = `libsql://gone-${run}.${host}`;
      await pointAt(before, gone, real.token);
      await refused(() => restore('a'), /does not answer/);
      ensure(!(await accounts.db.get("SELECT 1 FROM recoveries WHERE state = 'recovering'")), 'a refusal started a recovery');

      // The reply to the switch is lost after it was saved.
      const transaction = accounts.db.transaction.bind(accounts.db);
      let lose = true;
      accounts.db.transaction = async (...args) => {
        const value = await transaction(...args);
        if (lose && (await accounts.db.get("SELECT 1 FROM recoveries WHERE state = 'recovered' AND old_slot = ?", [before.id]))) {
          lose = false;
          throw Object.assign(new Error('the reply was lost'), { kind: 'network', commitUnknown: true });
        }
        return value;
      };
      visited = [];
      result = await restore('a', { originalIsGone: true });
      accounts.db.transaction = transaction;
      ensure(!lose, 'the lost reply was not simulated');
      ensure(!visited.includes(real.url), 'the original database was connected to');
      ensure(result.found === 'unreachable', `found ${result.found}`);
      await restoredWell(result, before);
      await pointAt(before, real.url, real.token);
      return nextNumberIsNew(result);
    });

    await check('the other business is untouched, and no database is shared', async () => {
      await otherIsUntouched();
      const [first, second] = [await active('a'), await active('b')];
      ensure(first.id !== second.id && first.claim !== second.claim, 'the businesses share a database');
      await invoice(users.b);
    });

    await check('a deleted account is not brought back', async () => {
      await release(before);
      const uid = await accounts.uid(users.a);
      const row = await accounts.db.get('SELECT * FROM users WHERE id = ?', [users.a]);
      await accounts.remove(users.a, PASSWORD);
      await refused(() => restore('a'), /was deleted/);
      // An old central copy brings the login back, and its own list of deletions is gone.
      const columns = Object.keys(row);
      await accounts.db.run(`INSERT INTO users (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`, Object.values(row));
      await accounts.db.run('DELETE FROM deleted_accounts WHERE account = ?', [uid]);
      await refused(() => restore('a'), /was deleted/);
      await accounts.reconcileDeletions();
      ensure(!(await accounts.db.get('SELECT 1 FROM users WHERE uid = ?', [uid])), 'the account is back');
      await accounts.remove(users.b, PASSWORD);
      for (const one of books) ensure(!(await using(one, userObjects)).length, 'a business database still holds data');
    });
  } finally {
    await accounts?.close().catch(() => {});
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
