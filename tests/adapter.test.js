import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { SqliteDatabase } from '../server/db/sqlite.js';
import { namedParameters } from '../server/db/params.js';

const pause = () => new Promise((resolve) => setImmediate(resolve));

describe('the database adapter on SQLite', () => {
  let dir;
  let db;
  const insert = (handle, name) => handle.run('INSERT INTO t (name) VALUES (?)', [name]);
  const names = async () => (await db.all('SELECT name FROM t ORDER BY id')).map((row) => row.name);

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'gst-db-'));
    db = new SqliteDatabase(path.join(dir, 'a.db'));
    await db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, data BLOB); CREATE TABLE child (t_id INTEGER REFERENCES t(id))');
  });
  afterEach(async () => {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('creates, reads, changes and removes rows', async () => {
    const added = await insert(db, 'a');
    assert.deepEqual(added, { changes: 1, lastInsertRowid: 1 });
    assert.equal((await db.run('UPDATE t SET name = ? WHERE id = ?', ['b', 1])).changes, 1);
    assert.equal((await db.get('SELECT name FROM t')).name, 'b');
    assert.equal((await db.run('DELETE FROM t')).changes, 1);
    assert.equal(await db.get('SELECT * FROM t'), undefined);
  });

  it('takes named parameters, ignores extra ones and refuses missing ones', async () => {
    await db.run('INSERT INTO t (name) VALUES (@name)', { name: 'a', unused: 1 });
    assert.equal((await db.get("SELECT name FROM t WHERE name = @name AND '@not' <> 'x:y' -- @comment\n", { name: 'a' })).name, 'a');
    await assert.rejects(db.get('SELECT @missing', {}), /missing is missing/);
    assert.deepEqual(namedParameters("SELECT @a, :b, $c, '@d' /* @e */"), ['a', 'b', 'c']);
  });

  it('refuses undefined and other values it cannot store', async () => {
    await assert.rejects(insert(db, undefined), /undefined/);
    await assert.rejects(db.run('SELECT @x', { x: {} }), /cannot store/);
    await assert.rejects(db.run('SELECT ?', [true]), /cannot store/);
  });

  it('keeps bytes exactly and never pastes values into SQL', async () => {
    const data = Buffer.from([0, 1, 254, 255]);
    await db.run('INSERT INTO t (name, data) VALUES (?, ?)', ["x'); DROP TABLE t; --", data]);
    const row = await db.get('SELECT * FROM t');
    assert.equal(row.name, "x'); DROP TABLE t; --");
    assert.ok(Buffer.isBuffer(row.data));
    assert.deepEqual(row.data, data);
  });

  it('gives errors a code and a kind, and checks foreign keys', async () => {
    await insert(db, 'a');
    await assert.rejects(insert(db, 'a'), { code: 'SQLITE_CONSTRAINT_UNIQUE', kind: 'constraint' });
    await assert.rejects(db.run('INSERT INTO child VALUES (99)'), { code: 'SQLITE_CONSTRAINT_FOREIGNKEY' });
  });

  it('commits a whole transaction or nothing', async () => {
    await db.transaction(async (tx) => {
      await insert(tx, 'a');
      await pause();
      await insert(tx, 'b');
    });
    await assert.rejects(
      db.transaction(async (tx) => {
        await insert(tx, 'c');
        await pause();
        throw new Error('stop');
      }),
      /stop/,
    );
    assert.deepEqual(await names(), ['a', 'b']);
  });

  it('undoes only the nested part when that part fails', async () => {
    await db.transaction(async (tx) => {
      await insert(tx, 'a');
      await tx.transaction(async (inner) => insert(inner, 'b'));
      await assert.rejects(
        tx.transaction(async (inner) => {
          await insert(inner, 'c');
          await inner.transaction(async (deeper) => insert(deeper, 'd'));
          throw new Error('inner');
        }),
        /inner/,
      );
      await insert(tx, 'e');
    });
    assert.deepEqual(await names(), ['a', 'b', 'e']);
    await assert.rejects(
      db.transaction(async (tx) => {
        await tx.transaction(async (inner) => insert(inner, 'f'));
        throw new Error('outer');
      }),
    );
    assert.deepEqual(await names(), ['a', 'b', 'e']);
  });

  it('runs transactions one after another and keeps other work out of them', async () => {
    const order = [];
    const work = (name) =>
      db.transaction(async (tx) => {
        order.push(`start ${name}`);
        await insert(tx, name);
        await pause();
        order.push(`end ${name}`);
      });
    await Promise.all([work('one'), insert(db, 'outside'), work('two')]);
    assert.deepEqual(order, ['start one', 'end one', 'start two', 'end two']);
    assert.deepEqual(await names(), ['one', 'outside', 'two']);
  });

  it('stops a read and a write in two requests from losing an update', async () => {
    await db.exec('CREATE TABLE n (v INTEGER); INSERT INTO n VALUES (0)');
    const add = () =>
      db.transaction(async (tx) => {
        const { v } = await tx.get('SELECT v FROM n');
        await pause();
        await tx.run('UPDATE n SET v = ?', [v + 1]);
      });
    await Promise.all(Array.from({ length: 20 }, add));
    assert.equal((await db.get('SELECT v FROM n')).v, 20);
  });

  it('refuses the database itself inside a transaction, instead of waiting for ever', async () => {
    await assert.rejects(
      db.transaction(async () => insert(db, 'a')),
      /Use the handle/,
    );
    await assert.rejects(
      db.transaction(async (tx) => tx.transaction(async () => insert(tx, 'a'))),
      /nested transaction is running/,
    );
    await insert(db, 'still works');
    assert.deepEqual(await names(), ['still works']);
  });

  it('rolls back when database work was not awaited, and refuses a finished handle', async () => {
    let kept;
    await assert.rejects(
      db.transaction(async (tx) => {
        kept = tx;
        insert(tx, 'a').catch(() => {});
      }),
      /Add the missing await/,
    );
    await assert.rejects(
      db.transaction(async (tx) => {
        tx.transaction(async (inner) => insert(inner, 'b')).catch(() => {});
      }),
      /Add the missing await/,
    );
    await assert.rejects(insert(kept, 'late'), /already ended/);
    assert.deepEqual(await names(), []);
  });

  it('runs a batch as one transaction', async () => {
    const add = (name) => ({ sql: 'INSERT INTO t (name) VALUES (?)', params: [name] });
    assert.equal((await db.batch([add('a'), add('b')])).length, 2);
    await assert.rejects(db.batch([add('c'), add('a')]), /UNIQUE/);
    assert.deepEqual(await names(), ['a', 'b']);
  });

  it('finishes waiting work before closing, and refuses work afterwards', async () => {
    const waiting = insert(db, 'a');
    await db.close();
    await waiting;
    await assert.rejects(db.get('SELECT 1'), /closed/);
    await db.close();
  });
});
