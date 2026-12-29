// Which business database belongs to whom. Every change is one write transaction on the
// central database, so two requests can never be given the same database.
import { randomBytes } from 'node:crypto';
import { AppError } from '../errors.js';
import { readSql } from '../migrate.js';
import { seal, unseal } from './secrets.js';

const SCHEMA = readSql('./books/pool.sql');
// A code lasts 5 minutes. Asking for a new one starts this time again.
export const RESERVATION_MS = 10 * 60 * 1000;

const FREE = `state = 'free', role = NULL, user_id = NULL, claim = NULL, prepared = 0, reserved_for = NULL, reserved_until = NULL`;

/** Keep a database away from everyone, for good. */
export async function quarantine(tx, slotId, reason) {
  await tx.run(
    `UPDATE book_slots SET state = 'free', role = NULL, user_id = NULL, claim = NULL, prepared = 0, reserved_for = NULL, reserved_until = NULL
     WHERE id = ?`,
    [slotId],
  );
  await tx.run('INSERT OR REPLACE INTO quarantined_slots (slot_id, reason) VALUES (?, ?)', [slotId, reason]);
}

const poolFull = () => new AppError(503, 'No new accounts can be made at the moment, because all places are taken. Ask the person who runs this app.');

export class SlotPool {
  constructor(db, { tokenKey, now = Date.now }) {
    this.db = db;
    this.tokenKey = tokenKey;
    this.now = now;
  }

  async install() {
    await this.db.transaction((tx) => tx.exec(SCHEMA));
  }

  /** Add a database that already exists, or store a new token for one that is registered. */
  register({ name, url, token }) {
    const sealed = seal(this.tokenKey, token, url);
    return this.db.transaction(async (tx) => {
      const known = await tx.get('SELECT id, name, url FROM book_slots WHERE name = ? OR url = ?', [name, url]);
      if (!known) {
        await tx.run('INSERT INTO book_slots (name, url, token_sealed) VALUES (?, ?, ?)', [name, url, sealed]);
        return 'added';
      }
      if (known.name !== name || known.url !== url) throw new Error(`${name} does not match the database already registered as ${known.name}.`);
      await tx.run('UPDATE book_slots SET token_sealed = ? WHERE id = ?', [sealed, known.id]);
      return 'updated';
    });
  }

  token(slot) {
    return unseal(this.tokenKey, slot.token_sealed, slot.url);
  }

  async releaseExpired(tx) {
    await tx.run(`UPDATE book_slots SET ${FREE} WHERE state = 'reserved' AND reserved_until <= ?`, [this.now()]);
  }

  async takeFree(tx) {
    await this.releaseExpired(tx);
    const free = await tx.get("SELECT id FROM book_slots WHERE state = 'free' AND id NOT IN (SELECT slot_id FROM quarantined_slots) ORDER BY id LIMIT 1");
    if (!free) throw poolFull();
    return free.id;
  }

  /** Refuses early when every place is taken. Nothing is held. */
  assertAvailable() {
    return this.db.transaction(async (tx) => {
      await this.takeFree(tx);
    });
  }

  /**
   * Hold one database for a sign up whose email address is proved. One per email address.
   * `until` is when the sign up can no longer be finished.
   */
  reserve(email, until) {
    return this.db.transaction((tx) => this.reserveIn(tx, email, until));
  }

  /** As `reserve`, as part of a transaction that the caller has open. */
  async reserveIn(tx, email, until = this.now() + RESERVATION_MS) {
    await this.releaseExpired(tx);
    const held = await tx.get('SELECT id FROM book_slots WHERE reserved_for = ?', [email]);
    const id = held?.id ?? (await this.takeFree(tx));
    const taken = await tx.run("UPDATE book_slots SET state = 'reserved', reserved_for = ?, reserved_until = ? WHERE id = ? AND state = ?", [
      email,
      until,
      id,
      held ? 'reserved' : 'free',
    ]);
    if (taken.changes !== 1) throw poolFull();
    return id;
  }

  async release(email) {
    await this.db.run(`UPDATE book_slots SET ${FREE} WHERE state = 'reserved' AND reserved_for = ?`, [email]);
  }

  /** Part of the transaction that creates the account: both happen, or neither. */
  async assign(tx, userId, email, role = 'active') {
    // A database given to an account on its way out would never be emptied.
    if (await tx.get('SELECT 1 FROM account_deletions WHERE user_id = ?', [userId])) throw new AppError(409, 'This account is being deleted.');
    const held = email ? await tx.get("SELECT id FROM book_slots WHERE state = 'reserved' AND reserved_for = ?", [email]) : null;
    const id = held?.id ?? (await this.takeFree(tx));
    // An expired reservation that nobody else has taken yet still counts as this person's.
    const taken = await tx.run(
      `UPDATE book_slots SET state = 'assigned', role = ?, user_id = ?, claim = ?, reserved_for = NULL, reserved_until = NULL
       WHERE id = ? AND state IN ('free', 'reserved')`,
      [role, userId, randomBytes(16).toString('hex'), id],
    );
    if (taken.changes !== 1) throw poolFull();
    return id;
  }

  /** A second database for an account, to restore a backup into. */
  assignSpare(userId) {
    return this.db.transaction((tx) => this.assign(tx, userId, null, 'spare'));
  }

  activeSlot(userId) {
    return this.db.get("SELECT * FROM book_slots WHERE user_id = ? AND role = 'active' AND state = 'assigned'", [userId]);
  }

  async markPrepared({ id, claim }) {
    await this.db.run('UPDATE book_slots SET prepared = 1 WHERE id = ? AND claim = ?', [id, claim]);
  }

  /** Only for a database that has been checked to be empty. */
  async free({ id, claim }) {
    await this.db.run(`UPDATE book_slots SET ${FREE} WHERE id = ? AND claim = ? AND state = 'wiping'`, [id, claim]);
  }

  async counts() {
    await this.db.transaction((tx) => this.releaseExpired(tx));
    const counts = { free: 0, reserved: 0, assigned: 0, wiping: 0 };
    for (const row of await this.db.all('SELECT state, COUNT(*) AS n FROM book_slots GROUP BY state')) counts[row.state] = row.n;
    // A database that is set aside is not a free place.
    const aside = await this.db.get("SELECT COUNT(*) AS n FROM book_slots WHERE state = 'free' AND id IN (SELECT slot_id FROM quarantined_slots)");
    if (aside.n) Object.assign(counts, { free: counts.free - aside.n, quarantined: aside.n });
    return counts;
  }
}
