// The sample business that a new owner can choose to look around in.
import { loadSampleData } from '../../scripts/fixtures/sample-book.js';
import { conflict } from '../errors.js';
import { SAMPLE_REASON } from '../../shared/sample.js';

export { loadSampleData };

/** True only for a book in which nothing was entered yet. */
export async function isUnused(db) {
  const { used } = await db.get(
    `SELECT EXISTS (SELECT 1 FROM business) OR EXISTS (SELECT 1 FROM customers) OR EXISTS (SELECT 1 FROM items)
       OR EXISTS (SELECT 1 FROM activity) AS used`,
  );
  return !used;
}

/**
 * Whether a book was started with the sample. The sample is always the first thing in a book, and
 * its written reasons are in a table from which nothing is ever removed, so the first rows tell.
 */
export async function hasSample(db) {
  return Boolean(await db.get('SELECT 1 FROM rate_confirmations WHERE id <= 10 AND reason = ? LIMIT 1', [SAMPLE_REASON]));
}

/**
 * Add the sample to an unused book. All of it is saved or nothing, so this can be tried again. A book
 * that holds anything is refused, which also stops a second sample.
 */
export async function addSample(db, today) {
  if (!(await isUnused(db))) throw conflict('Your book already has records, so the sample was not added.');
  try {
    await loadSampleData(db, today);
  } catch (error) {
    // The answer of the database can be lost after it saved everything, or another request was first.
    if (await hasSample(db)) return;
    throw error;
  }
}
