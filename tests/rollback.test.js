// scripts/rollback-book.js on local files that stand in for Turso. "Upgraded" is imitated by a
// version number one higher than this release knows, which is what the older release would see.
import { afterEach, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { rollBackBook } from '../scripts/rollback-book.js';
import { Accounts } from '../server/accounts.js';
import { sealBackup } from '../server/backup/container.js';
import { listSets, makeSet, readBackup } from '../server/backup/sets.js';
import { registerSlot } from '../server/books/register.js';
import { BOOK_VERSION } from '../server/store.js';
import { database, fakeCloud } from './pool-helpers.js';

const key = Buffer.alloc(32, 7);
const child = fileURLToPath(new URL('./rollback-child.js', import.meta.url));

let cloud;
let dir;
let temp;
let accounts;
let asha;
let ravi;
let file;
let logged;

const open = () => Accounts.open(dir, { turso: cloud.settings(), recovery: { key } });
const addSlot = (name) => registerSlot(accounts.pool, cloud.connect, database('central').url, { name, ...database(name) });
const item = (db, name) => db.run("INSERT INTO items (name, kind, hsn_sac, unit, price_paise, rate_bp) VALUES (?, 'goods', '8471', 'NOS', 10000, 1800)", [name]);

async function account(username) {
  const { userId } = await accounts.create({ username, email: `${username}@example.com`, passwordHash: 'x' });
  await item((await accounts.book(userId)).db, `${username}: in the backup`);
  return userId;
}

/** Open a stand-in database file directly. */
function outside(name, work) {
  const db = new Database(path.join(cloud.dir, `${name}.db`));
  try {
    return work(db);
  } finally {
    db.close();
  }
}

/** Everything in a book, except the lease and the counter of writes. */
const contents = (name) =>
  outside(name, (db) =>
    Object.fromEntries(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT IN ('maintenance', 'data_generation') ORDER BY name")
        .pluck()
        .all()
        .map((table) => [table, db.prepare(`SELECT * FROM "${table}"`).all()]),
    ),
  );
const items = (name) => outside(name, (db) => db.prepare('SELECT name FROM items ORDER BY id').pluck().all());

const central = () => accounts.db;
const slots = () => central().all('SELECT name, state, role, user_id, claim FROM book_slots ORDER BY id');
const records = () => central().all('SELECT user_id, state FROM restores');
const setAside = () => central().all('SELECT b.name, q.reason FROM quarantined_slots q JOIN book_slots b ON b.id = q.slot_id');
const inUse = async (userId) => (await accounts.pool.activeSlot(userId)).name;
const slotId = async (name) => (await central().get('SELECT id FROM book_slots WHERE name = ?', [name])).id;
const rollBack = (changes = {}) => rollBackBook(accounts, { userId: asha, key, file, tempRoot: temp, log: (line) => logged.push(line), ...changes });
const endLease = (name) => outside(name, (db) => db.exec('UPDATE maintenance SET expires_at = 0'));
const leases = (name) => outside(name, (db) => db.prepare('SELECT COUNT(*) FROM maintenance WHERE expires_at > unixepoch()').pluck().get());

/** Change what the spare database answers while the backup is loaded into it. */
function onSpare(wrap) {
  const connectTo = accounts.remote.connectTo.bind(accounts.remote);
  accounts.remote.connectTo = async (slot) => {
    const db = await connectTo(slot);
    if (slot.role === 'spare' && slot.prepared === 0) wrap(db);
    return db;
  };
  return () => (accounts.remote.connectTo = connectTo);
}
const before = (db, method, matches, work) => {
  const real = db[method].bind(db);
  db[method] = async (sql, ...args) => {
    if (!matches.test(sql)) return real(sql, ...args);
    return work(() => real(sql, ...args));
  };
};

beforeEach(async () => {
  cloud = fakeCloud();
  dir = mkdtempSync(path.join(tmpdir(), 'gst-rb-'));
  temp = mkdtempSync(path.join(dir, 'temp-'));
  logged = [];
  accounts = await open();
  // In this order: asha gets book1 and ravi book2. book3 and book4 stay free.
  for (const name of ['book1', 'book2']) await addSlot(name);
  asha = await account('asha');
  ravi = await account('ravi');
  for (const name of ['book3', 'book4']) await addSlot(name);
  await makeSet(accounts, { key, dir: path.join(dir, 'sets') });
  file = path.join(dir, 'sets', listSets(path.join(dir, 'sets'))[0], `book-${await accounts.uid(asha)}.gstbk`);
  await item((await accounts.book(asha)).db, 'asha: after the upgrade');
  await accounts.close();
  outside('book1', (db) => db.exec('UPDATE _schema_version SET version = version + 1'));
  accounts = await open();
});

afterEach(async () => {
  await accounts.close();
  cloud.cleanUp();
  rmSync(dir, { recursive: true, force: true });
});

/** The upgraded database is still the one in use, unchanged, and nothing is left behind. */
async function untouched(upgraded, { spareSetAside = false } = {}) {
  assert.equal(await inUse(asha), 'book1');
  assert.deepEqual(contents('book1'), upgraded);
  assert.deepEqual(await records(), []);
  assert.equal(leases('book1'), 0);
  assert.deepEqual(readdirSync(temp), []);
  assert.deepEqual(await central().all("SELECT name FROM book_slots WHERE role = 'spare'"), []);
  assert.deepEqual((await setAside()).map((row) => row.name), spareSetAside ? ['book3'] : []);
}

describe('A successful rollback', () => {
  test('switches to the backup, keeps the upgraded database and the file, and leaves no record', async () => {
    const [upgraded, other, bytes] = [contents('book1'), contents('book2'), readFileSync(file)];
    const result = await rollBack();
    assert.deepEqual([result.kept, result.inUse], ['book1', 'book3']);
    assert.equal(await inUse(asha), 'book3');
    assert.deepEqual(items('book3'), ['asha: in the backup']);
    assert.deepEqual(contents('book1'), upgraded);
    assert.deepEqual(await records(), []);
    assert.deepEqual((await setAside()).map((row) => row.name), ['book1']);
    assert.ok(readFileSync(file).equals(bytes));
    assert.deepEqual(readdirSync(temp), []);
    assert.equal(await inUse(ravi), 'book2');
    assert.deepEqual(contents('book2'), other);
  });

  test('refuses writes to the database it set aside, for as long as the lease lasts', async () => {
    await rollBack();
    assert.throws(() => outside('book1', (db) => db.exec('DELETE FROM items')), /maintenance in progress/);
    await item((await accounts.book(asha)).db, 'asha: after the rollback');
  });

  test('stops a running app from writing while the backup loads', async () => {
    let refused;
    onSpare((db) =>
      before(db, 'run', /^INSERT INTO "items"/, (go) => {
        try {
          outside('book1', (raw) => raw.exec("UPDATE items SET name = 'changed'"));
        } catch (error) {
          refused = error.message;
        }
        return go();
      }),
    );
    await rollBack();
    assert.match(refused, /maintenance in progress/);
  });

  test('leaves out number series that this release has no documents for', async () => {
    outside('book1', (db) => {
      db.pragma('ignore_check_constraints = ON');
      db.exec("DELETE FROM maintenance; INSERT INTO recovery_series (document, prefix) VALUES ('invoice', 'R-01'), ('something_newer', 'Z-01')");
    });
    await rollBack();
    assert.deepEqual(outside('book3', (db) => db.prepare('SELECT document FROM recovery_series').pluck().all()), ['invoice']);
  });
});

describe('A file that must not be used', () => {
  const refused = async (changes, message) => {
    const [upgraded, all] = [contents('book1'), await slots()];
    await assert.rejects(rollBack(changes), message);
    await untouched(upgraded);
    assert.deepEqual(await slots(), all);
  };

  test('is not a backup, or was altered', async () => {
    const bad = path.join(dir, 'bad.gstbk');
    writeFileSync(bad, 'not a backup');
    await refused({ file: bad }, /not a backup/);
    const bytes = readFileSync(file);
    bytes[bytes.length - 1] ^= 1;
    writeFileSync(bad, bytes);
    await refused({ file: bad }, /damaged/);
    writeFileSync(bad, sealBackup(key, { scope: 'book', account: await accounts.uid(asha) }, Buffer.from('nothing')));
    await refused({ file: bad }, /not a backup/);
  });

  test('belongs to another account', async () => {
    const other = path.join(path.dirname(file), `book-${await accounts.uid(ravi)}.gstbk`);
    await refused({ file: other }, /not a backup of that account/);
  });

  test('was made after the upgrade', async () => {
    const { content } = readBackup(key, file);
    const newer = path.join(dir, 'newer.db');
    writeFileSync(newer, content);
    const db = new Database(newer);
    db.pragma(`user_version = ${BOOK_VERSION + 1}`);
    db.close();
    const sealed = path.join(dir, 'newer.gstbk');
    writeFileSync(sealed, sealBackup(key, { scope: 'book', account: await accounts.uid(asha) }, readFileSync(newer)));
    await refused({ file: sealed }, /newer version/);
  });
});

describe('A failure before the switch', () => {
  const failsWith = async (wrap, message, options) => {
    const [upgraded, other] = [contents('book1'), contents('book2')];
    const restore = onSpare(wrap);
    await assert.rejects(rollBack(), message);
    restore();
    await untouched(upgraded, options);
    assert.deepEqual(contents('book2'), other);
  };
  const spareIsEmpty = () => assert.equal(outside('book3', (db) => db.prepare('SELECT COUNT(*) FROM sqlite_master').pluck().get()), 0);

  test('while loading empties the spare, and a second run succeeds', async () => {
    await failsWith(
      (db) =>
        before(db, 'run', /^INSERT INTO "items"/, () => {
          throw new Error('the network failed');
        }),
      /network failed/,
    );
    spareIsEmpty();
    assert.equal((await rollBack()).inUse, 'book3');
  });

  test('in the row counts', async () => {
    await failsWith((db) => before(db, 'get', /^SELECT COUNT\(\*\) AS n FROM "items"/, async () => ({ n: 99 })), /not complete/);
    spareIsEmpty();
  });

  test('in the foreign keys', async () => {
    await failsWith((db) => before(db, 'all', /foreign_key_check/, async () => [{ table: 'invoices' }]), /not consistent/);
    spareIsEmpty();
  });

  test('because the spare is not empty: it is set aside and never wiped', async () => {
    outside('book3', (db) => db.exec("CREATE TABLE someone_else (x); INSERT INTO someone_else VALUES ('keep me')"));
    await failsWith(() => {}, /could not be opened safely/, { spareSetAside: true });
    assert.equal(outside('book3', (db) => db.prepare('SELECT x FROM someone_else').pluck().get()), 'keep me');
  });

  test('because the database in use has another owner: nothing is touched', async () => {
    outside('book1', (db) => db.exec("UPDATE _owner SET claim = 'someone else'"));
    const [upgraded, all] = [contents('book1'), await slots()];
    await assert.rejects(rollBack(), /could not be opened safely/);
    await untouched(upgraded);
    assert.deepEqual(await slots(), all);
  });

  test('because no spare database is free', async () => {
    await central().run("DELETE FROM book_slots WHERE name IN ('book3', 'book4')");
    const upgraded = contents('book1');
    await assert.rejects(rollBack(), /all places are taken/);
    await untouched(upgraded);
  });

  test('in the switch transaction: neither half of it is saved', async () => {
    await central().exec("CREATE TRIGGER stop BEFORE UPDATE OF role ON book_slots WHEN NEW.role = 'active' BEGIN SELECT RAISE(ABORT, 'no switch'); END");
    await failsWith(() => {}, /no switch/);
    spareIsEmpty();
    assert.equal((await central().get('SELECT role FROM book_slots WHERE name = ?', ['book1'])).role, 'active');
  });

  test('because a running app tidied the unfinished copy away', async () => {
    const running = await open();
    try {
      await failsWith(
        (db) =>
          before(db, 'run', /^INSERT INTO "items"/, async (go) => {
            const result = await go();
            await running.remote.tidyRestores();
            return result;
          }),
        /./,
      );
    } finally {
      await running.close();
    }
  });
});

describe('An interrupted rollback', () => {
  const interrupt = (moment) => {
    const run = spawnSync(process.execPath, [child, cloud.dir, dir, String(asha), file, moment], { encoding: 'utf8' });
    assert.equal(run.status, 9, run.stderr);
  };

  test('while loading leaves the upgraded database in use, and can be run again once the lease ends', async () => {
    const upgraded = contents('book1');
    interrupt('loading');
    assert.equal(await inUse(asha), 'book1');
    assert.deepEqual((await records()).map((row) => row.state), ['loading']);
    assert.deepEqual(contents('book1'), upgraded);
    await assert.rejects(rollBack(), /wait 10 minutes/);
    endLease('book1');
    const result = await rollBack();
    assert.equal(result.inUse, 'book3');
    assert.match(logged.join(), /unfinished copy of an earlier run/);
    assert.deepEqual(items('book3'), ['asha: in the backup']);
    assert.deepEqual(contents('book1'), upgraded);
    assert.deepEqual(await records(), []);
    assert.equal((await slots()).find((slot) => slot.name === 'book4').state, 'free');
  });

  test('after the switch is reported as done by the next run', async () => {
    const upgraded = contents('book1');
    interrupt('switched');
    assert.equal(await inUse(asha), 'book3');
    assert.deepEqual((await records()).map((row) => row.state), ['switched']);
    const result = await rollBack();
    assert.deepEqual([result.alreadyDone, result.kept, result.inUse], [true, 'book1', 'book3']);
    assert.deepEqual(await records(), []);
    assert.deepEqual(contents('book1'), upgraded);
    await assert.rejects(rollBack(), /can open/);
  });

  test('that left a copy which is no longer proved ours sets it aside', async () => {
    interrupt('loading');
    endLease('book1');
    outside('book3', (db) => db.exec("DELETE FROM maintenance; UPDATE _owner SET claim = 'someone else'"));
    const found = contents('book3');
    assert.equal((await rollBack()).inUse, 'book4');
    assert.deepEqual(contents('book3'), found);
    assert.deepEqual((await setAside()).map((row) => row.name).sort(), ['book1', 'book3']);
  });
});

describe('A failure after the switch, or an unknown outcome', () => {
  const loseReply = (after = () => {}) => {
    const real = accounts.db.transaction.bind(accounts.db);
    let lost = false;
    accounts.db.transaction = async (work, ...rest) => {
      let switching = false;
      const result = await real(
        (tx) => {
          switching = String(work).includes('kept by a rollback');
          return work(tx);
        },
        ...rest,
      );
      if (!switching || lost) return result;
      lost = true;
      after();
      throw new Error('the reply was lost');
    };
  };

  test('a lost reply is recognised as success, and the new database is not removed', async () => {
    loseReply();
    assert.equal((await rollBack()).inUse, 'book3');
    assert.deepEqual(items('book3'), ['asha: in the backup']);
    assert.deepEqual(await records(), []);
  });

  test('when the central database cannot be asked, nothing is removed and the next run finds it done', async () => {
    const real = accounts.pool.activeSlot.bind(accounts.pool);
    loseReply(() => {
      accounts.pool.activeSlot = async () => {
        throw new Error('unreachable');
      };
    });
    await assert.rejects(rollBack(), /not known whether the switch happened/);
    accounts.pool.activeSlot = real;
    assert.deepEqual(items('book3'), ['asha: in the backup']);
    assert.equal(leases('book1'), 1);
    assert.equal((await rollBack()).alreadyDone, true);
  });

  test('a record that cannot be removed does not turn success into failure', async () => {
    await central().exec("CREATE TRIGGER keep BEFORE DELETE ON restores BEGIN SELECT RAISE(ABORT, 'kept'); END");
    assert.equal((await rollBack()).inUse, 'book3');
    assert.deepEqual((await records()).map((row) => row.state), ['switched']);
    await central().exec('DROP TRIGGER keep');
    assert.equal((await rollBack()).alreadyDone, true);
    assert.deepEqual(await records(), []);
  });
});

describe('Records that are not from an unfinished rollback', () => {
  const leftAlone = async (prepare) => {
    await prepare();
    const [upgraded, all, record] = [contents('book1'), await slots(), await records()];
    await assert.rejects(rollBack(), /replaced database from an earlier restore/);
    assert.deepEqual(contents('book1'), upgraded);
    assert.deepEqual(await slots(), all);
    assert.deepEqual(await records(), record);
  };

  test('a database kept by an ordinary restore', async () => {
    await leftAlone(async () => {
      const spare = await accounts.pool.assignSpare(asha);
      await central().run("INSERT INTO restores (user_id, new_slot, old_slot, state) VALUES (?, ?, ?, 'switched')", [asha, await slotId('book1'), spare]);
    });
  });

  test('a spare with no record, and a record that names another database', async () => {
    await leftAlone(() => accounts.pool.assignSpare(asha));
    await leftAlone(async () => {
      await central().run("INSERT INTO restores (user_id, new_slot, old_slot, state) VALUES (?, ?, ?, 'loading')", [asha, 999, await slotId('book1')]);
    });
  });
});
