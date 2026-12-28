import { createHash, randomBytes, randomInt } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import { RemoteBooks } from './books/remote.js';
import { readTokenKey } from './books/secrets.js';
import { SlotPool } from './books/slots.js';
import { SqliteDatabase } from './db/sqlite.js';
import { AppError, invalidField } from './errors.js';
import { silentLogger } from './logger.js';
import { migrate, readSql } from './migrate.js';
import { Journal } from './recovery/journal.js';
import { hashPassword, isOldHash, passwordMatches } from './passwords.js';
import { BOOK_FILE, Store } from './store.js';

const SCHEMA = readSql('./accounts.sql');
const VERSION_2 = readSql('./migrations/accounts-2.sql');
const VERSION_3 = readSql('./migrations/accounts-3.sql');
const VERSION_4 = readSql('./migrations/accounts-4.sql');
const VERSION_5 = readSql('./migrations/accounts-5.sql');
const NEWEST = 5;
const STEPS = {
  0: async (db) => {
    await db.exec(SCHEMA);
    return 1;
  },
  1: async (db) => {
    await db.exec(VERSION_2);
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
};

const MAX_WRONG_PASSWORDS = 5;
const LOCK_MS = 10 * 60 * 1000;

// Checked when the username is unknown, so that answer takes as long as a wrong password.
const UNKNOWN_USER_HASH = await hashPassword(randomBytes(16).toString('hex'));

// Without 0, O, 1, I and L, which are easy to confuse on paper.
const CODE_CHARACTERS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

/** 20 random characters in groups of five: too many combinations to guess. */
function newRecoveryCode() {
  const characters = Array.from({ length: 20 }, () => CODE_CHARACTERS[randomInt(CODE_CHARACTERS.length)]);
  return characters.join('').replaceAll(/(.{5})(?=.)/g, '$1-');
}

/** Spaces, hyphens and small letters do not matter when the code is typed in. */
const hashRecoveryCode = (code) =>
  createHash('sha256')
    .update(code.toUpperCase().replaceAll(/[^A-Z0-9]/g, ''))
    .digest('hex');

const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

/** Allows `max` attempts for a key, then locks that key for `lockMs`. */
export class AttemptLimiter {
  constructor(db, { max, lockMs, now = Date.now }) {
    this.db = db;
    this.max = max;
    this.lockMs = lockMs;
    this.now = now;
  }

  lockError(until, reason) {
    const seconds = Math.max(1, Math.ceil((until - this.now()) / 1000));
    return new AppError(429, `${reason} Try again in ${plural(Math.ceil(seconds / 60), 'minute')}.`, {}, seconds);
  }

  /**
   * Count an attempt before it is checked, so that many attempts at the same moment
   * cannot slip through. Returns how many are left and when the count ends.
   */
  reserve(key, reason) {
    return this.db.transaction(async (tx) => {
      await tx.run('DELETE FROM attempts WHERE until <= ?', [this.now()]);
      const current = await tx.get('SELECT count, until FROM attempts WHERE key = ?', [key]);
      if (current && current.count >= this.max) throw this.lockError(current.until, reason);
      const count = (current?.count ?? 0) + 1;
      const until = this.now() + this.lockMs;
      await tx.run('INSERT OR REPLACE INTO attempts (key, count, until) VALUES (?, ?, ?)', [key, count, until]);
      return { left: this.max - count, until };
    });
  }

  async clear(key) {
    await this.db.run('DELETE FROM attempts WHERE key = ?', [key]);
  }
}

/** Loaded only when Turso is used, so that a local setup never needs it. */
export async function connectToTurso(options) {
  const { TursoDatabase } = await import('./db/turso.js');
  return TursoDatabase.open(options);
}

// An account that is being deleted cannot sign in, although its row is still there.
const NOT_BEING_DELETED = 'NOT EXISTS (SELECT 1 FROM account_deletions WHERE user_id = users.id)';
// Nor can one that a permanent record says was deleted, even if an old copy brought its row back.
const NOT_DELETED = 'NOT EXISTS (SELECT 1 FROM deleted_accounts WHERE account = users.uid)';

/** All logins, and the way to each account's own book. */
export class Accounts {
  static async open(dataDir, { now = Date.now, turso = null, recovery = null } = {}) {
    if (turso) return Accounts.openTurso(dataDir, { now, recovery, ...turso });
    // Only the user who runs the app may read the folder.
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const db = new SqliteDatabase(path.join(dataDir, 'accounts.db'), { trustedSchema: true });
    try {
      await migrate(db, STEPS, NEWEST);
      const accounts = new Accounts(dataDir, db, now);
      await accounts.adoptVersionOneData();
      if (recovery) await accounts.useJournal(new SqliteDatabase(path.join(dataDir, 'journal.db')), recovery);
      return accounts;
    } catch (error) {
      await db.close();
      throw error;
    }
  }

  /**
   * The central database and the pool of business databases, both on Turso. Nothing local is
   * read or moved: copying the old data to the cloud is a separate, checked step.
   */
  static async openTurso(
    dataDir,
    { url, authToken, tokenKey, journal = null, recovery = null, connect = connectToTurso, logger = silentLogger, now = Date.now },
  ) {
    const key = readTokenKey(tokenKey);
    const db = await connect({ url, authToken });
    try {
      await migrate(db, STEPS, NEWEST, { copy: false });
      const accounts = new Accounts(dataDir, db, now);
      accounts.connect = connect;
      accounts.pool = new SlotPool(db, { tokenKey: key, now });
      await accounts.pool.install();
      accounts.remote = new RemoteBooks({ pool: accounts.pool, connect, logger, dataDir });
      if (recovery && journal) await accounts.useJournal(await connect(journal), recovery);
      return accounts;
    } catch (error) {
      await db.close();
      throw error;
    }
  }

  constructor(dataDir, db, now) {
    this.dataDir = dataDir;
    this.db = db;
    // One opening per account, shared by requests that arrive together.
    this.books = new Map();
    // Accounts being deleted, or deleted since the app started. A new account never takes one of these ids.
    this.removed = new Set();
    this.limiter = new AttemptLimiter(this.db, { max: MAX_WRONG_PASSWORDS, lockMs: LOCK_MS, now });
  }

  /** `key` signs the journal. `notify` sends a deletion record to a place outside the database provider. */
  async useJournal(db, { key, notify, logger = silentLogger }) {
    this.journal = new Journal({ db, central: this.db, key });
    this.notify = notify;
    this.logger = logger;
    await this.journal.install();
  }

  async uid(userId) {
    return (await this.db.get('SELECT uid FROM users WHERE id = ?', [userId]))?.uid;
  }

  /** What numbering needs for one account, or null without a journal. */
  async ledger(userId) {
    if (!this.journal) return null;
    return { journal: this.journal, account: await this.uid(userId) };
  }

  /** A security event for the journal. It must not stop what already happened, so failures are only logged. */
  async noteSecurity(userId, detail) {
    if (!this.journal) return;
    try {
      await this.journal.append(await this.uid(userId), { kind: 'security', detail });
    } catch (error) {
      this.logger.warn('A security event could not be written to the journal', { userId, reason: error.code ?? error.name });
    }
  }

  /** Remove any account that the journal says was deleted. An older central copy can bring one back. */
  async reconcileDeletions() {
    if (!this.journal) return 0;
    let removed = 0;
    for (const { account, at } of await this.journal.deletedAccounts()) {
      await this.db.run('INSERT OR IGNORE INTO deleted_accounts (account, deleted_at) VALUES (?, ?)', [account, at]);
      const user = await this.db.get('SELECT id FROM users WHERE uid = ?', [account]);
      if (!user) continue;
      try {
        await this.removeData(user.id);
        removed++;
      } catch (error) {
        this.logger.warn('A deleted account could not be fully removed yet', { userId: user.id, reason: error.code ?? error.name });
      }
    }
    return removed;
  }

  bookDir(userId) {
    return path.join(this.dataDir, 'books', String(userId));
  }

  /**
   * Version 1.0 had one login and kept it in the same file as the invoices. Copy the
   * login here and move the file to that account. If this is interrupted, the next
   * start simply does it again.
   */
  async adoptVersionOneData() {
    const oldFile = path.join(this.dataDir, BOOK_FILE);
    if (!existsSync(oldFile)) return;
    const old = new SqliteDatabase(oldFile, { wal: false, trustedSchema: true });
    const user = await old.get('SELECT id, username, password_hash FROM users');
    // Merges the -wal file, so that one file holds everything before it moves.
    await old.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    await old.close();
    if (!user) return;

    await this.db.run('INSERT OR IGNORE INTO users (id, username, password_hash) VALUES (@id, @username, @password_hash)', user);
    const target = this.bookDir(user.id);
    mkdirSync(target, { recursive: true });
    for (const name of ['before-restore', 'last-backup.txt', BOOK_FILE]) {
      const from = path.join(this.dataDir, name);
      if (existsSync(from)) renameSync(from, path.join(target, name));
    }
  }

  /** The account's own database. It is opened once and then kept open. */
  async book(userId) {
    if (this.remote) return this.remote.open(userId);
    if (this.removed.has(userId)) throw new AppError(401, 'Sign in to continue.');
    if (!this.books.has(userId)) {
      const opening = Store.open(this.bookDir(userId));
      this.books.set(userId, opening);
      opening.catch(() => this.books.delete(userId));
    }
    return this.books.get(userId);
  }

  /** After a network failure the next request connects again, to the same database. */
  async dropBook(userId) {
    await this.remote?.drop(userId);
  }

  async close() {
    await this.journal?.db.close();
    await this.remote?.close();
    for (const opening of this.books.values()) await (await opening).close();
    this.books.clear();
    await this.db.close();
  }

  async any() {
    return Boolean(await this.db.get('SELECT 1 FROM users LIMIT 1'));
  }

  async user(id) {
    if (id === null || id === undefined) return null;
    const open = this.remote ? ` AND ${NOT_BEING_DELETED}` : '';
    const row = await this.db.get(`SELECT id, username, email, email_verified_at FROM users WHERE id = ? AND ${NOT_DELETED}${open}`, [id]);
    return row ? { id: row.id, username: row.username, email: row.email ?? '', emailVerified: Boolean(row.email_verified_at) } : null;
  }

  /** A username cannot contain @, so a login can never match two accounts. */
  find(login) {
    const open = this.remote ? ` AND ${NOT_BEING_DELETED}` : '';
    return this.db.get(`SELECT * FROM users WHERE (username = @login OR email = @login) AND ${NOT_DELETED}${open}`, { login });
  }

  /** An address that was typed in but never confirmed does not keep its real owner out. */
  async checkIsFree({ username, email }, ownId = 0, db = this.db) {
    if (username && (await db.get('SELECT 1 FROM users WHERE username = ? AND id <> ?', [username, ownId]))) {
      throw invalidField('username', 'This username is taken. Choose another one or sign in.');
    }
    if (await db.get('SELECT 1 FROM users WHERE email = ? AND email_verified_at IS NOT NULL AND id <> ?', [email, ownId])) {
      throw invalidField('email', 'This email already has an account. Sign in instead.');
    }
  }

  async releaseUnconfirmed(email, db = this.db) {
    await db.run('UPDATE users SET email = NULL WHERE email = ? AND email_verified_at IS NULL', [email]);
  }

  /** Create an account whose email address is already confirmed. */
  create({ username, email, passwordHash }) {
    const recoveryCode = newRecoveryCode();
    return this.db.transaction(async (tx) => {
      await this.checkIsFree({ username, email }, 0, tx);
      await this.releaseUnconfirmed(email, tx);
      const { lastInsertRowid } = await tx.run(
        `INSERT INTO users (id, username, email, email_verified_at, password_hash, recovery_hash)
         VALUES ((SELECT MAX(COALESCE(MAX(id), 0), ?) + 1 FROM users), ?, ?, datetime('now'), ?, ?)`,
        [Math.max(0, ...this.removed), username, email, passwordHash, hashRecoveryCode(recoveryCode)],
      );
      // Takes the database that was held for this address. With none left, no account is made.
      await this.pool?.assign(tx, lastInsertRowid, email);
      return { userId: lastInsertRowid, recoveryCode };
    });
  }

  async confirmEmail(userId, email) {
    await this.db.transaction(async (tx) => {
      await this.checkIsFree({ email }, userId, tx);
      await this.releaseUnconfirmed(email, tx);
      await tx.run("UPDATE users SET email = ?, email_verified_at = datetime('now') WHERE id = ?", [email, userId]);
      await tx.run('DELETE FROM password_resets WHERE user_id = ?', [userId]);
    });
  }

  /**
   * Run one check that can fail, such as a password. The fifth failure in a row locks
   * this login for 10 minutes. Username and email of one account share the same count.
   * Passwords and recovery codes (`kind`) are counted apart, so that someone who is locked
   * out after guessing a forgotten password can still use the recovery code.
   */
  async limited(kind, login, user, wrongMessage, check) {
    const key = `${kind}:${user ? user.id : `unknown:${login.toLowerCase()}`}`;
    const reason = 'Too many wrong attempts.';
    const { left, until } = await this.limiter.reserve(key, reason);
    if (await check()) {
      await this.limiter.clear(key);
      return;
    }
    if (left === 0) throw this.limiter.lockError(until, reason);
    throw new AppError(401, `${wrongMessage} ${plural(left, 'attempt')} left.`);
  }

  async checkLogin({ login, password }) {
    const user = await this.find(login);
    await this.limited('password', login, user, 'The username or password is not correct.', async () => {
      const matches = await passwordMatches(password, user?.password_hash ?? UNKNOWN_USER_HASH);
      return Boolean(user) && matches;
    });
    if (await this.journal?.isDeleted(user.uid)) throw new AppError(401, 'The username or password is not correct.');
    if (isOldHash(user.password_hash)) {
      // Only replaces the hash that was checked, never a password that was changed meanwhile.
      await this.db.run('UPDATE users SET password_hash = ? WHERE id = ? AND password_hash = ?', [await hashPassword(password), user.id, user.password_hash]);
    }
    return user.id;
  }

  async setPassword(userId, password) {
    const passwordHash = await hashPassword(password);
    await this.db.transaction((tx) => this.savePassword(tx, userId, passwordHash));
    await this.limiter.clear(`password:${userId}`);
    await this.noteSecurity(userId, 'password changed');
  }

  /** The new password, and the end of everything that was started with the old one. */
  async savePassword(tx, userId, passwordHash) {
    await tx.run('UPDATE users SET password_hash = ? WHERE id = ?', [passwordHash, userId]);
    await tx.run('DELETE FROM sessions WHERE user_id = ?', [userId]);
    // A sign in that was started with the old password, and any reset link, end here too.
    await tx.run('DELETE FROM email_codes WHERE user_id = ?', [userId]);
    await tx.run('DELETE FROM password_resets WHERE user_id = ?', [userId]);
  }

  async setNewRecoveryCode(userId) {
    const recoveryCode = newRecoveryCode();
    await this.db.run('UPDATE users SET recovery_hash = ? WHERE id = ?', [hashRecoveryCode(recoveryCode), userId]);
    return recoveryCode;
  }

  /** Choose a new password with the recovery code. Each code works once. */
  async recover({ login, recoveryCode, newPassword }) {
    const user = await this.find(login);
    await this.limited(
      'recovery',
      login,
      user,
      'The username or recovery code is not correct.',
      async () => Boolean(user?.recovery_hash) && user.recovery_hash === hashRecoveryCode(recoveryCode),
    );
    const passwordHash = await hashPassword(newPassword);
    const nextCode = newRecoveryCode();
    await this.db.transaction(async (tx) => {
      // Only the request that replaces the old code goes on, so one code cannot be used twice.
      const used = await tx.run('UPDATE users SET recovery_hash = ? WHERE id = ? AND recovery_hash = ?', [
        hashRecoveryCode(nextCode),
        user.id,
        user.recovery_hash,
      ]);
      if (used.changes !== 1) throw new AppError(401, 'The username or recovery code is not correct.');
      await this.savePassword(tx, user.id, passwordHash);
    });
    await this.limiter.clear(`password:${user.id}`);
    await this.noteSecurity(user.id, 'password changed with the recovery code');
    return { userId: user.id, recoveryCode: nextCode };
  }

  async confirmPassword(userId, password) {
    const { password_hash: stored } = await this.db.get('SELECT password_hash FROM users WHERE id = ?', [userId]);
    if (!(await passwordMatches(password, stored))) throw invalidField('currentPassword', 'The current password is not correct.');
  }

  async changePassword(userId, { currentPassword, newPassword }) {
    await this.confirmPassword(userId, currentPassword);
    await this.setPassword(userId, newPassword);
  }

  async renewRecoveryCode(userId, currentPassword) {
    await this.confirmPassword(userId, currentPassword);
    return this.setNewRecoveryCode(userId);
  }

  /** Delete the login and all data of an account for good. */
  async remove(userId, currentPassword) {
    await this.confirmPassword(userId, currentPassword);
    // The permanent record comes first. If it cannot be written, nothing is deleted.
    if (this.journal) await this.journal.recordDeletion(await this.uid(userId), this.notify);
    await this.removeData(userId);
  }

  async removeData(userId) {
    if (this.remote) {
      await this.remote.markForDeletion(userId);
      await this.remote.finishDeletion(userId);
      return;
    }
    this.removed.add(userId);
    try {
      const opening = this.books.get(userId);
      this.books.delete(userId);
      if (opening) await (await opening).close();
      rmSync(this.bookDir(userId), { recursive: true, force: true });
      await this.db.run('DELETE FROM users WHERE id = ?', [userId]);
    } catch (error) {
      this.removed.delete(userId);
      throw error;
    }
  }
}
