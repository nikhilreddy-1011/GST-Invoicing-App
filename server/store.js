import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { SqliteDatabase } from './db/sqlite.js';
import { invalid } from './errors.js';
import { migrate, readSql, VERSION_TABLE } from './migrate.js';
import { carryNumbers } from './numberingGuard.js';
import { todayInIndia } from '../shared/dates.js';

const SCHEMA = readSql('./schema.sql');
const VERSION_3 = readSql('./migrations/book-3.sql');
const VERSION_4 = readSql('./migrations/book-4.sql');
const VERSION_5 = readSql('./migrations/book-5.sql');
const VERSION_6 = readSql('./migrations/book-6.sql');
const VERSION_7 = readSql('./migrations/book-7.sql');
export const BOOK_VERSION = 7;
export const BOOK_FILE = 'gst-invoicing.db';
const SAFETY_COPIES_KEPT = 5;

export const BOOK_STEPS = {
  0: async (db) => {
    await db.exec(SCHEMA);
    return 2;
  },
  // Version 1 kept the login next to the invoices. Logins now have their own database.
  1: async (db) => {
    await db.exec('DROP TABLE sessions; DROP TABLE users');
    return 2;
  },
  2: async (db) => {
    await db.exec(VERSION_3);
    return 3;
  },
  3: async (db) => {
    await db.exec(VERSION_4);
    return 4;
  },
  4: async (db) => {
    await db.exec(VERSION_5);
    return 5;
  },
  5: async (db) => {
    await db.exec(VERSION_6);
    return 6;
  },
  6: async (db) => {
    await db.exec(VERSION_7);
    return 7;
  },
};

/** A SQLite book at the newest version. `:memory:` gives an empty one to work with. */
export async function openBook(file) {
  const db = new SqliteDatabase(file);
  try {
    await migrate(db, BOOK_STEPS, BOOK_VERSION);
  } catch (error) {
    await db.close();
    throw error;
  }
  return db;
}

/**
 * The text of every table, view, index and trigger, to compare two databases. SQLite keeps this
 * text as it was written, and a Windows checkout writes the .sql files with CRLF where Linux writes
 * LF. That one difference is set aside; every other character still has to match.
 */
const structureOf = async (db) => {
  const rows = await db.all("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name <> ? ORDER BY type, name", [VERSION_TABLE]);
  return JSON.stringify(rows.map((row) => ({ ...row, sql: row.sql?.replaceAll('\r\n', '\n') ?? null })));
};

const emptyBook = await openBook(':memory:');
const EXPECTED_STRUCTURE = await structureOf(emptyBook);
await emptyBook.close();

/**
 * One account's book: owns its database connection. `store.db` stays the same object when a
 * backup is restored: the file behind it is swapped while nothing else is using it.
 */
export class Store {
  static async open(dataDir) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const file = path.join(dataDir, BOOK_FILE);
    return new Store(dataDir, file, await openBook(file));
  }

  constructor(dataDir, file, db) {
    this.dataDir = dataDir;
    this.file = file;
    this.db = db;
  }

  close() {
    return this.db.close();
  }

  /**
   * Write a consistent copy of the live database and return its path. The copy has no version
   * table, so it is the same kind of file as before and older versions of the app accept it.
   */
  async createBackup() {
    const target = path.join(this.dataDir, `backup-${process.pid}-${Date.now()}.tmp`);
    await this.db.backupTo(target);
    const copy = new SqliteDatabase(target, { wal: false });
    try {
      await copy.exec(`DROP TABLE IF EXISTS ${VERSION_TABLE}`);
    } finally {
      await copy.close();
    }
    return target;
  }

  /**
   * Check an uploaded backup, then swap it in. A copy of the current data is kept first, and the
   * numbers already used are carried into the backup. `issued` are the owner's last numbers, needed
   * when the current data cannot vouch for the backup. Returns the numbers the backup does not have.
   */
  async restore(uploadedFile, { issued, today = todayInIndia() } = {}) {
    await checkBackup(uploadedFile);

    const safetyDir = path.join(this.dataDir, 'before-restore');
    mkdirSync(safetyDir, { recursive: true });
    const stamp = new Date().toISOString().replaceAll(/[:.]/g, '-');
    const safetyCopy = path.join(safetyDir, `${stamp}.db`);
    const incoming = `${this.file}.incoming`;
    let lost = [];

    // No request can read or write between the safety copy and the new file being open.
    await this.db.exclusive(async (driver) => {
      const current = { all: async (sql, args) => driver.query('all', sql, args) };
      try {
        // Everything is prepared beside the live file. If this fails, nothing has changed.
        copyFileSync(uploadedFile, incoming);
        ({ lost } = await carryNumbers(current, incoming, { issued, today }));
        await driver.raw.backup(safetyCopy);
      } catch (error) {
        for (const suffix of ['', '-wal', '-shm']) rmSync(incoming + suffix, { force: true });
        throw error;
      }
      driver.close();
      try {
        for (const suffix of ['-wal', '-shm']) rmSync(this.file + suffix, { force: true });
        renameSync(incoming, this.file);
        driver.open();
      } catch (error) {
        copyFileSync(safetyCopy, this.file);
        driver.open();
        throw error;
      }
    });
    removeOldCopies(safetyDir);
    return { lost };
  }

  /** Recent changes wait in the -wal file until SQLite merges them, so it counts too. */
  sizeInBytes() {
    return [this.file, `${this.file}-wal`].reduce((total, file) => total + (existsSync(file) ? statSync(file).size : 0), 0);
  }
}

/**
 * Look closely at an uploaded file before it replaces anything. An older backup is brought
 * up to date first. Then its structure must be exactly ours: a file that someone changed
 * could hold a hidden trigger that alters invoices later, or lack the rules that protect them.
 */
export async function checkBackup(file) {
  const wrongFile = 'This file is not a backup from this app. Choose a file that ends in .db and was downloaded from Settings.';
  let candidate;
  try {
    candidate = new SqliteDatabase(file, { fileMustExist: true, wal: false });
    if (!(await candidate.quickCheck())) throw invalid('This backup file is damaged. Choose another one.');
    // The file's own number decides. A version table that it brought along is not trusted.
    await candidate.exec(`DROP TABLE IF EXISTS ${VERSION_TABLE}`);
    const { user_version: version } = await candidate.get('PRAGMA user_version');
    if (version > BOOK_VERSION) throw invalid('This backup is from a newer version of the app and cannot be restored here.');
    if (version < 1) throw invalid(wrongFile);
    await migrate(candidate, BOOK_STEPS, BOOK_VERSION, { copy: false });
    if ((await structureOf(candidate)) !== EXPECTED_STRUCTURE) {
      throw invalid('This backup was changed outside the app, so it cannot be trusted. Choose another one.');
    }
    if ((await candidate.all('PRAGMA foreign_key_check')).length) throw invalid('This backup file is damaged. Choose another one.');
  } catch (error) {
    if (error.code?.startsWith('SQLITE')) throw invalid(wrongFile);
    throw error;
  } finally {
    await candidate?.close();
  }
}

function removeOldCopies(dir) {
  const files = readdirSync(dir)
    .filter((name) => name.endsWith('.db'))
    .sort();
  for (const name of files.slice(0, -SAFETY_COPIES_KEPT)) rmSync(path.join(dir, name));
}
