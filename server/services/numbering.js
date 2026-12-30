import { conflict } from '../errors.js';
import { currentRequest } from '../recovery/numbering.js';
import { financialYear } from '../../shared/dates.js';

/** INV/26-27/0001. GST allows at most 16 characters, which a 4-letter prefix and 5 digits just reach. */
export const formatNumber = (prefix, fy, seq) => `${prefix}/${fy}/${String(seq).padStart(4, '0')}`;

/**
 * Take the next number for a document. Call this inside the transaction that
 * saves the document: if saving fails, the number is given back and no gap appears.
 *
 * With a journal, the number is also recorded there before the document is committed. A number
 * the journal already knows is never given to another request, even after a restore.
 */
export async function takeNextNumber(db, document, prefix, date) {
  const fy = financialYear(date);
  const series = (await db.get('SELECT prefix FROM recovery_series WHERE document = ?', [document]))?.prefix ?? prefix;
  const { ledger, requestId } = currentRequest();
  const last = (await db.get('SELECT last_seq FROM counters WHERE document = ? AND fy = ?', [document, fy]))?.last_seq ?? 0;
  let seq = last + 1;
  let reserve = false;
  let head;
  if (ledger) {
    const known = await ledger.journal.numbers(ledger.account, document, fy, requestId || null);
    const { held, highest } = known;
    head = known.head;
    if (held !== null && held > last) {
      seq = held;
    } else {
      seq = Math.max(last, highest) + 1;
      reserve = true;
    }
    if (seq > last + 1) {
      await db.run('INSERT OR IGNORE INTO skipped_numbers (document, fy, first, last, prefix, on_date) VALUES (?, ?, ?, ?, ?, ?)', [
        document,
        fy,
        last + 1,
        seq - 1,
        series,
        date,
      ]);
    }
  }
  if (seq > 99999) throw conflict('This financial year has used all 99,999 numbers.');
  if (reserve) await ledger.journal.append(ledger.account, { kind: 'reserve', requestId, document, fy, seq, detail: formatNumber(series, fy, seq) }, head);
  await db.run(
    `INSERT INTO counters (document, fy, last_seq) VALUES (?, ?, ?)
       ON CONFLICT (document, fy) DO UPDATE SET last_seq = excluded.last_seq`,
    [document, fy, seq],
  );
  return { fy, seq, number: formatNumber(series, fy, seq) };
}

/** For a business that starts using the app in the middle of a year. */
export async function setFirstInvoiceNumber(db, date, nextNumber) {
  const fy = financialYear(date);
  await db.transaction(async (tx) => {
    if (await tx.get('SELECT 1 FROM invoices WHERE fy = ? LIMIT 1', [fy])) {
      throw conflict('The first number can only be set before the first invoice of the financial year.');
    }
    const used = (await tx.get("SELECT MAX(last) AS last FROM skipped_numbers WHERE document = 'invoice' AND fy = ?", [fy]))?.last ?? 0;
    if (nextNumber <= used) throw conflict(`Numbers up to ${used} were already used this year. Choose ${used + 1} or higher.`);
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
  const series = (await db.get("SELECT prefix FROM recovery_series WHERE document = 'invoice'"))?.prefix ?? prefix;
  return { fy, seq: last + 1, number: formatNumber(series, fy, last + 1), started };
}
