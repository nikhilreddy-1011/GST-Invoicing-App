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
import { passwordProblem } from '../shared/password.js';
import { normalizePhone } from '../shared/phone.js';
import { Journal } from './recovery/journal.js';
import { hashPassword, isOldHash, passwordMatches } from './passwords.js';
import { BOOK_FILE, Store } from './store.js';

const SCHEMA = readSql('./accounts.sql');
const VERSION_2 = readSql('./migrations/accounts-2.sql');
const VERSION_3 = readSql('./migrations/accounts-3.sql');
const VERSION_4 = readSql('./migrations/accounts-4.sql');
const VERSION_5 = readSql('./migrations/accounts-5.sql');
const VERSION_6 = readSql('./migrations/accounts-6.sql');
const VERSION_7 = readSql('./migrations/accounts-7.sql');
const NEWEST = 7;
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
  5: async (db) => {
    await db.exec(VERSION_6);
    return 6;
  },
  6: async (db) => {
    await db.exec(VERSION_7);
    return 7;
  },
};

const MAX_WRONG_PASSWORDS = 5;
const LOCK_MS = 10 * 60 * 1000;

// Checked when the account is unknown, so that answer takes as long as a wrong password.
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
    const minutes = Math.ceil(seconds / 60);
    const wait = minutes > 120 ? plural(Math.ceil(minutes / 60), 'hour') : plural(minutes, 'minute');
    return new AppError(429, `${reason} Try again in ${wait}.`, {}, seconds);
  }

  /** Refuse when the count is used up, without counting anything. */
  async assertOpen(key, reason) {
    const current = await this.db.get('SELECT count, until FROM attempts WHERE key = ? AND until > ?', [key, this.now()]);
    if (current && current.count >= this.max) throw this.lockError(current.until, reason);
  }

  /** Take back one attempt that turned out not to count. */
  async giveBack(key) {
    await this.db.run('UPDATE attempts SET count = count - 1 WHERE key = ? AND count > 0', [key]);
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

  /** SQL that is true for a phone number whose owner was proved. */
  get phoneProved() {
    return "(phone_verified_at IS NOT NULL AND phone_verified_by = 'fast2sms')";
  }

  async any() {
    return Boolean(await this.db.get('SELECT 1 FROM users LIMIT 1'));
  }

  async user(id) {
    if (id === null || id === undefined) return null;
    const open = this.remote ? ` AND ${NOT_BEING_DELETED}` : '';
    const row = await this.db.get(
      `SELECT id, username, full_name, phone, ${this.phoneProved} AS phone_proved, email, email_verified_at FROM users WHERE id = ? AND ${NOT_DELETED}${open}`,
      [id],
    );
    if (!row) return null;
    return {
      id: row.id,
      username: row.username,
      fullName: row.full_name ?? '',
      phone: row.phone ?? '',
      phoneVerified: Boolean(row.phone && row.phone_proved),
      email: row.email ?? '',
      emailVerified: Boolean(row.email_verified_at),
    };
  }

  /**
   * For the tools of the person who runs the app: an email address, a phone number or the stored
   * username. A username cannot contain @ or start with +, so this never matches two accounts.
   */
  find(login) {
    const open = this.remote ? ` AND ${NOT_BEING_DELETED}` : '';
    const phone = normalizePhone(login);
    return this.db.get(
      `SELECT * FROM users WHERE (email = @login OR phone = @phone OR username = @login) AND ${NOT_DELETED}${open}
       ORDER BY (email IS @login OR phone IS @phone) DESC LIMIT 1`,
      { login, phone },
    );
  }

  /**
   * What a person may sign in with: the email address or a verified phone number. An account so old
   * that it has no address at all is the one exception, or it could never be opened again.
   */
  findForLogin(login) {
    const open = this.remote ? ` AND ${NOT_BEING_DELETED}` : '';
    const phone = normalizePhone(login);
    return this.db.get(
      `SELECT * FROM users WHERE (email = @login OR (phone = @phone AND ${this.phoneProved}) OR (email IS NULL AND username = @login)) AND ${NOT_DELETED}${open}`,
      { login, phone },
    );
  }

  /** An address that was typed in but never confirmed does not keep its real owner out. */
  async checkIsFree({ username, email, phone }, ownId = 0, db = this.db) {
    if (username && (await db.get('SELECT 1 FROM users WHERE username = ? AND id <> ?', [username, ownId]))) {
      throw invalidField('username', 'This username is taken. Choose another one or sign in.');
    }
    if (email && (await db.get('SELECT 1 FROM users WHERE email = ? AND email_verified_at IS NOT NULL AND id <> ?', [email, ownId]))) {
      throw invalidField('email', 'This email already has an account. Sign in instead.');
    }
    // A number that was only typed in does not keep its real owner out.
    if (phone && (await db.get(`SELECT 1 FROM users WHERE phone = ? AND ${this.phoneProved} AND id <> ?`, [phone, ownId]))) {
      throw invalidField('phone', 'This phone number already has an account. Sign in instead.');
    }
  }

  /** Without SMS nobody can prove a number, so the first account that typed it in keeps it. */
  async assertPhoneUnused(phone, db = this.db) {
    if (await db.get('SELECT 1 FROM users WHERE phone = ?', [phone])) {
      throw invalidField('phone', 'Another account here already uses this phone number.');
    }
  }

  async setName(userId, fullName) {
    await this.db.run('UPDATE users SET full_name = ? WHERE id = ?', [fullName, userId]);
  }

  /** Take a number away from accounts that never proved it, now that its owner has. */
  async releaseUnproved(phone, db) {
    await db.run(`UPDATE users SET phone = NULL, phone_verified_at = NULL, phone_verified_by = NULL WHERE phone = ? AND NOT COALESCE(${this.phoneProved}, 0)`, [phone]);
  }

  /** Store a number that was just proved by SMS. The old number stays until this succeeds. */
  async verifyPhone(userId, phone, provider, claim) {
    await this.db.transaction(async (tx) => {
      await claim(tx);
      await this.checkIsFree({ phone }, userId, tx);
      await tx.run('UPDATE users SET phone = NULL, phone_verified_at = NULL, phone_verified_by = NULL WHERE phone = ? AND id <> ?', [phone, userId]);
      await tx.run("UPDATE users SET phone = ?, phone_verified_at = datetime('now'), phone_verified_by = ? WHERE id = ?", [phone, provider, userId]);
    });
  }

  async releaseUnconfirmed(email, db = this.db) {
    await db.run('UPDATE users SET email = NULL WHERE email = ? AND email_verified_at IS NULL', [email]);
  }

  /**
   * Create an account whose email address is already confirmed. The account, its database and its
   * recovery code are saved together, or none of them is.
   */
  async create(person) {
    const recoveryCode = newRecoveryCode();
    try {
      return await this.insertAccount(person, recoveryCode);
    } catch (error) {
      if (error instanceof AppError || error.kind === 'constraint') throw error;
      // A connection can be lost just after everything was saved. The new recovery code shows
      // whether that happened. Nothing is written a second time.
      const saved = await this.db
        .get('SELECT id FROM users WHERE email = ? AND recovery_hash = ?', [person.email, hashRecoveryCode(recoveryCode)])
        .catch(() => {
          error.outcomeUnknown = true;
        });
      if (saved) return { userId: saved.id, recoveryCode };
      // Sent, not answered and not there yet: it can still arrive.
      if (error.commitUnknown) error.outcomeUnknown = true;
      throw error;
    }
  }

  insertAccount(
    { username = `user-${randomBytes(12).toString('hex')}`, fullName = null, phone = null, phoneVerifiedBy = null, claim, email, passwordHash },
    recoveryCode,
  ) {
    return this.db.transaction(async (tx) => {
      await claim?.(tx);
      await this.checkIsFree({ username, email, phone }, 0, tx);
      // Checked again here, because two people can sign up with one unproved number at the same moment.
      if (phone && !phoneVerifiedBy) await this.assertPhoneUnused(phone, tx);
      else if (phone) await this.releaseUnproved(phone, tx);
      await this.releaseUnconfirmed(email, tx);
      const { lastInsertRowid } = await tx.run(
        `INSERT INTO users (id, username, full_name, phone, phone_verified_at, phone_verified_by, email, email_verified_at, password_hash, recovery_hash)
         VALUES ((SELECT MAX(COALESCE(MAX(id), 0), ?) + 1 FROM users), ?, ?, ?, CASE WHEN ? IS NULL THEN NULL ELSE datetime('now') END, ?, ?, datetime('now'), ?, ?)`,
        [Math.max(0, ...this.removed), username, fullName, phone, phoneVerifiedBy, phoneVerifiedBy, email, passwordHash, hashRecoveryCode(recoveryCode)],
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
   * this login for 10 minutes. Email and phone of one account share the same count.
   * Passwords and recovery codes (`kind`) are counted apart, so that someone who is locked
   * out after guessing a forgotten password can still use the recovery code.
   */
  async limited(kind, login, user, wrongMessage, check) {
    const key = `${kind}:${user ? user.id : `unknown:${normalizePhone(login) ?? login.toLowerCase()}`}`;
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
    const user = await this.findForLogin(login);
    await this.limited('password', login, user, 'The email, phone number or password is not correct.', async () => {
      const matches = await passwordMatches(password, user?.password_hash ?? UNKNOWN_USER_HASH);
      return Boolean(user) && matches;
    });
    if (await this.journal?.isDeleted(user.uid)) throw new AppError(401, 'The email, phone number or password is not correct.');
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
    await tx.run('DELETE FROM phone_codes WHERE user_id = ?', [userId]);
    await tx.run('DELETE FROM password_resets WHERE user_id = ?', [userId]);
  }

  async setNewRecoveryCode(userId) {
    const recoveryCode = newRecoveryCode();
    await this.db.run('UPDATE users SET recovery_hash = ? WHERE id = ?', [hashRecoveryCode(recoveryCode), userId]);
    return recoveryCode;
  }

  /** Choose a new password with the recovery code. Each code works once. */
  async recover({ login, recoveryCode, newPassword }) {
    const user = await this.findForLogin(login);
    await this.limited(
      'recovery',
      login,
      user,
      'The email, phone number or recovery code is not correct.',
      async () => Boolean(user?.recovery_hash) && user.recovery_hash === hashRecoveryCode(recoveryCode),
    );
    // Checked against the account itself, now that the code showed whose it is. The code is kept.
    const problem = passwordProblem(newPassword, { email: user.email ?? '', phone: user.phone ?? '' });
    if (problem) throw invalidField('newPassword', problem);
    const passwordHash = await hashPassword(newPassword);
    const nextCode = newRecoveryCode();
    await this.db.transaction(async (tx) => {
      // Only the request that replaces the old code goes on, so one code cannot be used twice.
      const used = await tx.run('UPDATE users SET recovery_hash = ? WHERE id = ? AND recovery_hash = ?', [
        hashRecoveryCode(nextCode),
        user.id,
        user.recovery_hash,
      ]);
      if (used.changes !== 1) throw new AppError(401, 'The email, phone number or recovery code is not correct.');
      await this.savePassword(tx, user.id, passwordHash);
    });
    await this.limiter.clear(`password:${user.id}`);
    await this.noteSecurity(user.id, 'password changed with the recovery code');
    return { userId: user.id, recoveryCode: nextCode };
  }

  /**
   * The password of someone who is signed in, asked again before a sensitive change. All such
   * changes share one count, and the fifth wrong password locks them for 10 minutes.
   */
  async confirmPassword(userId, password) {
    const key = `current-password:${userId}`;
    await this.limiter.reserve(key, 'Too many wrong passwords.');
    const { password_hash: stored } = await this.db.get('SELECT password_hash FROM users WHERE id = ?', [userId]);
    if (!(await passwordMatches(password, stored))) throw invalidField('currentPassword', 'The current password is not correct.');
    await this.limiter.clear(key);
  }

  async hasEmail(email) {
    return Boolean(await this.db.get('SELECT 1 FROM users WHERE email = ? AND email_verified_at IS NOT NULL', [email]));
  }

  /**
   * For an account that never proved an email address. The address already on file may be
   * confirmed. Any other one also needs the recovery code that the account already has.
   */
  async proveNewAddress(userId, email, recoveryCode) {
    const user = await this.db.get('SELECT id, email, recovery_hash FROM users WHERE id = ?', [userId]);
    if (user.email && user.email.toLowerCase() === email.toLowerCase()) return;
    if (!recoveryCode) {
      throw invalidField('recoveryCode', 'Enter your recovery code to use this address. Without it, ask the person who runs this app.');
    }
    try {
      await this.limited(
        'recovery',
        String(userId),
        user,
        'The recovery code is not correct.',
        async () => Boolean(user.recovery_hash) && user.recovery_hash === hashRecoveryCode(recoveryCode),
      );
    } catch (error) {
      // 401 means "signed out" to the screens, and this person may be signed in.
      if (error.status === 401) throw invalidField('recoveryCode', error.message);
      throw error;
    }
  }

  /**
   * For the person who runs the app, after checking who is asking: put an address on an account
   * that has none proved. It still has to be confirmed by a code at the next sign in.
   */
  async setUnconfirmedEmail(userId, email) {
    await this.db.transaction(async (tx) => {
      const user = await tx.get('SELECT email_verified_at FROM users WHERE id = ?', [userId]);
      if (user.email_verified_at) throw new AppError(409, 'This account already has a confirmed email address.');
      await this.checkIsFree({ email }, userId, tx);
      await this.releaseUnconfirmed(email, tx);
      await tx.run('UPDATE users SET email = ? WHERE id = ?', [email, userId]);
      await tx.run('DELETE FROM email_codes WHERE user_id = ?', [userId]);
      await tx.run('DELETE FROM sessions WHERE user_id = ?', [userId]);
    });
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
