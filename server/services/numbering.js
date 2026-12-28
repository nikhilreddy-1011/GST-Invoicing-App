import { conflict } from '../errors.js';
import { financialYear } from '../../shared/dates.js';

/** INV/26-27/0001. GST allows at most 16 characters, which a 4-letter prefix and 5 digits just reach. */
export const formatNumber = (prefix, fy, seq) => `${prefix}/${fy}/${String(seq).padStart(4, '0')}`;

/**
 * Take the next number for a document. Call this inside the transaction that
 * saves the document: if saving fails, the number is given back and no gap appears.
 */
export async function takeNextNumber(db, document, prefix, date) {
  const fy = financialYear(date);
  const { last_seq: seq } = await db.get(
    `INSERT INTO counters (document, fy, last_seq) VALUES (?, ?, 1)
       ON CONFLICT (document, fy) DO UPDATE SET last_seq = last_seq + 1
       RETURNING last_seq`,
    [document, fy],
  );
  if (seq > 99999) throw conflict('This financial year has used all 99,999 numbers.');
  return { fy, seq, number: formatNumber(prefix, fy, seq) };
}

/** For a business that starts using the app in the middle of a year. */
export async function setFirstInvoiceNumber(db, date, nextNumber) {
  const fy = financialYear(date);
  await db.transaction(async (tx) => {
    if (await tx.get('SELECT 1 FROM invoices WHERE fy = ? LIMIT 1', [fy])) {
      throw conflict('The first number can only be set before the first invoice of the financial year.');
    }
    await tx.run(
      `INSERT INTO counters (document, fy, last_seq) VALUES ('invoice', ?, ?)
       ON CONFLICT (document, fy) DO UPDATE SET last_seq = excluded.last_seq`,
      [fy, nextNumber - 1],
    );
  });
}

export async function nextInvoiceNumber(db, prefix, date) {
  const fy = financialYear(date);
  const last = (await db.get("SELECT last_seq FROM counters WHERE document = 'invoice' AND fy = ?", [fy]))?.last_seq ?? 0;
  const started = Boolean(await db.get('SELECT 1 FROM invoices WHERE fy = ? LIMIT 1', [fy]));
  return { fy, seq: last + 1, number: formatNumber(prefix, fy, last + 1), started };
}
