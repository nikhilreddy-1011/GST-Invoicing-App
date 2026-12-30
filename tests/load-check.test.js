// What made the first Cloud load check fail, and the check itself on local stand-ins.
// Nothing here says anything about Turso Cloud.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { userObjects } from '../server/books/remote.js';
import { Database } from '../server/db/database.js';
import { TursoDatabase } from '../server/db/turso.js';
import { loadSampleData } from '../scripts/fixtures/sample-book.js';
import { openBook } from '../server/store.js';
import { runLoadCheck } from '../scripts/turso-load-checks.js';
import { inspectLoadDatabase, removeLoadDatabase } from '../scripts/turso-load-ownership.js';
import { database, fakeCloud } from './pool-helpers.js';

/** A driver that only records what it was asked to do. */
function recording(writeLimit) {
  const sent = [];
  return {
    sent,
    kind: 'turso',
    writeLimit,
    async begin(mode) {
      sent.push(mode);
      return { kind: 'turso', query: async () => [], commit: async () => {}, rollback: async () => {}, release: () => {} };
    },
    close() {},
  };
}

/** A transaction that stays open until `end()`. */
function held(db) {
  let end;
  const gate = new Promise((resolve) => (end = resolve));
  return { done: db.transaction(() => gate), end };
}

test('a write that would wait too long is refused and never sent', async () => {
  const driver = recording({ waiting: 5, waitMs: 30 });
  const db = new Database(driver);
  const first = held(db);
  await assert.rejects(
    db.transaction(async () => 'saved'),
    { status: 503, kind: 'busy', retryAfterSeconds: 5 },
  );
  first.end();
  await first.done;
  assert.equal(await db.transaction(async () => 'next'), 'next');
  assert.deepEqual(driver.sent, ['write', 'write'], 'the refused write never reached the database');
});

test('the queue of writes has a limit, and reads are not refused', async () => {
  const db = new Database(recording({ waiting: 1, waitMs: 5000 }));
  const first = held(db);
  const second = db.transaction(async () => 'second');
  await assert.rejects(
    db.transaction(async () => 'third'),
    { kind: 'busy' },
  );
  const read = db.read(async () => 'read');
  first.end();
  assert.deepEqual(await Promise.all([first.done, second, read]), [undefined, 'second', 'read']);
  assert.equal(await db.transaction(async () => 'free again'), 'free again');
});

test('a request for the write lock is given longer than other requests', async (t) => {
  const real = globalThis.fetch;
  t.after(() => (globalThis.fetch = real));
  const timeouts = [];
  const realTimeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, 'timeout', (ms) => (timeouts.push(ms), realTimeout.call(AbortSignal, 1000)));
  globalThis.fetch = async () => new Response('', { status: 500 });
  const db = await TursoDatabase.open({ url: 'libsql://example.test', authToken: 'x', verify: false });
  await assert.rejects(db.get('SELECT 1'));
  const plain = Math.max(...timeouts);
  timeouts.length = 0;
  await assert.rejects(db.transaction((tx) => tx.get('SELECT 1')));
  await db.close();
  assert.equal(plain, 15_000);
  assert.ok(timeouts.includes(45_000), `saw ${timeouts}`);
});

const TODAY = '2026-12-28';
async function leftOver() {
  const db = await openBook(':memory:');
  await loadSampleData(db, TODAY);
  await db.exec(`CREATE TABLE load_marker (run TEXT NOT NULL) STRICT; INSERT INTO load_marker VALUES ('${'a'.repeat(32)}')`);
  return db;
}

test('looking at a left-over database changes nothing, and only a proven one is removed', async () => {
  const db = await leftOver();
  await db.exec('DROP TRIGGER guard_business_update');
  const changes = async () => (await db.get('SELECT total_changes() AS n')).n;
  const before = await changes();
  const report = await inspectLoadDatabase(db, TODAY);
  assert.equal(await changes(), before);
  assert.equal(report.provable, true, report.reasons.join('; '));
  assert.deepEqual(report.missing, ['trigger guard_business_update']);
  assert.equal((await removeLoadDatabase(db, { run: 'b'.repeat(32), today: TODAY })).removed, false, 'another run');
  assert.equal((await removeLoadDatabase(db, { run: report.run, today: TODAY })).removed, true);
  assert.deepEqual(await userObjects(db), []);
  await db.close();
});

test('a database with anything the check did not make is left alone', async () => {
  for (const change of ['CREATE TABLE mine (x)', "UPDATE customers SET name = 'A real customer' WHERE id = 1", 'DROP TABLE load_marker']) {
    const db = await leftOver();
    await db.exec(change);
    const objects = await userObjects(db);
    const outcome = await removeLoadDatabase(db, { run: 'a'.repeat(32), today: TODAY });
    assert.equal(outcome.removed, false, change);
    assert.equal(outcome.report.provable, false, change);
    assert.deepEqual(await userObjects(db), objects);
    await db.close();
  }
});

test('the whole load check runs on stand-ins, leaves them empty and refuses a used database', { timeout: 200_000 }, async () => {
  const cloud = fakeCloud();
  const databases = Object.fromEntries(['central', 'book', 'journal'].map((name) => [name, { url: database(name).url, authToken: database(name).token }]));
  const open = async (options) => {
    const db = await cloud.connect(options);
    if (!(await userObjects(db)).length) await db.exec('PRAGMA user_version = 0');
    return db;
  };
  const net = { canFail: false, totals: () => ({ requests: 0, rowsRead: 0, rowsWritten: 0 }) };
  try {
    let saved;
    const outcome = await runLoadCheck({ databases, open, net, levels: [2, 3], onResult: (report) => (saved = structuredClone(report)) });
    assert.equal(saved.cleaned, true, 'the saved report agrees with the cleanup results');
    assert.deepEqual(
      outcome.results.filter((result) => result.status === 'FAIL'),
      [],
    );
    assert.equal(outcome.cleaned, true);
    for (const name of Object.keys(databases)) assert.deepEqual(await cloud.look(database(name), userObjects), []);
    await cloud.look(database('book'), (db) => db.exec('CREATE TABLE someone_elses (x)'));
    assert.equal((await runLoadCheck({ databases, open, net, levels: [2] })).refused, 'book');
    assert.deepEqual(
      (await cloud.look(database('book'), userObjects)).map((one) => one.name),
      ['someone_elses'],
    );
  } finally {
    cloud.cleanUp();
  }
});
