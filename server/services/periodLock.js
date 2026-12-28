import { invalidField, conflict } from '../errors.js';
import { formatDate } from '../../shared/dates.js';
import { record } from './activity.js';

const lockedUntil = async (db) => (await db.get('SELECT locked_until FROM business WHERE id = 1'))?.locked_until ?? '';

/**
 * After a return is filed, its month should not change any more. This refuses a new or
 * cancelled document in a locked month. `field` is set when the user can choose another date.
 */
export async function checkMonthIsOpen(db, date, field) {
  const limit = await lockedUntil(db);
  if (!limit || date > limit) return;
  const message = `Your books are locked until ${formatDate(limit)}.`;
  if (field) throw invalidField(field, `${message} Choose a later date, or unlock the month in GST summary.`);
  throw conflict(`${message} Create a credit note with a later date, or unlock the month in GST summary.`);
}

export async function setLock(db, date, today) {
  if (date > today) throw invalidField('lockedUntil', 'A month can be locked only after it has ended.');
  await db.transaction(async (tx) => {
    const saved = await tx.run('UPDATE business SET locked_until = ? WHERE id = 1', [date]);
    if (saved.changes === 0) throw conflict('Save your business details first.');
    await record(tx, date ? 'Books locked' : 'Books unlocked', date ? `Until ${formatDate(date)}` : 'All months');
  });
}
