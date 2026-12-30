import { after, beforeEach, afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Accounts } from '../server/accounts.js';
import { listSets, makeSet, readBackup } from '../server/backup/sets.js';
import { restoreLost } from '../server/books/lost.js';
import { registerSlot } from '../server/books/register.js';
import { DROP_BOOK } from '../server/books/remote.js';
import { hashPassword } from '../server/passwords.js';
import { withRequest } from '../server/recovery/numbering.js';
import { createInvoice } from '../server/services/invoices.js';
import { loadSampleData } from '../scripts/fixtures/sample-book.js';
import { invoiceSchema, parse } from '../server/validation.js';
import { runLostCheck } from '../scripts/turso-lost-checks.js';
import { line, TODAY } from './helpers.js';
import { database, fakeCloud } from './pool-helpers.js';

test('the whole lost-database check passes on local stand-ins', async () => {
  const cloud = fakeCloud();
  const dir = mkdtempSync(path.join(tmpdir(), 'gst-lost-'));
  const lines = [];
  try {
    const one = (name) => ({ url: database(name).url, token: database(name).token });
    const outcome = await runLostCheck({
      connect: cloud.connect,
      central: one('central'),
      journal: one('journal'),
      books: [one('book1'), one('book2'), one('book3')],
      dir,
      log: (text) => lines.push(text),
    });
    assert.deepEqual(
      outcome.results.filter((result) => !result.ok),
      [],
      lines.join('\n'),
    );
    assert.equal(outcome.results.length, 12);
    assert.equal(outcome.cleaned, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    cloud.cleanUp();
  }
});

describe('lost databases: other cases', () => {
  const key = Buffer.alloc(32, 7);
  const password = 'correct horse battery';
  let cloud;
  const clouds = [];
  let dir;
  let accounts;
  let userId;
  let file;
  let logged;

  beforeEach(async () => {
    cloud = fakeCloud();
    clouds.push(cloud);
    dir = mkdtempSync(path.join(tmpdir(), 'gst-lost-'));
    logged = [];
    const logger = { info() {}, warn() {}, error: (message, details) => logged.push(`${message} ${JSON.stringify(details)}`) };
    accounts = await Accounts.open(dir, {
      turso: { ...cloud.settings(), journal: { url: database('journal').url, authToken: database('journal').token }, logger },
      recovery: { key },
    });
    for (const name of ['book1', 'book2']) await registerSlot(accounts.pool, cloud.connect, database('central').url, { name, ...database(name) });
    ({ userId } = await accounts.create({ username: 'asha', email: 'asha@example.com', passwordHash: await hashPassword(password) }));
    await loadSampleData((await accounts.book(userId)).db, TODAY);
    await invoice();
    await makeSet(accounts, { key, dir: path.join(dir, 'sets') });
    file = path.join(dir, 'sets', listSets(path.join(dir, 'sets'))[0], `book-${await accounts.uid(userId)}.gstbk`);
  });
  afterEach(async () => {
    await accounts.close();
    rmSync(dir, { recursive: true, force: true });
  });
  after(() => clouds.forEach((one) => one.cleanUp()));

  async function invoice() {
    const db = (await accounts.book(userId)).db;
    const customer = await db.get('SELECT id FROM customers ORDER BY id LIMIT 1');
    const body = parse(invoiceSchema, { customerId: customer.id, invoiceDate: TODAY, dueDate: TODAY, placeOfSupply: '27', reverseCharge: 'no', lines: [line()] });
    const requestId = Math.random().toString(16).slice(2).padEnd(32, '0');
    return withRequest({ ledger: await accounts.ledger(userId), requestId, payload: body }, () => createInvoice(db, body, TODAY));
  }
  const restore = (changes = {}) => restoreLost(accounts, { userId, key, file, tries: 1, ...changes });
  const lose = async () => {
    await (await accounts.book(userId)).db.transaction((tx) => tx.exec(DROP_BOOK));
  };
  const slot = (name) => accounts.db.get('SELECT * FROM book_slots WHERE name = ?', [name]);

  test('a file that is not a database any more counts as damaged', async () => {
    await accounts.dropBook(userId);
    const location = path.join(cloud.dir, 'book1.db');
    for (const suffix of ['-wal', '-shm']) rmSync(location + suffix, { force: true });
    writeFileSync(location, 'x'.repeat(8192));
    const result = await restore();
    assert.equal(result.found, 'damaged');
    assert.equal(result.database, 'book2');
  });

  test('nothing is restored without the flag while the database does not answer, and an outage that ends cancels', async () => {
    cloud.down.add(database('book1').url);
    await assert.rejects(restore(), /does not answer/);
    // The flag starts a recovery, which then fails because the spare cannot be reached either.
    cloud.down.add(database('book2').url);
    await assert.rejects(restore({ originalIsGone: true }));
    await assert.rejects(accounts.book(userId), /being restored/);
    cloud.down.clear();
    await assert.rejects(restore({ originalIsGone: true }), /works, so nothing was changed/);
    assert.equal((await accounts.book(userId)).db !== undefined, true);
    assert.equal((await slot('book2')).state, 'free');
  });

  test('a free database that holds something is set aside and never used', async () => {
    const other = await cloud.connect({ url: database('book2').url, authToken: database('book2').token });
    await other.exec('CREATE TABLE someone_elses (x TEXT)');
    await lose();
    await assert.rejects(restore(), /could not be opened safely/);
    assert.match((await accounts.db.get('SELECT reason FROM quarantined_slots')).reason, /not empty/);
    await assert.rejects(restore(), /No empty database is free/);
    assert.equal((await other.get("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'someone_elses'")).n, 1);
    await other.close();
  });

  test('a database that is gone does not stop new ones from being added', async () => {
    cloud.down.add(database('book1').url);
    await restore({ originalIsGone: true });
    const add = (name) => registerSlot(accounts.pool, cloud.connect, database('central').url, { name, ...database(name) });
    assert.match(await add('book1'), /set aside and not answering/);
    assert.equal(await add('book3'), 'added');
    // If the old one answers again and a new token opens it, that is still refused.
    cloud.down.clear();
    cloud.shared.add(`${database('book4').token} book1`);
    await assert.rejects(add('book4'), /cannot open book1/);
  });

  test('a database that lost a table gives no backup, so good sets are not replaced', async () => {
    await (await accounts.book(userId)).db.exec('DROP TABLE activity');
    const made = await makeSet(accounts, { key, dir: path.join(dir, 'sets'), keep: 1, now: new Date(Date.now() + 60_000) });
    assert.equal(made.complete, false);
    assert.match(made.failed[0].reason, /missing a table \(activity\)/);
    assert.equal(listSets(path.join(dir, 'sets')).length, 1);
  });

  test('a backup that holds a number the journal never gave out is refused', async () => {
    const uid = await accounts.uid(userId);
    await lose();
    await accounts.journal.db.exec('DROP TRIGGER events_no_update; DROP TRIGGER events_no_delete');
    // A journal that was made again from nothing, with only a lower number in it.
    await accounts.journal.db.run('DELETE FROM events WHERE account = ?', [uid]);
    await accounts.db.run('DELETE FROM journal_checkpoints WHERE account = ?', [uid]);
    await accounts.journal.append(uid, { kind: 'reserve', document: 'invoice', fy: '26-27', seq: 1 });
    await assert.rejects(restore(), /never gave out/);
    assert.equal(await accounts.db.get('SELECT 1 FROM recoveries'), undefined);
  });

  test('a journal that fails its own check stops the recovery', async () => {
    await lose();
    await accounts.db.run("UPDATE journal_checkpoints SET mac = 'x'");
    await assert.rejects(restore(), /does not check out/);
    assert.equal((await slot('book2')).state, 'free');
  });

  test('deleting the account during a recovery removes what it can and reports the rest', async () => {
    cloud.down.add(database('book1').url);
    cloud.down.add(database('book2').url);
    await assert.rejects(restore({ originalIsGone: true }));
    cloud.down.delete(database('book2').url);
    await accounts.remove(userId, password);
    assert.equal(await accounts.db.get('SELECT 1 FROM users WHERE id = ?', [userId]), undefined);
    assert.equal(await accounts.db.get('SELECT 1 FROM recoveries'), undefined);
    assert.match(logged.join('\n'), /may still hold data of a deleted account.*book1/);
    assert.equal((await accounts.pool.counts()).quarantined, 1);
    await assert.rejects(restore(), /was deleted/);
  });

  test('losing the restored database again gives a later series, never an earlier one', async () => {
    await invoice();
    await lose();
    assert.equal((await restore()).series, '01');
    await invoice();
    await registerSlot(accounts.pool, cloud.connect, database('central').url, { name: 'book3', ...database('book3') });
    await lose();
    const again = await restore();
    assert.equal(again.series, '02');
    assert.equal(again.database, 'book3');
    assert.match((await invoice()).number, /^R-02\//);
  });

  test('the central backup keeps the recovery records', async () => {
    await lose();
    await restore();
    const made = await makeSet(accounts, { key, dir: path.join(dir, 'sets'), now: new Date(Date.now() + 60_000) });
    assert.equal(made.complete, true);
    const content = readBackup(key, path.join(made.folder, 'central.gstbk')).content.toString();
    assert.match(content, /"recoveries":\[\{/);
    assert.match(content, /"lost_databases":\[\{/);
    assert.ok(!content.includes(database('book1').token));
  });

  test('a normal restore still works after a recovery', async () => {
    await lose();
    await restore();
    await registerSlot(accounts.pool, cloud.connect, database('central').url, { name: 'book3', ...database('book3') });
    await invoice();
    const backup = await (await accounts.book(userId)).createBackup();
    await (await accounts.book(userId)).restore(backup);
    rmSync(backup);
    assert.equal((await accounts.pool.activeSlot(userId)).name, 'book3');
  });
});
