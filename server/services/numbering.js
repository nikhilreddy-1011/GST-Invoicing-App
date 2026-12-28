import { conflict } from '../errors.js';
import { financialYear } from '../../shared/dates.js';

/** INV/26-27/0001. GST allows at most 16 characters, which a 4-letter prefix and 5 digits just reach. */
export const formatNumber = (prefix, fy, seq) => `${prefix}/${fy}/${String(seq).padStart(4, '0')}`;

/**
 * Take the next number for a document. Call this inside the transaction that
 * saves the document: if saving fails, the number is given back and no gap appears.
 */
export function takeNextNumber(db, document, prefix, date) {
  const fy = financialYear(date);
  const { last_seq: seq } = db
    .prepare(
      `INSERT INTO counters (document, fy, last_seq) VALUES (?, ?, 1)
       ON CONFLICT (document, fy) DO UPDATE SET last_seq = last_seq + 1
       RETURNING last_seq`,
    )
    .get(document, fy);
  if (seq > 99999) throw conflict('This financial year has used all 99,999 numbers.');
  return { fy, seq, number: formatNumber(prefix, fy, seq) };
}

/** For a business that starts using the app in the middle of a year. */
export function setFirstInvoiceNumber(db, date, nextNumber) {
  const fy = financialYear(date);
  db.transaction(() => {
    if (db.prepare('SELECT 1 FROM invoices WHERE fy = ? LIMIT 1').get(fy)) {
      throw conflict('The first number can only be set before the first invoice of the financial year.');
    }
    db.prepare(
      `INSERT INTO counters (document, fy, last_seq) VALUES ('invoice', ?, ?)
       ON CONFLICT (document, fy) DO UPDATE SET last_seq = excluded.last_seq`,
    ).run(fy, nextNumber - 1);
  })();
}

export function nextInvoiceNumber(db, prefix, date) {
  const fy = financialYear(date);
  const last = db.prepare("SELECT last_seq FROM counters WHERE document = 'invoice' AND fy = ?").get(fy)?.last_seq ?? 0;
  const started = Boolean(db.prepare('SELECT 1 FROM invoices WHERE fy = ? LIMIT 1').get(fy));
  return { fy, seq: last + 1, number: formatNumber(prefix, fy, last + 1), started };
}
