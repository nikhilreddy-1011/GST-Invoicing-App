import { createHash, randomBytes } from 'node:crypto';

export const RESET_MINUTES = 15;

const hashToken = (token) => createHash('sha256').update(token).digest('hex');

/** Single-use links for choosing a new password. A new link replaces the older one. */
export class PasswordResets {
  constructor(db, { now = Date.now } = {}) {
    this.db = db;
    this.now = now;
  }

  create(userId) {
    const token = randomBytes(32).toString('base64url');
    this.db.prepare('DELETE FROM password_resets WHERE expires_at <= ?').run(this.now());
    this.db
      .prepare('INSERT OR REPLACE INTO password_resets (token_hash, user_id, expires_at) VALUES (?, ?, ?)')
      .run(hashToken(token), userId, this.now() + RESET_MINUTES * 60 * 1000);
    return token;
  }

  /** The account a link belongs to, or null if it is wrong, old or already used. */
  userId(token) {
    const row = this.db.prepare('SELECT user_id FROM password_resets WHERE token_hash = ? AND expires_at > ?').get(hashToken(token), this.now());
    return row?.user_id ?? null;
  }

  /** Use up a link. Only the first of two requests at the same moment gets true. */
  consume(token) {
    return this.db.prepare('DELETE FROM password_resets WHERE token_hash = ? AND expires_at > ?').run(hashToken(token), this.now()).changes === 1;
  }
}
