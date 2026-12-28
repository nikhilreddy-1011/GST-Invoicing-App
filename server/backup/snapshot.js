// A consistent copy of one business database into a local file, and the way back.
// The rows are read in one read transaction, so they all belong to one moment. While the copy
// runs, a lease in the database itself also refuses every write by the app (migrations/book-4.sql).
// Neither shows whether someone with direct access changed the data before the copy began.
import { createHash, randomBytes } from 'node:crypto';
import { AppError } from '../errors.js';
import { schemaVersion, VERSION_TABLE } from '../migrate.js';
import { SqliteDatabase } from '../db/sqlite.js';
import { BOOK_VERSION, openBook } from '../store.js';

const LEASE_SECONDS = 120;
const PAGE_ROWS = 2000;
const MAX_MS = 10 * 60 * 1000;
// Not part of the business data: the lease itself, the write counter, the owner and the version.
const NOT_COPIED = new Set(['maintenance', 'data_generation', '_owner', VERSION_TABLE]);

export async function takeLease(db, seconds = LEASE_SECONDS) {
  const owner = randomBytes(16).toString('hex');
  const taken = await db.run(
    `INSERT INTO maintenance (id, owner, expires_at) VALUES (1, ?, unixepoch() + ?)
       ON CONFLICT (id) DO UPDATE SET owner = excluded.owner, expires_at = excluded.expires_at WHERE maintenance.expires_at <= unixepoch()`,
    [owner, seconds],
  );
  if (taken.changes !== 1) throw new AppError(409, 'A backup or restore is already running. Try again in a few minutes.');
  const renew = async () => {
    const kept = await db.run('UPDATE maintenance SET expires_at = unixepoch() + ? WHERE id = 1 AND owner = ? AND expires_at > unixepoch()', [seconds, owner]);
    if (kept.changes !== 1) throw new AppError(503, 'The backup took too long and was stopped. Nothing was changed.');
  };
  const release = () => db.run('DELETE FROM maintenance WHERE id = 1 AND owner = ?', [owner]);
  return { renew, release };
}

/** The tables that hold data, each after the tables it refers to. */
async function dataTables(db) {
  const names = (await db.all("SELECT name FROM sqlite_master WHERE type = 'table' AND lower(substr(name, 1, 7)) NOT IN ('sqlite_', 'libsql_')"))
    .map((row) => row.name)
    .filter((name) => !NOT_COPIED.has(name));
  const parents = new Map();
  for (const name of names) {
    const refers = await db.all('SELECT "table" AS parent FROM pragma_foreign_key_list(?)', [name]);
    parents.set(
      name,
      refers.map((row) => row.parent).filter((parent) => parent !== name),
    );
  }
  const ordered = new Set();
  const add = (name) => {
    if (ordered.has(name) || !parents.has(name)) return;
    for (const parent of parents.get(name)) add(parent);
    ordered.add(name);
  };
  names.forEach(add);
  return [...ordered];
}

/**
 * Insert every row of `source` into the empty book `target`. The rules of the target are
 * triggers that would refuse a finished invoice, so they are set aside and put back before
 * this returns. Nobody else uses the target meanwhile.
 */
export async function copyRows(source, target, { pageRows = PAGE_ROWS, afterPage = async () => {}, onRows = () => {} } = {}) {
  const triggers = await target.all("SELECT name, sql FROM sqlite_master WHERE type = 'trigger'");
  for (const { name } of triggers) await target.exec(`DROP TRIGGER "${name}"`);
  const counts = {};
  const tables = await dataTables(source);
  for (const table of [...tables].reverse()) await target.run(`DELETE FROM "${table}"`);
  for (const table of tables) {
    const columns = (await source.all('SELECT name FROM pragma_table_info(?) ORDER BY cid', [table])).map((row) => row.name);
    const list = columns.map((name) => `"${name}"`).join(', ');
    const perInsert = Math.max(1, Math.floor(5000 / columns.length));
    let last = 0;
    counts[table] = 0;
    for (;;) {
      const rows = await source.all(`SELECT rowid AS _rowid_, ${list} FROM "${table}" WHERE rowid > ? ORDER BY rowid LIMIT ?`, [last, pageRows]);
      for (let start = 0; start < rows.length; start += perInsert) {
        const part = rows.slice(start, start + perInsert);
        const one = `(${columns.map(() => '?').join(', ')})`;
        await target.run(
          `INSERT INTO "${table}" (${list}) VALUES ${part.map(() => one).join(', ')}`,
          part.flatMap((row) => columns.map((name) => row[name])),
        );
      }
      counts[table] += rows.length;
      onRows(table, columns, rows);
      await afterPage();
      if (rows.length < pageRows) break;
      last = rows.at(-1)._rowid_;
    }
  }
  for (const { sql } of triggers) await target.exec(sql);
  return counts;
}

const addRows = (hash, columns, rows) => {
  for (const row of rows) hash.update(`${JSON.stringify(columns.map((name) => row[name]))}\n`);
};

/** Read the finished file again and compare it, table by table, with what was read from the database. */
async function checkCopy(copy, hashes, counts) {
  for (const [table, count] of Object.entries(counts)) {
    const columns = (await copy.all('SELECT name FROM pragma_table_info(?) ORDER BY cid', [table])).map((row) => row.name);
    const hash = createHash('sha256');
    const rows = await copy.all(`SELECT * FROM "${table}" ORDER BY rowid`);
    addRows(hash, columns, rows);
    if (rows.length !== count || hash.digest('hex') !== (hashes.get(table) ?? createHash('sha256')).digest('hex')) {
      throw new Error('The copy does not match the database.');
    }
  }
}

async function hashTable(db, table, columns) {
  const hash = createHash('sha256');
  let count = 0;
  let last = 0;
  for (;;) {
    const list = columns.map((name) => `"${name}"`).join(', ');
    const rows = await db.all(`SELECT rowid AS _rowid_, ${list} FROM "${table}" WHERE rowid > ? ORDER BY rowid LIMIT ?`, [last, PAGE_ROWS]);
    addRows(hash, columns, rows);
    count += rows.length;
    if (rows.length < PAGE_ROWS) return { count, digest: hash.digest('hex') };
    last = rows.at(-1)._rowid_;
  }
}

/** Every value of every data table is the same in both. Returns the number of rows of each. */
export async function compareBooks(source, target) {
  const counts = {};
  for (const table of await dataTables(source)) {
    const columns = (await source.all('SELECT name FROM pragma_table_info(?) ORDER BY cid', [table])).map((row) => row.name);
    const [wanted, got] = [await hashTable(source, table, columns), await hashTable(target, table, columns)];
    if (wanted.count !== got.count || wanted.digest !== got.digest) throw new Error(`The restored copy differs from the backup in ${table}.`);
    counts[table] = got.count;
  }
  return counts;
}

/**
 * Copy a whole book into a new file, the same kind of file that Settings downloads.
 * Returns the number of rows of each table.
 */
export async function snapshotBook(db, file, { leaseDb, pageRows, leaseSeconds, maxMs = MAX_MS, beforeCopy = async () => {} } = {}) {
  // The read transaction keeps `db` busy, so the lease is renewed over a second connection.
  if (!leaseDb) throw new TypeError('snapshotBook needs a second connection, leaseDb.');
  const lease = await takeLease(leaseDb, leaseSeconds);
  const started = Date.now();
  try {
    const generation = async () => (await leaseDb.get('SELECT n FROM data_generation WHERE id = 1'))?.n;
    const before = await generation();
    const empty = await openBook(file);
    await empty.close();
    const copy = new SqliteDatabase(file, { wal: false });
    let counts;
    try {
      // Rows arrive table by table, so references are checked once, at the end.
      await copy.exec('PRAGMA foreign_keys = OFF');
      const hashes = new Map();
      counts = await db.read(async (source) => {
        // The first read fixes the moment that every later read sees.
        await source.get('SELECT n FROM data_generation WHERE id = 1');
        await beforeCopy();
        // A table that went missing would otherwise end up empty in a backup that looks complete.
        // A book from an earlier version of the app rightly lacks the newer tables.
        if ((await schemaVersion(source)).version === BOOK_VERSION) {
          const present = new Set(await dataTables(source));
          const missing = (await dataTables(copy)).filter((name) => !present.has(name));
          if (missing.length) throw new Error(`The database is missing a table (${missing.join(', ')}), so no backup was made.`);
        }
        const copied = await copyRows(source, copy, {
          pageRows,
          onRows: (table, columns, rows) => {
            if (!hashes.has(table)) hashes.set(table, createHash('sha256'));
            addRows(hashes.get(table), columns, rows);
          },
          afterPage: async () => {
            if (Date.now() - started > maxMs) throw new AppError(503, 'The backup took too long and was stopped. Nothing was changed.');
            await lease.renew();
          },
        });
        for (const [table, count] of Object.entries(copied)) {
          if ((await source.get(`SELECT COUNT(*) AS n FROM "${table}"`)).n !== count) throw new Error('The copy is not complete.');
        }
        return copied;
      });
      await checkCopy(copy, hashes, counts);
      await copy.exec(`DROP TABLE IF EXISTS ${VERSION_TABLE}`);
      if ((await copy.all('PRAGMA foreign_key_check')).length || !(await copy.quickCheck())) throw new Error('The copy did not pass its checks.');
    } finally {
      await copy.close();
    }
    // Still ours, so the app has written nothing since the start.
    await lease.renew();
    if ((await generation()) !== before) throw new AppError(503, 'The data changed during the backup, so it was thrown away. Try again.');
    return counts;
  } finally {
    await lease.release().catch(() => {});
  }
}
