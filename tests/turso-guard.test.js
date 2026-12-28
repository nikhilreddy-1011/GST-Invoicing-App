// The cloud check's safety rule, tried on local SQLite, which answers the same queries.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { SqliteDatabase } from '../server/db/sqlite.js';
import { MARKER, runInEmptyDatabase } from '../scripts/turso-guard.js';

/** Everything in the database: each definition and each table's rows. */
async function snapshot(db) {
  const objects = await db.all('SELECT type, name, sql FROM sqlite_master ORDER BY type, name');
  const rows = {};
  for (const { type, name } of objects) if (type === 'table') rows[name] = await db.all(`SELECT * FROM "${name}"`);
  return { objects, rows };
}

describe('the cloud check only runs on an empty database', () => {
  let db;
  beforeEach(() => {
    db = new SqliteDatabase(':memory:');
  });
  afterEach(() => db.close());

  const names = async () => (await db.all('SELECT name FROM sqlite_master ORDER BY name')).map((row) => row.name);

  it('accepts an empty one, marks it, and leaves it empty', async () => {
    const outcome = await runInEmptyDatabase(db, async () => {
      assert.deepEqual(await names(), [MARKER]);
      await db.exec('CREATE TABLE things (id INTEGER PRIMARY KEY)');
      return 'ran';
    });
    assert.deepEqual(outcome, { refused: false, result: 'ran' });
    assert.deepEqual(await names(), []);
  });

  for (const [what, setup] of [
    ['a table', "CREATE TABLE invoices (id INTEGER PRIMARY KEY, note TEXT); INSERT INTO invoices VALUES (1, 'real')"],
    ['a view', 'CREATE VIEW invoice_balances AS SELECT 1 AS balance'],
    ['only an old marker', `CREATE TABLE ${MARKER} (id INTEGER PRIMARY KEY); CREATE TABLE customers (name TEXT)`],
    ['a name that only looks internal', 'CREATE TABLE sqliteX (id INTEGER)'],
  ]) {
    it(`refuses a database with ${what} and changes nothing`, async () => {
      await db.exec(setup);
      const before = await snapshot(db);
      let ran = false;
      const outcome = await runInEmptyDatabase(db, () => (ran = true));
      assert.equal(outcome.refused, true);
      assert.equal(ran, false);
      assert.deepEqual(await snapshot(db), before);
    });
  }

  it('cleans up after a check that fails, and drops only what the check makes', async () => {
    await assert.rejects(
      runInEmptyDatabase(db, async () => {
        await db.exec('CREATE TABLE things (id INTEGER); CREATE TABLE someone_else (id INTEGER); CREATE VIEW their_view AS SELECT 1');
        throw new Error('check failed');
      }),
      /check failed/,
    );
    assert.deepEqual(await names(), ['someone_else', 'their_view']);
  });
});
