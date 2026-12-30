// The login database from version 5 to 6 and from 6 to 7, stopped part way on a file with data in it.
// Failures are injected under Accounts.open, so the steps and SQL that run are the app's own.
import { afterEach, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Accounts } from '../server/accounts.js';
import { SqliteDatabase } from '../server/db/sqlite.js';
import { migrate, readSql, schemaVersion, VERSION_TABLE } from '../server/migrate.js';

// Names relative to server/, as readSql expects.
const FILES = ['./accounts.sql', ...[2, 3, 4, 5, 6, 7].map((n) => `./migrations/accounts-${n}.sql`)];
const SCRIPTS = FILES.map((file) => readSql(file));
/** For stopping at a chosen version, which Accounts.open cannot. Built from the same files. */
const STEPS = Object.fromEntries(SCRIPTS.map((sql, from) => [from, async (tx) => (await tx.exec(sql), from + 1)]));

let work;
let open;
let count;

beforeEach(() => {
  work = mkdtempSync(path.join(tmpdir(), 'gst-accfail-'));
  open = new Set();
  count = 0;
});

// Runs after a failed assertion too. Windows cannot remove a folder with an open database in it.
afterEach(async () => {
  for (const db of open) await db.close();
  rmSync(work, { recursive: true, force: true });
});

const fileIn = (dir) => path.join(dir, 'accounts.db');

function connect(dir) {
  const db = new SqliteDatabase(fileIn(dir), { trustedSchema: true });
  open.add(db);
  return db;
}

async function disconnect(db) {
  open.delete(db);
  await db.close();
}

/** Start the app's login database, which runs the registered steps, and close it again. */
async function startAccounts(dir) {
  const accounts = await Accounts.open(dir);
  await accounts.close();
}

/** Run `body` with a change made to every write transaction on a SQLite file. */
async function withTransaction(wrap, body) {
  const real = SqliteDatabase.prototype.transaction;
  SqliteDatabase.prototype.transaction = function (work, mode) {
    return real.call(this, wrap(work), mode);
  };
  try {
    return await body();
  } finally {
    delete SqliteDatabase.prototype.transaction;
  }
}

const HASH = 'scrypt$not-a-real-hash';

/** At least one row in every table of a version 5 login database. No account here is real. */
const VERSION_5_ROWS = `
  INSERT INTO users (id, username, email, password_hash, recovery_hash, created_at, email_verified_at, uid)
    VALUES (7, 'asha', 'asha@example.com', '${HASH}', 'recovery-hash', '2026-01-02 03:04:05', '2026-01-03', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'),
           (8, 'Ravi', NULL, '${HASH}-2', NULL, '2026-02-02 03:04:05', NULL, 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');
  INSERT INTO sessions (token_hash, user_id, expires_at, created_at, last_seen_at, user_agent) VALUES ('session-hash', 7, 4102444800000, 1, 2, 'browser');
  INSERT INTO attempts (key, count, until) VALUES ('login:asha', 3, 4102444800000);
  INSERT INTO email_codes (id, purpose, email, user_id, payload_json, code_hash, tries, sent_at, expires_at)
    VALUES ('code-1', 'login', 'asha@example.com', 7, '{}', 'code-hash', 1, 1, 4102444800000);
  INSERT INTO password_resets (token_hash, user_id, expires_at) VALUES ('reset-hash', 8, 4102444800000);
  INSERT INTO journal_checkpoints (account, n, mac) VALUES ('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 4, 'mac');
  INSERT INTO deleted_accounts (account, deleted_at) VALUES ('cccccccccccccccccccccccccccccccc', '2026-03-01');
  INSERT INTO quarantined_slots (slot_id, reason) VALUES (3, 'kept by a test');
  INSERT INTO restores (user_id, new_slot, old_slot, state, changed_at) VALUES (7, 2, 1, 'switched', '2026-03-02');
  INSERT INTO recoveries (account, user_id, state, old_slot, new_slot, runner, backup_hash, series, changed_at)
    VALUES ('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 8, 'recovered', 4, 5, 'run', 'hash', 'R', '2026-03-03');
  INSERT INTO lost_databases (slot_id, account, user_id, claim) VALUES (4, 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 8, 'claim');
`;

/** What version 6 added: one account with a name and number, one still with neither. */
const VERSION_6_ROWS = `UPDATE users SET full_name = 'Asha Kulkarni', phone = '+919800000001' WHERE id = 7;`;

/** A folder holding a closed login database at version 5 or 6, with the rows above. */
async function loginDatabase(version, { versionTable = true } = {}) {
  const dir = path.join(work, `${(count += 1)}`);
  mkdirSync(dir);
  const db = connect(dir);
  await migrate(db, STEPS, 5, { copy: false });
  await db.exec(VERSION_5_ROWS);
  if (version === 6) {
    await migrate(db, STEPS, 6, { copy: false });
    await db.exec(VERSION_6_ROWS);
  }
  if (!versionTable) await db.exec(`DROP TABLE ${VERSION_TABLE}`);
  await disconnect(db);
  return dir;
}

/** Everything in the file: the schema text, every row of every table, and SQLite's own number. */
async function snapshot(db) {
  const tables = await db.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name");
  const rows = {};
  for (const { name } of tables) rows[name] = await db.all(`SELECT * FROM "${name}" ORDER BY 1, 2`);
  return {
    schema: await db.all('SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name'),
    rows,
    userVersion: (await db.get('PRAGMA user_version')).user_version,
  };
}

async function read(dir) {
  const db = connect(dir);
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

/** After a failure: the old version, a sound file, and, read through a new connection, nothing changed. */
async function assertUntouched(dir, version, before) {
  const db = connect(dir);
  await assertVersion(db, version);
  await assertHealthy(db);
  await disconnect(db);
  assert.deepEqual(await read(dir), before);
}

/**
 * Start the app, letting the script of the step from `from` run only up to `marker` (all of it when
 * there is none), then meet a real SQLite error inside the migration's own transaction.
 */
async function failStep(dir, from, marker, halfway) {
  const target = SCRIPTS[from];
  let seen;
  const wrap = (work) => (tx) => {
    const exec = tx.exec.bind(tx);
    tx.exec = async (script) => {
      if (script !== target) return exec(script);
      const at = marker ? script.indexOf(marker) : script.length;
      assert.ok(at > 0, `"${marker}" is not in the migration`);
      await exec(script.slice(0, at));
      seen = await halfway.read(tx);
      return exec('SELECT * FROM deliberately_missing_table');
    };
    return work(tx);
  };
  await withTransaction(wrap, () => assert.rejects(Accounts.open(dir), /deliberately_missing_table/));
  assert.deepEqual(seen, halfway.expected, 'the migration really was half done');
}

const added = async (db) => ({
  columns: (await db.all("SELECT name FROM pragma_table_info('users')")).map((row) => row.name).filter((name) => /^(full_name|phone)/.test(name)),
  objects: (await db.all("SELECT name FROM sqlite_master WHERE name IN ('users_phone', 'phone_codes') ORDER BY name")).map((row) => row.name),
});
const half = (columns, objects) => ({ read: added, expected: { columns, objects } });

const V6 = ['full_name', 'phone'];
const V7 = [...V6, 'phone_verified_at', 'phone_verified_by'];
const STOPS = {
  5: [
    ['after full_name is added', 'ALTER TABLE users ADD COLUMN phone', half(['full_name'], [])],
    ['after phone is added, before its index', 'CREATE UNIQUE INDEX users_phone', half(V6, [])],
    ['after full_name, phone and the unique phone index', null, half(V6, ['users_phone'])],
  ],
  6: [
    ['after phone_verified_at is added', 'ALTER TABLE users ADD COLUMN phone_verified_by', half(V7.slice(0, 3), ['users_phone'])],
    ['after phone_verified_by is added', 'CREATE TABLE phone_codes', half(V7, ['users_phone'])],
    ['after phone_codes is created', null, half(V7, ['phone_codes', 'users_phone'])],
  ],
};

/** The upgrade itself: the version, the structure of an upgrade that never failed, and every old value. */
async function assertRetry(dir, from, before) {
  const to = from + 1;
  const reference = connect(await loginDatabase(from));
  await migrate(reference, STEPS, to);
  const expected = await snapshot(reference);
  await disconnect(reference);

  const db = connect(dir);
  await migrate(db, STEPS, to);
  await assertVersion(db, to);
  await assertHealthy(db);
  const after = await snapshot(db);
  await disconnect(db);
  assert.deepEqual(after.schema, expected.schema);
  for (const [table, rows] of Object.entries(before.rows)) {
    if (table === VERSION_TABLE) continue;
    // Only the columns that existed before: an upgrade may add more.
    const old = after.rows[table].map((row, i) => Object.fromEntries(Object.keys(rows[i] ?? row).map((key) => [key, row[key]])));
    assert.deepEqual(old, rows, `rows of ${table}`);
  }
  return after;
}

async function assertNewInVersion6(dir, after) {
  assert.deepEqual(after.rows.users.map((user) => [user.full_name, user.phone]), [[null, null], [null, null]]);
  const db = connect(dir);
  // Two accounts with no number are there already, and a third is allowed.
  await db.run("INSERT INTO users (id, username, password_hash) VALUES (9, 'third', 'h')");
  await db.run("UPDATE users SET phone = '+919800000009' WHERE id = 7");
  await assert.rejects(db.run("UPDATE users SET phone = '+919800000009' WHERE id = 8"), /UNIQUE constraint failed: users.phone/);
  await disconnect(db);
}

async function assertNewInVersion7(dir, after) {
  assert.deepEqual(
    after.rows.users.map((user) => [user.full_name, user.phone, user.phone_verified_at, user.phone_verified_by]),
    [['Asha Kulkarni', '+919800000001', null, null], [null, null, null, null]],
  );
  assert.deepEqual(after.rows.phone_codes, []);

  const db = connect(dir);
  const insert = (id, phone, userId) =>
    db.run("INSERT INTO phone_codes (id, purpose, phone, user_id, owner, sent_at, expires_at) VALUES (?, 'phone', ?, ?, 'o', 1, 2)", [id, phone, userId]);
  await insert('p1', '+919800000001', 7);
  await assert.rejects(insert('p1', '+919800000002', 7), /UNIQUE constraint failed: phone_codes.id/);
  await assert.rejects(insert('p2', '+919800000001', 8), /UNIQUE constraint failed: phone_codes.phone/);
  await assert.rejects(insert('p3', '+919800000003', 999), /FOREIGN KEY constraint failed/);
  await db.run('DELETE FROM users WHERE id = 7');
  assert.equal((await db.get('SELECT COUNT(*) AS n FROM phone_codes')).n, 0);
  await disconnect(db);
}

for (const from of [5, 6]) {
  const to = from + 1;
  const assertNew = from === 5 ? assertNewInVersion6 : assertNewInVersion7;

  describe(`the login database from version ${from} to ${to}`, () => {
    test(`starts from a version ${from} file with a row in every table`, async () => {
      const found = await read(await loginDatabase(from));
      assert.equal(found.userVersion, from);
      for (const [table, rows] of Object.entries(found.rows)) assert.ok(rows.length > 0, `${table} has no test row`);
    });

    for (const [where, marker, halfway] of STOPS[from]) {
      test(`stopped ${where}, changes nothing and can be run again`, async () => {
        const dir = await loginDatabase(from);
        const before = await read(dir);
        await failStep(dir, from, marker, halfway);
        await assertUntouched(dir, from, before);
        await assertNew(dir, await assertRetry(dir, from, before));
      });
    }

    test('stopped after both version numbers are written, takes both back', async () => {
      const dir = await loginDatabase(from);
      const before = await read(dir);
      let reached = 0;
      const wrap = (work) => async (tx) => {
        const result = await work(tx);
        if ((await schemaVersion(tx)).version !== to) return result;
        await assertVersion(tx, to);
        reached += 1;
        throw new Error('stopped before the commit');
      };
      await withTransaction(wrap, () => assert.rejects(Accounts.open(dir), /stopped before the commit/));
      assert.equal(reached, 1);
      await assertUntouched(dir, from, before);
      await assertNew(dir, await assertRetry(dir, from, before));
    });

    test('stopped on a file without the version table, records the old version and can be run again', async () => {
      const dir = await loginDatabase(from, { versionTable: false });
      const before = await read(dir);
      const [, marker, halfway] = STOPS[from].at(-1);
      await failStep(dir, from, marker, halfway);

      // migrate() records the old number in a transaction of its own first. Nothing else may differ.
      const db = connect(dir);
      await assertVersion(db, from);
      await assertHealthy(db);
      await disconnect(db);
      const after = await read(dir);
      assert.deepEqual(after.rows[VERSION_TABLE], [{ id: 1, version: from }]);
      delete after.rows[VERSION_TABLE];
      after.schema = after.schema.filter((entry) => entry.tbl_name !== VERSION_TABLE);
      assert.deepEqual(after, before);
      await assertNew(dir, await assertRetry(dir, from, before));
    });

    test('is finished by the app itself on the next start, with every old value kept', async () => {
      const dir = await loginDatabase(from);
      const before = await read(dir);
      const [, marker, halfway] = STOPS[from][0];
      await failStep(dir, from, marker, halfway);
      await startAccounts(dir);
      await startAccounts(dir);

      const fresh = path.join(work, 'fresh');
      mkdirSync(fresh);
      await startAccounts(fresh);
      const after = await read(dir);
      assert.equal(after.userVersion, 7);
      assert.deepEqual(after.rows[VERSION_TABLE], [{ id: 1, version: 7 }]);
      assert.deepEqual(after.schema, (await read(fresh)).schema);
      for (const [table, rows] of Object.entries(before.rows)) {
        if (table === VERSION_TABLE) continue;
        const old = after.rows[table].map((row, i) => Object.fromEntries(Object.keys(rows[i] ?? row).map((key) => [key, row[key]])));
        assert.deepEqual(old, rows, `rows of ${table}`);
      }
    });
  });
}
