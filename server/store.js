import Database from 'better-sqlite3';
import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { invalid } from './errors.js';
import { migrate, readSql } from './migrate.js';

const SCHEMA = readSql('./schema.sql');
const VERSION_3 = readSql('./migrations/book-3.sql');
const NEWEST = 3;
export const BOOK_FILE = 'gst-invoicing.db';
const SAFETY_COPIES_KEPT = 5;

const STEPS = {
  0: (db) => {
    db.exec(SCHEMA);
    return 2;
  },
  // Version 1 kept the login next to the invoices. Logins now have their own database.
  1: (db) => {
    db.exec('DROP TABLE sessions; DROP TABLE users');
    return 2;
  },
  2: (db) => {
    db.exec(VERSION_3);
    return 3;
  },
};

function open(file) {
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('trusted_schema = OFF');
  try {
    migrate(db, STEPS, NEWEST);
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}

/** The text of every table, view, index and trigger, to compare two databases. */
const structureOf = (db) => JSON.stringify(db.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all());

const emptyBook = open(':memory:');
const EXPECTED_STRUCTURE = structureOf(emptyBook);
emptyBook.close();

/**
 * One account's book: owns its database connection. Restoring a backup replaces the file, so other
 * code must read `store.db` each time instead of keeping its own reference.
 */
export class Store {
  constructor(dataDir) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.dataDir = dataDir;
    this.file = path.join(dataDir, BOOK_FILE);
    this.db = open(this.file);
  }

  close() {
    this.db.close();
  }

  /** Write a consistent copy of the live database and return its path. */
  async createBackup() {
    const target = path.join(this.dataDir, `backup-${process.pid}-${Date.now()}.tmp`);
    await this.db.backup(target);
    return target;
  }

  /** Check an uploaded backup, then swap it in. A copy of the current data is kept first. */
  async restore(uploadedFile) {
    checkBackup(uploadedFile);

    const safetyDir = path.join(this.dataDir, 'before-restore');
    mkdirSync(safetyDir, { recursive: true });
    const stamp = new Date().toISOString().replaceAll(/[:.]/g, '-');
    const safetyCopy = path.join(safetyDir, `${stamp}.db`);
    await this.db.backup(safetyCopy);

    this.db.close();
    try {
      for (const suffix of ['-wal', '-shm']) rmSync(this.file + suffix, { force: true });
      copyFileSync(uploadedFile, `${this.file}.incoming`);
      renameSync(`${this.file}.incoming`, this.file);
      this.db = open(this.file);
    } catch (error) {
      copyFileSync(safetyCopy, this.file);
      this.db = open(this.file);
      throw error;
    }
    removeOldCopies(safetyDir);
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
function checkBackup(file) {
  const wrongFile = 'This file is not a backup from this app. Choose a file that ends in .db and was downloaded from Settings.';
  let candidate;
  try {
    candidate = new Database(file, { fileMustExist: true });
    candidate.pragma('trusted_schema = OFF');
    if (candidate.pragma('quick_check', { simple: true }) !== 'ok') throw invalid('This backup file is damaged. Choose another one.');
    const version = candidate.pragma('user_version', { simple: true });
    if (version > NEWEST) throw invalid('This backup is from a newer version of the app and cannot be restored here.');
    if (version < 1) throw invalid(wrongFile);
    migrate(candidate, STEPS, NEWEST);
    if (structureOf(candidate) !== EXPECTED_STRUCTURE) {
      throw invalid('This backup was changed outside the app, so it cannot be trusted. Choose another one.');
    }
    if (candidate.pragma('foreign_key_check').length) throw invalid('This backup file is damaged. Choose another one.');
  } catch (error) {
    if (error.code?.startsWith('SQLITE')) throw invalid(wrongFile);
    throw error;
  } finally {
    candidate?.close();
  }
}

function removeOldCopies(dir) {
  const files = readdirSync(dir)
    .filter((name) => name.endsWith('.db'))
    .sort();
  for (const name of files.slice(0, -SAFETY_COPIES_KEPT)) rmSync(path.join(dir, name));
}
