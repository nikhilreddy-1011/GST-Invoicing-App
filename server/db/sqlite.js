// better-sqlite3 behind the app's database interface. Used for local work, tests and backup files.
import Sqlite from 'better-sqlite3';
import { Database } from './database.js';
import { DbUsageError } from './errors.js';

const toNumber = (value) => {
  const number = Number(value);
  if (!Number.isSafeInteger(number)) throw new DbUsageError('The new row id is too large.');
  return number;
};

class SqliteDriver {
  kind = 'sqlite';

  constructor(file, options) {
    this.file = file;
    this.options = options;
    this.open();
  }

  open() {
    const { fileMustExist = false, wal = true, trustedSchema = false } = this.options;
    this.raw = new Sqlite(this.file, { fileMustExist });
    try {
      if (wal) this.raw.pragma('journal_mode = WAL');
      this.raw.pragma('foreign_keys = ON');
      if (!trustedSchema) this.raw.pragma('trusted_schema = OFF');
    } catch (error) {
      this.raw.close();
      throw error;
    }
  }

  query(kind, sql, args) {
    const statement = this.raw.prepare(sql);
    const values = Array.isArray(args) ? args : [args];
    if (kind === 'get') return statement.get(...values);
    if (kind === 'all') return statement.all(...values);
    const { changes, lastInsertRowid } = statement.run(...values);
    return { changes, lastInsertRowid: toNumber(lastInsertRowid) };
  }

  exec(script) {
    this.raw.exec(script);
  }

  begin(mode) {
    this.raw.exec(mode === 'write' ? 'BEGIN IMMEDIATE' : 'BEGIN');
    // Some errors end a transaction on their own. Later statements must not then be saved one by one.
    const inside = () => {
      if (!this.raw.inTransaction) throw new DbUsageError('The database has already ended this transaction.');
    };
    return {
      kind: this.kind,
      query: async (kind, sql, args) => {
        inside();
        return this.query(kind, sql, args);
      },
      exec: async (script) => {
        inside();
        this.raw.exec(script);
      },
      commit: async () => {
        inside();
        this.raw.exec('COMMIT');
      },
      rollback: async () => {
        if (this.raw.inTransaction) this.raw.exec('ROLLBACK');
      },
    };
  }

  close() {
    this.raw.close();
  }
}

export class SqliteDatabase extends Database {
  constructor(file, options = {}) {
    super(new SqliteDriver(file, options));
  }

  /** Write a consistent copy of the live database to `target`. */
  async backupTo(target) {
    await this.exclusive((driver) => driver.raw.backup(target));
  }
}
