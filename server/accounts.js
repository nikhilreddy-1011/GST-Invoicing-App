import Database from 'better-sqlite3';
import { createHash, randomBytes, randomInt } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import { AppError, invalidField } from './errors.js';
import { migrate, readSql } from './migrate.js';
import { hashPassword, isOldHash, passwordMatches } from './passwords.js';
import { BOOK_FILE, Store } from './store.js';

const SCHEMA = readSql('./accounts.sql');
const VERSION_2 = readSql('./migrations/accounts-2.sql');
const VERSION_3 = readSql('./migrations/accounts-3.sql');
const NEWEST = 3;
const STEPS = {
  0: (db) => {
    db.exec(SCHEMA);
    return 1;
  },
  1: (db) => {
    db.exec(VERSION_2);
    return 2;
  },
  2: (db) => {
    db.exec(VERSION_3);
    return 3;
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
    return this.db.transaction(() => {
      this.db.prepare('DELETE FROM attempts WHERE until <= ?').run(this.now());
      const current = this.db.prepare('SELECT count, until FROM attempts WHERE key = ?').get(key);
      if (current && current.count >= this.max) throw this.lockError(current.until, reason);
      const count = (current?.count ?? 0) + 1;
      const until = this.now() + this.lockMs;
      this.db.prepare('INSERT OR REPLACE INTO attempts (key, count, until) VALUES (?, ?, ?)').run(key, count, until);
      return { left: this.max - count, until };
    })();
  }

  clear(key) {
    this.db.prepare('DELETE FROM attempts WHERE key = ?').run(key);
  }
}

/** All logins, and the way to each account's own book. */
export class Accounts {
  constructor(dataDir, { now = Date.now } = {}) {
    // Only the user who runs the app may read the folder.
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.dataDir = dataDir;
    this.books = new Map();
    this.db = new Database(path.join(dataDir, 'accounts.db'));
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    migrate(this.db, STEPS, NEWEST);
    this.limiter = new AttemptLimiter(this.db, { max: MAX_WRONG_PASSWORDS, lockMs: LOCK_MS, now });
    this.adoptVersionOneData();
  }

  bookDir(userId) {
    return path.join(this.dataDir, 'books', String(userId));
  }

  /**
   * Version 1.0 had one login and kept it in the same file as the invoices. Copy the
   * login here and move the file to that account. If this is interrupted, the next
   * start simply does it again.
   */
  adoptVersionOneData() {
    const oldFile = path.join(this.dataDir, BOOK_FILE);
    if (!existsSync(oldFile)) return;
    const old = new Database(oldFile);
    const user = old.prepare('SELECT id, username, password_hash FROM users').get();
    // Merges the -wal file, so that one file holds everything before it moves.
    old.pragma('wal_checkpoint(TRUNCATE)');
    old.close();
    if (!user) return;

    this.db.prepare('INSERT OR IGNORE INTO users (id, username, password_hash) VALUES (@id, @username, @password_hash)').run(user);
    const target = this.bookDir(user.id);
    mkdirSync(target, { recursive: true });
    for (const name of ['before-restore', 'last-backup.txt', BOOK_FILE]) {
      const from = path.join(this.dataDir, name);
      if (existsSync(from)) renameSync(from, path.join(target, name));
    }
  }

  /** The account's own database. It is opened once and then kept open. */
  book(userId) {
    if (!this.books.has(userId)) this.books.set(userId, new Store(this.bookDir(userId)));
    return this.books.get(userId);
  }

  close() {
    for (const book of this.books.values()) book.close();
    this.db.close();
  }

  any() {
    return Boolean(this.db.prepare('SELECT 1 FROM users LIMIT 1').get());
  }

  user(id) {
    const row = this.db.prepare('SELECT id, username, email, email_verified_at FROM users WHERE id = ?').get(id);
    return row ? { id: row.id, username: row.username, email: row.email ?? '', emailVerified: Boolean(row.email_verified_at) } : null;
  }

  /** A username cannot contain @, so a login can never match two accounts. */
  find(login) {
    return this.db.prepare('SELECT * FROM users WHERE username = @login OR email = @login').get({ login });
  }

  /** An address that was typed in but never confirmed does not keep its real owner out. */
  checkIsFree({ username, email }, ownId = 0) {
    if (username && this.db.prepare('SELECT 1 FROM users WHERE username = ? AND id <> ?').get(username, ownId)) {
      throw invalidField('username', 'This username is taken. Choose another one or sign in.');
    }
    if (this.db.prepare('SELECT 1 FROM users WHERE email = ? AND email_verified_at IS NOT NULL AND id <> ?').get(email, ownId)) {
      throw invalidField('email', 'This email already has an account. Sign in instead.');
    }
  }

  releaseUnconfirmed(email) {
    this.db.prepare('UPDATE users SET email = NULL WHERE email = ? AND email_verified_at IS NULL').run(email);
  }

  /** Create an account whose email address is already confirmed. */
  create({ username, email, passwordHash }) {
    const recoveryCode = newRecoveryCode();
    return this.db.transaction(() => {
      this.checkIsFree({ username, email });
      this.releaseUnconfirmed(email);
      const { lastInsertRowid } = this.db
        .prepare("INSERT INTO users (username, email, email_verified_at, password_hash, recovery_hash) VALUES (?, ?, datetime('now'), ?, ?)")
        .run(username, email, passwordHash, hashRecoveryCode(recoveryCode));
      return { userId: Number(lastInsertRowid), recoveryCode };
    })();
  }

  confirmEmail(userId, email) {
    this.db.transaction(() => {
      this.checkIsFree({ email }, userId);
      this.releaseUnconfirmed(email);
      this.db.prepare("UPDATE users SET email = ?, email_verified_at = datetime('now') WHERE id = ?").run(email, userId);
      this.db.prepare('DELETE FROM password_resets WHERE user_id = ?').run(userId);
    })();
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
    const { left, until } = this.limiter.reserve(key, reason);
    if (await check()) {
      this.limiter.clear(key);
      return;
    }
    if (left === 0) throw this.limiter.lockError(until, reason);
    throw new AppError(401, `${wrongMessage} ${plural(left, 'attempt')} left.`);
  }

  async checkLogin({ login, password }) {
    const user = this.find(login);
    await this.limited('password', login, user, 'The username or password is not correct.', async () => {
      const matches = await passwordMatches(password, user?.password_hash ?? UNKNOWN_USER_HASH);
      return Boolean(user) && matches;
    });
    if (isOldHash(user.password_hash)) {
      this.db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(await hashPassword(password), user.id);
    }
    return user.id;
  }

  async setPassword(userId, password) {
    const passwordHash = await hashPassword(password);
    this.db.transaction(() => {
      this.db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(passwordHash, userId);
      this.db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
      // A sign in that was started with the old password, and any reset link, end here too.
      this.db.prepare('DELETE FROM email_codes WHERE user_id = ?').run(userId);
      this.db.prepare('DELETE FROM password_resets WHERE user_id = ?').run(userId);
    })();
    this.limiter.clear(`password:${userId}`);
  }

  setNewRecoveryCode(userId) {
    const recoveryCode = newRecoveryCode();
    this.db.prepare('UPDATE users SET recovery_hash = ? WHERE id = ?').run(hashRecoveryCode(recoveryCode), userId);
    return recoveryCode;
  }

  /** Choose a new password with the recovery code. Each code works once. */
  async recover({ login, recoveryCode, newPassword }) {
    const user = this.find(login);
    await this.limited(
      'recovery',
      login,
      user,
      'The username or recovery code is not correct.',
      async () => Boolean(user?.recovery_hash) && user.recovery_hash === hashRecoveryCode(recoveryCode),
    );
    await this.setPassword(user.id, newPassword);
    return { userId: user.id, recoveryCode: this.setNewRecoveryCode(user.id) };
  }

  async confirmPassword(userId, password) {
    const { password_hash: stored } = this.db.prepare('SELECT password_hash FROM users WHERE id = ?').get(userId);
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
    this.books.get(userId)?.close();
    this.books.delete(userId);
    rmSync(this.bookDir(userId), { recursive: true, force: true });
    this.db.prepare('DELETE FROM users WHERE id = ?').run(userId);
  }
}
