import { createHash, randomBytes } from 'node:crypto';

export const RESET_MINUTES = 15;

const hashToken = (token) => createHash('sha256').update(token).digest('hex');

/** Single-use links for choosing a new password. A new link replaces the older one. */
export class PasswordResets {
  constructor(db, { now = Date.now } = {}) {
    this.db = db;
    this.now = now;
  }

  async create(userId) {
    const token = randomBytes(32).toString('base64url');
    await this.db.transaction(async (tx) => {
      await tx.run('DELETE FROM password_resets WHERE expires_at <= ?', [this.now()]);
      await tx.run('INSERT OR REPLACE INTO password_resets (token_hash, user_id, expires_at) VALUES (?, ?, ?)', [
        hashToken(token),
        userId,
        this.now() + RESET_MINUTES * 60 * 1000,
      ]);
    });
    return token;
  }

  /** The account a link belongs to, or null if it is wrong, old or already used. */
  async userId(token) {
    const row = await this.db.get('SELECT user_id FROM password_resets WHERE token_hash = ? AND expires_at > ?', [hashToken(token), this.now()]);
    return row?.user_id ?? null;
  }

  /** Use up a link. Only the first of two requests at the same moment gets true. */
  async consume(token) {
    const { changes } = await this.db.run('DELETE FROM password_resets WHERE token_hash = ? AND expires_at > ?', [hashToken(token), this.now()]);
    return changes === 1;
  }
}
