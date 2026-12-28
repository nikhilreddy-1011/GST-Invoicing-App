// The Phase 7.0 feasibility check, run against local files. This proves the check itself and its
// safety rules. It says nothing about how Turso Cloud behaves.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { SqliteDatabase } from '../server/db/sqlite.js';
import { userObjects } from '../server/books/remote.js';
import { runFeasibility } from '../scripts/turso-feasibility-checks.js';
import { recoveryPrefix } from '../scripts/turso-feasibility-lib.js';

const dirs = [];
function standIn() {
  const dir = mkdtempSync(path.join(tmpdir(), 'gst-feas-test-'));
  dirs.push(dir);
  const file = (url) => path.join(dir, `${new URL(url).hostname}.db`);
  const connect = async ({ url }) => {
    const db = new SqliteDatabase(file(url));
    // Answer "busy" at once. Waiting would block the very writer that holds the lock.
    await db.exec('PRAGMA busy_timeout = 0');
    return db;
  };
  const databases = Object.fromEntries(['central', 'book', 'journal'].map((name) => [name, { url: `libsql://${name}.test`, token: `token-of-${name}` }]));
  const options = { connect, databases, childEnv: ({ url }) => ({ FEAS_FILE: file(url) }), invoices: 600, pageSizes: [200], holdMs: 200 };
  const look = async (name, work) => {
    const db = await connect(databases[name]);
    try {
      return await work(db);
    } finally {
      await db.close();
    }
  };
  return { options, look };
}

after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true, maxRetries: 5 })));

describe('Feasibility check', () => {
  it('runs through without a failed check and leaves all three databases empty', async () => {
    const { options, look } = standIn();
    const outcome = await runFeasibility(options);
    assert.deepEqual(
      outcome.results.filter((result) => result.status === 'FAIL'),
      [],
    );
    assert.ok(outcome.results.length > 40);
    for (const name of ['central', 'book', 'journal']) assert.deepEqual(await look(name, userObjects), []);
  });

  it('changes nothing when a database is not empty', async () => {
    const { options, look } = standIn();
    await look('journal', (db) => db.exec('CREATE TABLE real_data (id INTEGER PRIMARY KEY)'));
    assert.deepEqual(await runFeasibility(options), { refused: true, which: 'journal' });
    for (const name of ['central', 'book']) assert.deepEqual(await look(name, userObjects), []);
  });

  it('refuses to use one database twice', async () => {
    const { options } = standIn();
    await assert.rejects(runFeasibility({ ...options, databases: { ...options.databases, journal: options.databases.book } }), /Three different/);
  });

  it('leaves a database alone if something it did not make appears', async () => {
    const { options, look } = standIn();
    let added = false;
    const log = (line) => {
      if (added || !line.includes('generation triggers on every table')) return;
      added = true;
      const db = new SqliteDatabase(options.childEnv(options.databases.central).FEAS_FILE);
      db.run('CREATE TABLE someone_else (id INTEGER PRIMARY KEY)').then(() => db.close());
    };
    const outcome = await runFeasibility({ ...options, log });
    assert.ok(outcome.results.some((result) => result.status === 'FAIL' && result.name === 'cleanup of the central database'));
    assert.ok((await look('central', userObjects)).some((object) => object.name === 'someone_else'));
  });

  it('builds recovery prefixes that fit a GST number', () => {
    assert.equal(recoveryPrefix('invoice', '2026-12-28'), 'R-A1');
    assert.equal(recoveryPrefix('credit_note', '2026-01-01'), 'C-00');
    assert.ok(`${recoveryPrefix('quotation', '2029-07-19')}/29-30/99999`.length <= 16);
    assert.throws(() => recoveryPrefix('invoice', '2029-08-01'), RangeError);
  });
});
