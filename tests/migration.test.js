import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import Sqlite from 'better-sqlite3';
import { Accounts } from '../server/accounts.js';
import { SqliteDatabase } from '../server/db/sqlite.js';
import { migrate, readSql, schemaVersion } from '../server/migrate.js';
import { Store } from '../server/store.js';

describe('database migrations', () => {
  let dir;
  let db;
  const steps = {
    0: async (tx) => (await tx.exec('CREATE TABLE a (v INTEGER)'), 1),
    1: async (tx) => (await tx.exec('CREATE TABLE b (v INTEGER)'), 2),
  };
  const tables = async () => (await db.all("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")).map((row) => row.name);
  const file = () => path.join(dir, 'x.db');
  const copies = (folder = dir) => readdirSync(path.join(folder, 'before-migration'));
  /** A file as version 1.3.0 left it: its number is in user_version and there is no version table. */
  const oldFile = (name, sql, version) => {
    const raw = new Sqlite(name);
    raw.exec(sql);
    raw.pragma(`user_version = ${version}`);
    raw.close();
  };

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'gst-migrate-'));
    db = null;
  });
  afterEach(async () => {
    await db?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('builds an empty database, records the version and does nothing the second time', async () => {
    db = new SqliteDatabase(file());
    await migrate(db, steps, 2);
    await migrate(db, steps, 2);
    assert.deepEqual(await tables(), ['_schema_version', 'a', 'b']);
    assert.deepEqual(await schemaVersion(db), { version: 2, recorded: true });
    assert.equal((await db.get('PRAGMA user_version')).user_version, 2);
    assert.throws(() => copies(), /ENOENT/, 'nothing to keep a copy of');
  });

  it('keeps a copy of an old file before it takes over its number', async () => {
    oldFile(file(), 'CREATE TABLE a (v INTEGER); INSERT INTO a VALUES (7)', 1);
    db = new SqliteDatabase(file());
    await migrate(db, steps, 2);
    assert.deepEqual(await schemaVersion(db), { version: 2, recorded: true });
    assert.equal((await db.get('SELECT v FROM a')).v, 7);
    const [name] = copies();
    const copy = new Sqlite(path.join(dir, 'before-migration', name), { readonly: true });
    assert.equal(copy.pragma('user_version', { simple: true }), 1);
    assert.equal(copy.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table'").get().n, 1);
    copy.close();
  });

  it('undoes a step that stops half way, together with its version number', async () => {
    db = new SqliteDatabase(file());
    const broken = {
      ...steps,
      1: async (tx) => {
        await tx.exec('CREATE TABLE b (v INTEGER)');
        throw new Error('power cut');
      },
    };
    await assert.rejects(migrate(db, broken, 2), /power cut/);
    assert.deepEqual(await tables(), ['_schema_version', 'a']);
    assert.equal((await schemaVersion(db)).version, 1);
    await migrate(db, steps, 2);
    assert.equal((await schemaVersion(db)).version, 2);
  });

  it('refuses a database from a newer app and leaves it alone', async () => {
    oldFile(file(), 'CREATE TABLE z (v INTEGER)', 9);
    db = new SqliteDatabase(file());
    await assert.rejects(migrate(db, steps, 2), /has version 9/);
    assert.deepEqual(await tables(), ['z']);
  });

  it('brings a version 2 book and version 1, 2 and 3 logins up to date', async () => {
    const sql = (name) => readSql(`./${name}`);
    // A book from before version 3: the first schema only.
    const book = path.join(dir, 'old-book');
    mkdirSync(book);
    const items = "INSERT INTO items (name, kind, hsn_sac, unit, price_paise, rate_bp) VALUES ('Pen', 'goods', '9608', 'NOS', 1000, 1800)";
    oldFile(path.join(book, 'gst-invoicing.db'), `${sql('schema.sql')}; ${items}`, 2);
    const store = await Store.open(book);
    assert.equal((await schemaVersion(store.db)).version, 5);
    assert.equal((await store.db.get('SELECT name FROM items')).name, 'Pen');
    assert.equal(copies(book).length, 1);
    await store.close();

    for (const version of [1, 2, 3]) {
      const folder = path.join(dir, `logins-${version}`);
      mkdirSync(folder);
      const parts = [sql('accounts.sql'), sql('migrations/accounts-2.sql'), sql('migrations/accounts-3.sql')];
      oldFile(
        path.join(folder, 'accounts.db'),
        `${parts.slice(0, version).join('\n')}; INSERT INTO users (username, password_hash) VALUES ('kept', 'x')`,
        version,
      );
      const opened = await Accounts.open(folder);
      assert.equal((await schemaVersion(opened.db)).version, 7, `from ${version}`);
      const kept = await opened.find('kept');
      assert.deepEqual([kept.full_name, kept.phone], [null, null], 'nothing is made up');
      assert.equal((await opened.find('kept')).username, 'kept');
      await opened.close();
    }
  });

  it('gives a downloaded backup the same shape as before, without the version table', async () => {
    const store = await Store.open(dir);
    const backup = await store.createBackup();
    const raw = new Sqlite(backup, { readonly: true });
    assert.equal(raw.pragma('user_version', { simple: true }), 5);
    assert.equal(raw.prepare("SELECT 1 FROM sqlite_master WHERE name = '_schema_version'").get(), undefined);
    raw.close();
    await store.restore(backup);
    assert.equal((await schemaVersion(store.db)).recorded, true);
    await store.close();
  });
});
