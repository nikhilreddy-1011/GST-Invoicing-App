import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { AppError, invalidField } from './errors.js';

export const CODE_MINUTES = 5;
const LIFETIME_MS = CODE_MINUTES * 60 * 1000;
// How long a new code can still be asked for, without typing everything again.
const REQUEST_MS = 30 * 60 * 1000;
const MAX_TRIES = 5;
const RESEND_AFTER_SECONDS = 60;

const WRONG = 'This code is not correct. Check it and try again.';
const EXPIRED = 'This code has expired or was already used. Ask for a new one.';
const TOO_MANY = 'Too many wrong codes. Ask for a new one.';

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

  /**
   * Remember a code and return it together with the id that the browser must send back.
   * A newer request for the same purpose and address replaces the older one.
   */
  async create({ purpose, email, userId = null, payload = {}, code = newCode() }) {
    const id = randomBytes(24).toString('base64url');
    await this.db.transaction(async (tx) => {
      await tx.run('DELETE FROM email_codes WHERE sent_at <= ? OR (purpose = ? AND email = ?)', [this.now() - REQUEST_MS, purpose, email]);
      await tx.run(
        `INSERT INTO email_codes (id, purpose, email, user_id, payload_json, code_hash, sent_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, purpose, email, userId, JSON.stringify(payload), hashCode(id, code).toString('hex'), this.now(), this.now() + LIFETIME_MS],
      );
    });
    return { id, code };
  }

  /** A request that has not expired, without using up a try. */
  async find(id, purpose) {
    const row = await this.db.get('SELECT * FROM email_codes WHERE id = ? AND purpose = ? AND expires_at > ?', [id, purpose, this.now()]);
    return row ? { email: row.email, userId: row.user_id, payload: JSON.parse(row.payload_json) } : null;
  }

  /** What the browser needs to show the next step. Never contains an emailed code. */
  challenge(id, extra = {}) {
    return { challenge: id, resendAfterSeconds: RESEND_AFTER_SECONDS, expiresInSeconds: CODE_MINUTES * 60, delivery: this.mailer.sends ? 'email' : 'terminal', ...extra };
  }

  /** `fixedCode` is only for testing on the developer's own computer: nothing is sent. */
  async start({ fixedCode, ...details }) {
    if (fixedCode) {
      const { id } = await this.create({ ...details, code: fixedCode, payload: { ...details.payload, development: true } });
      return this.challenge(id, { delivery: 'development' });
    }
    const { id, code } = await this.create(details);
    try {
      await this.mailer.sendCode(details.email, details.purpose, code);
    } catch (error) {
      await this.db.run('DELETE FROM email_codes WHERE id = ?', [id]);
      throw error;
    }
    return this.challenge(id);
  }

  async resend(id, { beforeSending, isDevelopment }) {
    const row = await this.db.get("SELECT * FROM email_codes WHERE id = ? AND purpose <> 'login-email' AND sent_at > ?", [id, this.now() - REQUEST_MS]);
    if (!row) throw new AppError(410, 'This request has expired. Start again.');
    const fixed = JSON.parse(row.payload_json).development === true;
    if (fixed && !isDevelopment) throw new AppError(410, 'This request has expired. Start again.');
    const wait = Math.ceil((row.sent_at + RESEND_AFTER_SECONDS * 1000 - this.now()) / 1000);
    if (wait > 0) throw new AppError(429, `Wait ${wait} seconds before you ask for a new code.`);
    // Claim this resend first, so that of two requests at the same moment only one sends.
    const claimedAt = this.now();
    const claim = await this.db.run('UPDATE email_codes SET sent_at = ? WHERE id = ? AND sent_at = ?', [claimedAt, id, row.sent_at]);
    if (claim.changes !== 1) throw new AppError(429, `Wait ${RESEND_AFTER_SECONDS} seconds before you ask for a new code.`);
    if (!fixed) {
      try {
        await beforeSending(row.email, row.purpose);
      } catch (error) {
        // Nothing was sent, so give the waiting time back.
        await this.db.run('UPDATE email_codes SET sent_at = ? WHERE id = ? AND sent_at = ?', [row.sent_at, id, claimedAt]);
        throw error;
      }
    }
    const code = newCode();
    const hash = fixed ? row.code_hash : hashCode(id, code).toString('hex');
    const renewed = await this.db.run('UPDATE email_codes SET code_hash = ?, tries = 0, sent_at = ?, expires_at = ? WHERE id = ?', [
      hash,
      this.now(),
      this.now() + LIFETIME_MS,
      id,
    ]);
    // The old code may have been used while we were busy.
    if (renewed.changes !== 1) throw new AppError(410, 'This request has expired. Start again.');
    if (fixed) return this.challenge(id, { delivery: 'development' });
    // A sign up for an address that already has an account gets the notice again, never a code.
    if (JSON.parse(row.payload_json).taken) await this.mailer.sendAccountExists(row.email);
    else await this.mailer.sendCode(row.email, row.purpose, code);
    return this.challenge(id);
  }

  /** Use up a code. Each try is counted before it is compared. */
  async redeem(id, purpose, code, userId = null, alongside = async () => {}) {
    const { row, refusal } = await this.db.transaction(async (tx) => {
      await tx.run('UPDATE email_codes SET tries = tries + 1 WHERE id = ?', [id]);
      const found = await tx.get('SELECT * FROM email_codes WHERE id = ? AND purpose = ? AND expires_at > ?', [id, purpose, this.now()]);
      // Returned, not thrown: throwing here would roll back and give the try back.
      if (!found || (userId !== null && found.user_id !== userId)) return { refusal: EXPIRED };
      if (found.tries > MAX_TRIES) return { refusal: TOO_MANY };
      if (!timingSafeEqual(Buffer.from(found.code_hash, 'hex'), hashCode(id, code))) {
        return { refusal: found.tries === MAX_TRIES ? TOO_MANY : WRONG };
      }
      await tx.run('DELETE FROM email_codes WHERE id = ?', [id]);
      // Only for the right code. If this throws, the code is not used up.
      await alongside(tx, found);
      return { row: found };
    });
    if (refusal) throw invalidField('code', refusal);
    return { email: row.email, userId: row.user_id, payload: JSON.parse(row.payload_json) };
  }
}
