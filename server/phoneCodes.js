// The waiting SMS codes. The provider checks only the latest code of a number, so there is one
// waiting request per number, and only one check of it at a time.
import { randomBytes } from 'node:crypto';
import { AppError, invalidField } from './errors.js';
import { SMS_MINUTES } from './sms.js';

const LIFETIME_MS = SMS_MINUTES * 60 * 1000;
const RESEND_AFTER_SECONDS = 60;
const MAX_TRIES = 5;
// The first SMS and two more.
const MAX_SENDS = 3;

const WRONG = 'This code is not correct. Check it and try again.';
const EXPIRED = 'This code has expired or was already used. Start again.';
const TOO_MANY = 'Too many wrong codes. Start again.';

const waitError = (seconds) => new AppError(429, `Wait ${seconds} seconds before you ask for a new code.`);
const gone = () => new AppError(410, 'This request has expired. Start again.');

export const maskPhone = (phone) => `${phone.slice(0, 3)}******${phone.slice(-4)}`;

export class PhoneCodes {
  constructor(db, sms, { now = Date.now } = {}) {
    this.db = db;
    this.sms = sms;
    this.now = now;
  }

  find(id) {
    return this.db.get('SELECT * FROM phone_codes WHERE id = ? AND expires_at > ?', [id, this.now()]);
  }

  /** Throws while someone else is waiting for a code on this number, or it is too soon to send again. */
  async assertFree(phone, owner, db = this.db) {
    const row = await db.get('SELECT owner, sent_at, expires_at, checking FROM phone_codes WHERE phone = ? AND expires_at > ?', [phone, this.now()]);
    if (!row) return;
    if (row.owner !== owner || row.checking) {
      const minutes = Math.max(1, Math.ceil((row.expires_at - this.now()) / 60_000));
      throw new AppError(429, `A code for this number is already waiting. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`);
    }
    const wait = this.wait(row);
    if (wait > 0) throw waitError(wait);
  }

  wait({ sent_at: sentAt }) {
    return Math.max(0, Math.ceil((sentAt + RESEND_AFTER_SECONDS * 1000 - this.now()) / 1000));
  }

  /** Claim the number. Nothing is sent yet. */
  create({ purpose, phone, owner, userId = null, payload = {} }) {
    const id = randomBytes(24).toString('base64url');
    return this.db.transaction(async (tx) => {
      await tx.run('DELETE FROM phone_codes WHERE expires_at <= ?', [this.now()]);
      await this.assertFree(phone, owner, tx);
      await tx.run('DELETE FROM phone_codes WHERE phone = ? OR (owner = ? AND checking = 0)', [phone, owner]);
      await tx.run(
        `INSERT INTO phone_codes (id, purpose, phone, user_id, owner, payload_json, sent_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, purpose, phone, userId, owner, JSON.stringify(payload), this.now(), this.now() + LIFETIME_MS],
      );
      return id;
    });
  }

  /** The first SMS of a request. If it fails, it can be asked for again at once. */
  async send(id, req) {
    const row = await this.find(id);
    if (!row) throw gone();
    try {
      await this.sms.send(row.phone, req);
    } catch (error) {
      await this.db.run('UPDATE phone_codes SET sent_at = 0 WHERE id = ?', [id]);
      throw error;
    }
    await this.db.run('UPDATE phone_codes SET sends = 1, sent_at = ? WHERE id = ?', [this.now(), id]);
  }

  /** What the browser needs to show the next step. Never contains the code. */
  async challenge(id) {
    const row = await this.find(id);
    if (!row) throw gone();
    return {
      challenge: id,
      phone: maskPhone(row.phone),
      resendAfterSeconds: row.sends ? this.wait(row) : 0,
      expiresInSeconds: Math.ceil((row.expires_at - this.now()) / 1000),
      delivery: this.sms.delivery,
    };
  }

  /** The provider sends the same code again, so the five minutes are not started afresh. */
  async resend(id, req, beforeSending) {
    const row = await this.find(id);
    if (!row) throw gone();
    if (row.sends >= MAX_SENDS) throw new AppError(429, 'No more codes can be sent for this request. Start again.');
    if (this.wait(row) > 0) throw waitError(this.wait(row));
    const claim = await this.db.run('UPDATE phone_codes SET sends = sends + 1, sent_at = ? WHERE id = ? AND sends = ? AND sent_at = ? AND checking = 0', [
      this.now(),
      id,
      row.sends,
      row.sent_at,
    ]);
    if (claim.changes !== 1) throw waitError(RESEND_AFTER_SECONDS);
    try {
      await beforeSending(row);
      // With no successful first SMS there is nothing to repeat.
      await (row.sends ? this.sms.resend(row.phone, req) : this.sms.send(row.phone, req));
    } catch (error) {
      await this.db.run('UPDATE phone_codes SET sends = ?, sent_at = ? WHERE id = ?', [row.sends, row.sent_at, id]);
      throw error;
    }
    return this.challenge(id);
  }

  /**
   * Check a code with the provider. `complete(row, claim)` does what was asked for; it must call
   * `claim(tx)` inside its transaction, so that one request can be used only once.
   * `ended(row)` runs when the request can never succeed any more.
   */
  async verify({ id, purpose, code, userId = null, req, complete, ended = async () => {} }) {
    const row = await this.find(id);
    if (!row || row.purpose !== purpose || (userId !== null && row.user_id !== userId)) throw invalidField('code', EXPIRED);
    // Counted and locked before the provider is asked, so that two requests cannot both pass.
    const claimed = await this.db.run(
      'UPDATE phone_codes SET checking = 1, tries = tries + 1 WHERE id = ? AND checking = 0 AND sends > 0 AND tries < ? AND expires_at > ?',
      [id, MAX_TRIES, this.now()],
    );
    if (claimed.changes !== 1) {
      const now = await this.find(id);
      if (now?.checking) throw new AppError(409, 'This code is being checked already.');
      throw invalidField('code', now && !now.sends ? 'No SMS was sent yet. Press Resend.' : EXPIRED);
    }
    const remove = async () => {
      await this.db.run('DELETE FROM phone_codes WHERE id = ?', [id]);
      await ended(row);
    };
    let result;
    try {
      result = await this.sms.verify(row.phone, code, req);
    } catch (error) {
      // The code was not judged, so the try is given back.
      await this.db.run('UPDATE phone_codes SET checking = 0, tries = tries - 1 WHERE id = ?', [id]);
      throw error;
    }
    if (result === 'wrong' && row.tries + 1 < MAX_TRIES) {
      await this.db.run('UPDATE phone_codes SET checking = 0 WHERE id = ?', [id]);
      throw invalidField('code', WRONG);
    }
    if (result !== 'ok') {
      await remove();
      throw invalidField('code', result === 'wrong' ? TOO_MANY : EXPIRED);
    }
    const claim = async (tx) => {
      const used = await tx.run('DELETE FROM phone_codes WHERE id = ? AND checking = 1', [id]);
      if (used.changes !== 1) throw invalidField('code', EXPIRED);
    };
    try {
      return await complete(row, claim);
    } catch (error) {
      await remove();
      throw error;
    }
  }
}
