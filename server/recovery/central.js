// After the central database was put back from a backup: apply what happened since then, and
// keep away from anything the old copy can no longer be sure about.
import { randomBytes } from 'node:crypto';
import { userObjects } from '../books/remote.js';
import { scrub } from '../books/secrets.js';
import { hashPassword } from '../passwords.js';

/** `since` is when the backup was made. Returns a report for the person who runs the app. */
export async function recoverCentral(accounts, { since }) {
  const report = { deleted: 0, passwordsReset: [], restoredSince: [], quarantined: [], unreachable: [] };
  const { db, journal } = accounts;
  if (!journal) throw new Error('A central recovery needs the journal. Set TURSO_JOURNAL_URL, TURSO_JOURNAL_TOKEN and RECOVERY_KEY.');
  report.deleted = await accounts.reconcileDeletions();

  // Everyone signs in again, and old codes and links stop working.
  for (const table of ['sessions', 'email_codes', 'phone_codes', 'password_resets', 'attempts']) await db.run(`DELETE FROM ${table}`);

  const events = await journal.db.all("SELECT account, detail FROM events WHERE kind = 'security' AND at >= ?", [since]);
  for (const account of new Set(events.filter((event) => event.detail.startsWith('password')).map((event) => event.account))) {
    // The backup holds a password that was changed since. Neither it nor the old recovery code may work.
    const changed = await db.run('UPDATE users SET password_hash = ?, recovery_hash = NULL WHERE uid = ?', [
      await hashPassword(randomBytes(32).toString('hex')),
      account,
    ]);
    if (changed.changes) report.passwordsReset.push(account);
  }
  report.restoredSince = [...new Set(events.filter((event) => event.detail === 'backup restored').map((event) => event.account))];

  if (accounts.remote) await quarantine(accounts, report);
  return report;
}

/** A database that the old records call empty, or someone else's, is not handed out or changed. */
async function quarantine(accounts, report) {
  const { pool, remote, db } = accounts;
  for (const slot of await db.all("SELECT * FROM book_slots WHERE state <> 'wiping' ORDER BY id")) {
    let reason = '';
    try {
      const book = await remote.connectTo(slot);
      try {
        const objects = await userObjects(book);
        if (slot.state === 'assigned') {
          const owner = objects.some(({ name }) => name === '_owner') ? await book.get('SELECT user_id, claim FROM _owner WHERE id = 1') : null;
          if (slot.prepared && (!owner || owner.user_id !== slot.user_id || owner.claim !== slot.claim)) reason = 'owned by someone the records do not know';
        } else if (objects.length) {
          reason = 'holds data although the records call it empty';
        }
      } finally {
        await book.close();
      }
    } catch (error) {
      report.unreachable.push(slot.name);
      reason = `could not be checked: ${scrub(error.code ?? error.name)}`;
    }
    if (!reason) continue;
    if (slot.state === 'reserved') await pool.release(slot.reserved_for);
    await db.run('INSERT OR REPLACE INTO quarantined_slots (slot_id, reason) VALUES (?, ?)', [slot.id, reason]);
    report.quarantined.push({ name: slot.name, reason });
  }
}
