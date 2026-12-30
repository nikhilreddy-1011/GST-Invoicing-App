// Repeats of payments, writes that must not save themselves, backups that are one moment, and
// the new Cloud check on a local stand-in. Nothing here says anything about Turso Cloud.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { userObjects } from '../server/books/remote.js';
import { snapshotBook } from '../server/backup/snapshot.js';
import { SqliteDatabase } from '../server/db/sqlite.js';
import { TursoDatabase } from '../server/db/turso.js';
import { loadSampleData } from '../scripts/fixtures/sample-book.js';
import { openBook } from '../server/store.js';
import { keyedSender } from '../client/src/requestKeys.js';
import { api } from '../client/src/api.js';
import { runResolveCheck } from '../scripts/turso-resolve-checks.js';
import { database, fakeCloud } from './pool-helpers.js';

let dir;
before(() => (dir = mkdtempSync(path.join(tmpdir(), 'gst-resolve-test-'))));
after(() => rmSync(dir, { recursive: true, force: true }));

test('a single write that must be confirmed is not sent as a self-committing statement', async (t) => {
  const real = globalThis.fetch;
  t.after(() => (globalThis.fetch = real));
  const bodies = [];
  globalThis.fetch = async (request) => {
    bodies.push(await request.clone().text());
    return new Response('', { status: 500 });
  };
  const options = { url: 'libsql://example.test', authToken: 'x', verify: false };
  for (const confirmedWrites of [false, true]) {
    bodies.length = 0;
    const db = await TursoDatabase.open({ ...options, confirmedWrites });
    await assert.rejects(db.run("UPDATE business SET phone = '1'"), { kind: 'network' });
    await db.close();
    const sent = bodies.find((body) => body.includes('UPDATE business'));
    assert.equal(sent.includes('BEGIN IMMEDIATE'), confirmedWrites);
    assert.ok(!sent.includes('COMMIT'));
  }
});

test('a backup holds one moment, even if direct access changes the data while it is read', async () => {
  const file = path.join(dir, 'source.db');
  const db = await openBook(file);
  await loadSampleData(db, '2026-12-28');
  const [leaseDb, intruder] = [new SqliteDatabase(file), new SqliteDatabase(file)];
  const phone = (await db.get('SELECT phone FROM business')).phone;
  const trigger = (await db.get("SELECT sql FROM sqlite_master WHERE name = 'guard_business_update'")).sql;
  const out = path.join(dir, 'copy.db');
  await snapshotBook(db, out, {
    leaseDb,
    beforeCopy: async () => {
      await intruder.exec('DROP TRIGGER guard_business_update');
      await intruder.run("UPDATE business SET phone = '9999999999'");
      await intruder.exec(trigger);
    },
  });
  const copy = new SqliteDatabase(out, { wal: false });
  assert.equal((await copy.get('SELECT phone FROM business')).phone, phone);
  assert.equal((await db.get('SELECT phone FROM business')).phone, '9999999999', 'the change did happen');
  assert.equal((await db.get('SELECT COUNT(*) AS n FROM maintenance')).n, 0);
  for (const one of [copy, db, leaseDb, intruder]) await one.close();
});

test('the screen reuses the key until the server confirms, also in a reopened dialog', async () => {
  const used = [];
  const lost = async (key) => {
    used.push(key);
    throw Object.assign(new Error('lost'), { status: 0 });
  };
  const form = { invoiceId: 1, amountPaise: 100 };
  await assert.rejects(keyedSender('payment:1')(form, lost));
  const reopened = keyedSender('payment:1');
  await assert.rejects(reopened(form, lost));
  assert.equal(used[1], used[0]);
  await reopened(form, async (key) => used.push(key));
  assert.equal(used[2], used[0]);
  await reopened(form, async (key) => used.push(key));
  assert.notEqual(used[3], used[0], 'a second payment after a confirmed one is a new payment');
});

test('a busy answer is sent again with the same key, a few times, and only with a key', async (t) => {
  const real = globalThis.fetch;
  t.after(() => (globalThis.fetch = real));
  t.mock.method(globalThis, 'setTimeout', (work) => queueMicrotask(work));
  const keys = [];
  let busy = 2;
  globalThis.fetch = async (url, options) => {
    keys.push(options.headers['X-Request-Key']);
    return busy-- > 0 ? Response.json({ message: 'Nothing was saved.', retryAfterSeconds: 5 }, { status: 503 }) : Response.json({ ok: true }, { status: 201 });
  };
  assert.deepEqual(await api.post('/payments', {}, 'k'.repeat(32)), { ok: true });
  assert.deepEqual(keys, Array(3).fill('k'.repeat(32)));
  [keys.length, busy] = [0, 9];
  await assert.rejects(api.post('/payments', {}, 'k'.repeat(32)), { status: 503 });
  assert.equal(keys.length, 4);
  [keys.length, busy] = [0, 9];
  await assert.rejects(api.post('/payments', {}), { status: 503 });
  assert.equal(keys.length, 1);
});

test('the new Cloud check runs on a stand-in, leaves it empty and refuses a used database', { timeout: 120_000 }, async () => {
  const cloud = fakeCloud();
  const target = { url: database('book').url, authToken: database('book').token };
  const open = async (options) => {
    const db = await cloud.connect(options);
    if (!(await userObjects(db)).length) await db.exec('PRAGMA user_version = 0');
    return db;
  };
  try {
    const options = { database: target, open, net: { canFail: false }, dir, settleMs: 0, readSeconds: 0.1 };
    const outcome = await runResolveCheck(options);
    assert.deepEqual(
      outcome.results.filter((result) => result.status === 'FAIL'),
      [],
    );
    assert.equal(outcome.cleaned, true);
    assert.deepEqual(await cloud.look(database('book'), userObjects), []);
    await cloud.look(database('book'), (db) => db.exec('CREATE TABLE someone_elses (x)'));
    assert.equal((await runResolveCheck(options)).refused, true);
  } finally {
    cloud.cleanUp();
  }
});
