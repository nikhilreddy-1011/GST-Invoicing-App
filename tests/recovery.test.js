import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openBackup, sealBackup } from '../server/backup/container.js';
import { listSets, makeSet, readBackup } from '../server/backup/sets.js';
import { dumpTables, loadTables } from '../server/backup/tables.js';
import { registerSlot } from '../server/books/register.js';
import { recoverCentral } from '../server/recovery/central.js';
import { declareRecovery } from '../server/recovery/series.js';
import { BUSINESS, line, OWNER, startApp, startReadyApp, TODAY } from './helpers.js';
import { database, fakeCloud } from './pool-helpers.js';

const recovery = { key: Buffer.alloc(32, 9) };

describe('numbers, request keys and deletion records', () => {
  let app;
  before(async () => (app = await startReadyApp({}, { recovery })));
  after(() => app.stop());

  const input = (changes = {}) => ({
    customerId: app.local.id,
    invoiceDate: TODAY,
    dueDate: TODAY,
    placeOfSupply: '27',
    lines: [line()],
    ...changes,
  });
  const create = (key, changes) => app.send('POST', '/api/invoices', input(changes), { 'X-Request-Key': key });
  const db = async () => (await app.accounts.book(1)).db;

  test('the same key creates one invoice only', async () => {
    const first = await create('a'.repeat(32));
    const again = await create('a'.repeat(32));
    assert.equal(first.status, 201);
    assert.equal(again.body.id, first.body.id);
    assert.equal((await (await db()).get('SELECT COUNT(*) AS n FROM invoices')).n, 1);
  });

  test('the same key with other details is refused', async () => {
    assert.equal((await create('a'.repeat(32), { lines: [line({ qtyMilli: 2000 })] })).status, 409);
  });

  test('a number the journal holds is never given out again, even when the book does not have it', async () => {
    // What a book looks like after it went back in time: the journal knows number 2, the book does not.
    const { journal, account } = await app.accounts.ledger(1);
    await journal.append(account, { kind: 'reserve', requestId: 'b'.repeat(32), document: 'invoice', fy: '26-27', seq: 2 });

    const next = await create('c'.repeat(32));
    assert.match(next.body.number, /0003$/);
    const summary = (await app.send('GET', `/api/summary/${TODAY.slice(0, 7)}`)).body;
    const documents = summary.tables.find((table) => table.id === 'documents');
    assert.equal(documents.rows[0].skipped, 1);
  });

  test('a maintenance lease stops writes with a clear answer', async () => {
    const book = await db();
    await book.run('INSERT INTO maintenance (id, owner, expires_at) VALUES (1, ?, unixepoch() + 60)', ['test']);
    const refused = await create('d'.repeat(32));
    assert.equal(refused.status, 503);
    assert.match(refused.body.message, /backup is running/);
    await book.run('DELETE FROM maintenance');
    assert.equal((await create('d'.repeat(32))).status, 201);
  });

  test('a recovery prefix cannot be chosen by hand', async () => {
    assert.equal((await app.send('PUT', '/api/business', { ...BUSINESS, invoicePrefix: 'R-01' })).status, 400);
  });

  test('a deleted account stays deleted when an old copy of its row comes back', async () => {
    const row = await app.accounts.db.get('SELECT * FROM users WHERE id = 1');
    assert.equal((await app.send('DELETE', '/api/account', { currentPassword: OWNER.password })).status, 204);
    const columns = Object.keys(row);
    await app.accounts.db.run(`INSERT INTO users (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`, Object.values(row));
    await app.accounts.db.run('DELETE FROM deleted_accounts');
    assert.equal(await app.accounts.reconcileDeletions(), 1);
    assert.equal(await app.accounts.db.get('SELECT 1 FROM users WHERE id = 1'), undefined);
  });
});

describe('backup sets and recovery', () => {
  let cloud;
  let app;
  let dir;
  const settings = () => ({ ...cloud.settings(), journal: { url: database('journal').url, authToken: database('journal').token } });
  const person = {
    fullName: 'Asha',
    email: 'asha@example.com',
    phone: '+919811111111',
    password: 'correct horse battery',
    confirmPassword: 'correct horse battery',
  };
  const login = { login: person.email, password: person.password };

  before(async () => {
    cloud = fakeCloud();
    dir = mkdtempSync(path.join(tmpdir(), 'gst-sets-'));
    app = await startApp({ turso: settings(), recovery });
    for (let n = 1; n <= 3; n += 1) {
      await registerSlot(app.accounts.pool, cloud.connect, database('central').url, { name: `book-${n}`, ...database(`book-${n}`) });
    }
    assert.equal((await app.signUp(person)).status, 201);
    assert.equal((await app.send('PUT', '/api/business', BUSINESS)).status, 200);
    await app.send('POST', '/api/customers', { name: 'Kept Ltd', stateCode: '27', address: 'Pune' });
  });
  after(async () => {
    await app.stop();
    cloud.cleanUp();
    rmSync(dir, { recursive: true, force: true });
  });

  test('the container cannot be read with another key, or changed', () => {
    const sealed = sealBackup(recovery.key, { scope: 'book' }, Buffer.from('secret invoice'));
    assert.equal(sealed.includes('secret invoice'), false);
    assert.equal(openBackup(recovery.key, sealed).content.toString(), 'secret invoice');
    assert.throws(() => openBackup(Buffer.alloc(32, 1), sealed), /not a backup/);
    sealed[sealed.length - 1] ^= 1;
    assert.throws(() => openBackup(recovery.key, sealed), /not a backup/);
  });

  test('a set holds every part, encrypted, and only the newest sets are kept', async () => {
    for (const hour of [1, 2, 3]) {
      const set = await makeSet(app.accounts, { key: recovery.key, dir, keep: 2, now: new Date(Date.UTC(2026, 11, 28, hour)) });
      assert.equal(set.complete, true);
      assert.equal(set.files.length, 3);
    }
    assert.deepEqual(listSets(dir), ['20261228T020000Z', '20261228T030000Z']);
    const central = readFileSync(path.join(dir, '20261228T030000Z', 'central.gstbk'));
    assert.equal(central.includes(person.email), false);
  });

  test('central and journal restore into empty databases; a password changed since then is not revived', async () => {
    const set = path.join(dir, listSets(dir).at(-1));
    const userId = (await app.accounts.find(person.email)).id;
    await app.accounts.noteSecurity(userId, 'password changed');
    const journalDump = await dumpTables(app.accounts.journal.db, 'journal');
    const central = readBackup(recovery.key, path.join(set, 'central.gstbk'));
    await app.stop();
    for (const name of ['central', 'journal']) rmSync(path.join(cloud.dir, `${name}.db`), { force: true });

    app = await startApp({ turso: settings(), recovery });
    await loadTables(app.accounts.journal.db, 'journal', journalDump);
    await loadTables(app.accounts.db, 'central', central.content);
    const report = await recoverCentral(app.accounts, { since: central.description.createdAt });
    assert.equal(report.passwordsReset.length, 1);
    assert.deepEqual(report.quarantined, []);
    assert.equal((await app.login(login)).status, 401);
    await assert.rejects(loadTables(app.accounts.db, 'central', central.content), /not empty/);
  });

  test('a declared recovery starts a series that was never used', async () => {
    const userId = (await app.accounts.find(person.email)).id;
    assert.deepEqual(await declareRecovery(app.accounts, userId, 'test'), { invoice: 'R-01', credit_note: 'C-01', quotation: 'Q-01', debit_note: 'D-01' });
    assert.equal((await declareRecovery(app.accounts, userId, 'test again')).invoice, 'R-02');
    assert.equal((await app.accounts.journal.verify(await app.accounts.uid(userId))).ok, true);
  });

  test('a journal that went back in time stops numbering', async () => {
    const userId = (await app.accounts.find(person.email)).id;
    const account = await app.accounts.uid(userId);
    await app.accounts.db.run('UPDATE journal_checkpoints SET n = n + 5 WHERE account = ?', [account]);
    assert.equal((await app.accounts.journal.verify(account)).reason, 'rolled back');
    await assert.rejects(app.accounts.journal.numbers(account, 'invoice', '26-27', null), /does not match/);
  });
});
