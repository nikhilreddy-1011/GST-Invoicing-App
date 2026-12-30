// A Windows checkout has CRLF in its .sql files and a Linux checkout has LF, and SQLite keeps the
// schema text as written. These tests build one copy of the app of each kind, whatever this checkout
// uses, and move backups between them.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  copyFileSync,
  cpSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import Sqlite from 'better-sqlite3';
import { database, fakeCloud } from './pool-helpers.js';
import { TODAY } from './helpers.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const CHANGED = /changed outside the app/;
const ENDINGS = { linux: '\n', windows: '\r\n' };
const work = mkdtempSync(path.join(tmpdir(), 'gst-eol-'));
const apps = {};

function setEndings(dir, ending) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) setEndings(file, ending);
    else if (/\.(js|sql)$/.test(entry.name)) writeFileSync(file, readFileSync(file, 'utf8').replace(/\r?\n/g, ending));
  }
}

async function checkout(name) {
  const dir = path.join(work, name);
  for (const part of ['server', 'shared', 'scripts', 'package.json']) cpSync(path.join(root, part), path.join(dir, part), { recursive: true });
  for (const part of ['server', 'shared', 'scripts']) setEndings(path.join(dir, part), ENDINGS[name]);
  // A junction on Windows, which needs no administrator rights.
  symlinkSync(path.join(root, 'node_modules'), path.join(dir, 'node_modules'), 'junction');
  const load = (file) => import(pathToFileURL(path.join(dir, file)).href);
  return { load, store: await load('server/store.js') };
}

before(async () => {
  for (const name of Object.keys(ENDINGS)) apps[name] = await checkout(name);
});

after(() => {
  // The link first, so that removing the folder cannot reach the real node_modules.
  for (const name of Object.keys(ENDINGS)) unlinkSync(path.join(work, name, 'node_modules'));
  rmSync(work, { recursive: true, force: true });
});

let count = 0;
const fresh = () => path.join(work, `${(count += 1)}`);

/** Run SQL on a file from outside the app. */
function outside(file, change) {
  const db = new Sqlite(file);
  try {
    return change(db);
  } finally {
    db.close();
  }
}

const schemaText = (file) => outside(file, (db) => db.prepare('SELECT sql FROM sqlite_master WHERE sql IS NOT NULL').pluck().all().join('\n'));

/** A downloaded backup, made by that kind of checkout, with a little data in it. */
async function backupFrom(name) {
  const store = await apps[name].store.Store.open(fresh());
  await store.db.run("INSERT INTO items (name, kind, hsn_sac, unit, price_paise, rate_bp) VALUES ('Two\r\nlines\nand one', 'goods', '8471', 'NOS', 10000, 1800)");
  const file = await store.createBackup();
  await store.close();
  return file;
}

/** A backup from before the upgrade: version 5, without the version table. */
async function oldBackupFrom(name) {
  const { load, store } = apps[name];
  const { SqliteDatabase } = await load('server/db/sqlite.js');
  const { migrate, VERSION_TABLE } = await load('server/migrate.js');
  const file = `${fresh()}.db`;
  const db = new SqliteDatabase(file, { wal: false });
  await migrate(db, store.BOOK_STEPS, 5, { copy: false });
  await db.exec(`DROP TABLE ${VERSION_TABLE}`);
  await db.close();
  return file;
}

const copyOf = (file) => {
  const copy = `${fresh()}.db`;
  copyFileSync(file, copy);
  return copy;
};

/** Replace one trigger with a different text. SQLite rewrites the opening words itself. */
const rewriteTrigger = (file, change) =>
  outside(file, (db) => {
    const { name, sql } = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND sql LIKE '%RAISE(ABORT, ''%' ORDER BY name").get();
    const changed = change(sql);
    assert.notEqual(changed, sql, 'the test change did nothing');
    db.exec(`DROP TRIGGER "${name}"`);
    db.exec(changed);
  });

const TAMPERING = {
  'an added trigger': (file) => outside(file, (db) => db.exec('CREATE TRIGGER extra AFTER INSERT ON items BEGIN SELECT 1; END')),
  'a removed trigger': (file) =>
    outside(file, (db) => db.exec(`DROP TRIGGER "${db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").pluck().get()}"`)),
  'an added column': (file) => outside(file, (db) => db.exec('ALTER TABLE items ADD COLUMN hidden TEXT')),
  'an added table': (file) => outside(file, (db) => db.exec('CREATE TABLE hidden (x TEXT)')),
  'a removed index': (file) =>
    outside(file, (db) => db.exec(`DROP INDEX "${db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL").pluck().get()}"`)),
  'a changed message': (file) => rewriteTrigger(file, (sql) => sql.replace("RAISE(ABORT, '", "RAISE(ABORT, 'x")),
  'a rule that no longer stops anything': (file) => rewriteTrigger(file, (sql) => sql.replace(/RAISE\(ABORT, '(?:[^']|'')*'\)/, '1')),
  'one extra space': (file) => rewriteTrigger(file, (sql) => sql.replace('BEGIN', 'BEGIN ')),
  'a tab instead of a space': (file) => rewriteTrigger(file, (sql) => sql.replace(' ON ', '\tON ')),
  'an extra empty line': (file) => rewriteTrigger(file, (sql) => sql.replace(/(\r?\n)/, '$1$1')),
  'a lone carriage return': (file) => rewriteTrigger(file, (sql) => sql.replace(/\r?\n/, '\r')),
  'a doubled carriage return': (file) => rewriteTrigger(file, (sql) => sql.replace(/\r?\n/, '\r\r\n')),
};

for (const [from, to] of [
  ['linux', 'windows'],
  ['windows', 'linux'],
]) {
  describe(`a ${from} backup on a ${to} checkout`, () => {
    test('the two checkouts really write different schema text', async () => {
      assert.equal(schemaText(await backupFrom(from)).includes('\r\n'), from === 'windows');
      assert.equal(schemaText(await backupFrom(to)).includes('\r\n'), to === 'windows');
    });

    test('is restored, and line endings inside the data are left as they were', async () => {
      const file = await backupFrom(from);
      const store = await apps[to].store.Store.open(fresh());
      await store.restore(file, { today: TODAY });
      assert.equal((await store.db.get('SELECT name FROM items')).name, 'Two\r\nlines\nand one');
      await store.close();
    });

    test('is restored when it is from before the upgrade', async () => {
      const file = await oldBackupFrom(from);
      const store = await apps[to].store.Store.open(fresh());
      await store.restore(file, { today: TODAY });
      assert.equal((await store.db.get('PRAGMA user_version')).user_version, apps[to].store.BOOK_VERSION);
      await store.close();
    });

    for (const [what, tamper] of Object.entries(TAMPERING)) {
      test(`is refused with ${what}`, async () => {
        const file = await backupFrom(from);
        await apps[to].store.checkBackup(copyOf(file));
        tamper(file);
        await assert.rejects(apps[to].store.checkBackup(file), CHANGED);
      });
    }

    test('is refused with a broken reference, a broken value rule or damaged pages', async () => {
      const { checkBackup } = apps[to].store;
      const file = await backupFrom(from);

      const reference = copyOf(file);
      outside(reference, (db) => {
        db.pragma('foreign_keys = OFF');
        db.exec("INSERT INTO invoice_lines (invoice_id, position, description, hsn_sac, unit, qty_milli, price_paise, discount_type, discount_value, rate_bp, gross, discount, taxable, cgst, sgst, igst, total) VALUES (999, 1, 'x', '8471', 'NOS', 1000, 1, 'percent', 0, 0, 1, 0, 1, 0, 0, 0, 1)");
      });
      await assert.rejects(checkBackup(reference), /damaged/);

      const value = copyOf(file);
      outside(value, (db) => {
        db.pragma('ignore_check_constraints = ON');
        db.exec('UPDATE items SET price_paise = -1');
      });
      await assert.rejects(checkBackup(value), /damaged/);

      const bytes = readFileSync(file);
      bytes.fill(0x5a, 4096, 12288);
      const damaged = `${fresh()}.db`;
      writeFileSync(damaged, bytes);
      await assert.rejects(checkBackup(damaged), /damaged|not a backup/);
    });
  });
}

describe('rollback-book.js run from a checkout that has this check', () => {
  const key = Buffer.alloc(32, 7);

  for (const [from, to] of [
    ['linux', 'windows'],
    ['windows', 'linux'],
  ]) {
    test(`puts back a ${from} backup from a ${to} checkout`, async () => {
      const cloud = fakeCloud();
      const dir = fresh();
      const logger = { info() {}, warn() {}, error() {} };
      const open = async (name) => {
        const { Accounts } = await apps[name].load('server/accounts.js');
        const journal = { url: database('journal').url, authToken: database('journal').token };
        return Accounts.open(dir, { turso: { ...cloud.settings(), journal, logger }, recovery: { key } });
      };
      const server = await open(from);
      let operator;
      try {
        const { registerSlot } = await apps[from].load('server/books/register.js');
        for (const name of ['book1', 'book2']) await registerSlot(server.pool, cloud.connect, database('central').url, { name, ...database(name) });
        const { userId } = await server.create({ username: 'asha', email: 'asha@example.com', passwordHash: 'x' });
        const book = await server.book(userId);
        await book.db.run("INSERT INTO items (name, kind, hsn_sac, unit, price_paise, rate_bp) VALUES ('kept', 'goods', '8471', 'NOS', 10000, 1800)");
        const { makeSet, listSets } = await apps[from].load('server/backup/sets.js');
        await makeSet(server, { key, dir: path.join(dir, 'sets') });
        const file = path.join(dir, 'sets', listSets(path.join(dir, 'sets'))[0], `book-${await server.uid(userId)}.gstbk`);
        // Stand-in for the upgrade that is being undone: the database is one version ahead.
        await book.db.run('UPDATE _schema_version SET version = version + 1');
        await server.close();

        const altered = `${fresh()}.gstbk`;
        const bytes = readFileSync(file);
        bytes[bytes.length - 1] ^= 1;
        writeFileSync(altered, bytes);

        operator = await open(to);
        const { rollBackBook } = await apps[to].load('scripts/rollback-book.js');
        await assert.rejects(rollBackBook(operator, { userId, key, file: altered }), /damaged/);
        const result = await rollBackBook(operator, { userId, key, file });
        assert.deepEqual([result.kept, result.inUse], ['book1', 'book2']);
        assert.equal((await (await operator.book(userId)).db.get('SELECT name FROM items')).name, 'kept');
      } finally {
        await operator?.close();
        cloud.cleanUp();
      }
    });
  }
});
