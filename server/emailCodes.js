import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { AppError, invalidField } from './errors.js';

const LIFETIME_MS = 10 * 60 * 1000;
const MAX_TRIES = 5;
const RESEND_AFTER_SECONDS = 60;

const WRONG = 'This code is not correct or no longer works. Check it, or ask for a new one.';

// The id is long and random, so it also keeps the short code's hash from being looked up in a list.
const hashCode = (id, code) => createHash('sha256').update(`${id}:${code}`).digest();
const newCode = () => String(randomInt(1_000_000)).padStart(6, '0');

/** Six-digit codes that prove someone can read an email address. */
export class EmailCodes {
  constructor(db, mailer, { now = Date.now } = {}) {
    this.db = db;
    this.mailer = mailer;
    this.now = now;
  }

  /** Remember a code and return it together with the id that the browser must send back. */
  create({ purpose, email, userId = null, payload = {} }) {
    const id = randomBytes(24).toString('base64url');
    const code = newCode();
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM email_codes WHERE expires_at <= ? OR (purpose = ? AND email = ?)').run(this.now(), purpose, email);
      this.db
        .prepare(
          `INSERT INTO email_codes (id, purpose, email, user_id, payload_json, code_hash, sent_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, purpose, email, userId, JSON.stringify(payload), hashCode(id, code).toString('hex'), this.now(), this.now() + LIFETIME_MS);
    })();
    return { id, code };
  }

  /** What the browser needs to show the next step. Never contains the code. */
  challenge(id) {
    return { challenge: id, resendAfterSeconds: RESEND_AFTER_SECONDS, delivery: this.mailer.sends ? 'email' : 'terminal' };
  }

  async start(details) {
    const { id, code } = this.create(details);
    try {
      await this.mailer.sendCode(details.email, details.purpose, code);
    } catch (error) {
      this.db.prepare('DELETE FROM email_codes WHERE id = ?').run(id);
      throw error;
    }
    return this.challenge(id);
  }

  async resend(id, beforeSending) {
    const row = this.db.prepare('SELECT purpose, email, user_id, sent_at FROM email_codes WHERE id = ? AND expires_at > ?').get(id, this.now());
    if (!row) throw new AppError(410, 'This request has expired. Start again.');
    const wait = Math.ceil((row.sent_at + RESEND_AFTER_SECONDS * 1000 - this.now()) / 1000);
    if (wait > 0) throw new AppError(429, `Wait ${wait} seconds before you ask for a new code.`);
    // A password request for an unknown account looks the same, but sends nothing.
    const isForShow = row.purpose === 'reset-password' && row.user_id === null;
    if (!isForShow) beforeSending(row.email);
    const code = newCode();
    this.db
      .prepare('UPDATE email_codes SET code_hash = ?, tries = 0, sent_at = ?, expires_at = ? WHERE id = ?')
      .run(hashCode(id, code).toString('hex'), this.now(), this.now() + LIFETIME_MS, id);
    if (!isForShow) await this.mailer.sendCode(row.email, row.purpose, code);
    return this.challenge(id);
  }

  /**
   * Use up a code. Each try is counted before it is compared, and the answer is the same for
   * a wrong, an old and an unknown request, so it gives nothing away.
   */
  redeem(id, purpose, code, userId = null) {
    const row = this.db.transaction(() => {
      this.db.prepare('UPDATE email_codes SET tries = tries + 1 WHERE id = ?').run(id);
      return this.db
        .prepare('SELECT * FROM email_codes WHERE id = ? AND purpose = ? AND expires_at > ? AND tries <= ?')
        .get(id, purpose, this.now(), MAX_TRIES);
    })();
    const matches = row && timingSafeEqual(Buffer.from(row.code_hash, 'hex'), hashCode(id, code));
    if (!matches || (userId !== null && row.user_id !== userId)) throw invalidField('code', WRONG);
    this.db.prepare('DELETE FROM email_codes WHERE id = ?').run(id);
    return { email: row.email, userId: row.user_id, payload: JSON.parse(row.payload_json) };
  }
}
