// A new number series. Needed after a recovery that may have lost numbers: the old series is
// left alone, so a number that was already given to a customer can never appear twice.
export const SERIES_LETTERS = { invoice: 'R', credit_note: 'C', quotation: 'Q', debit_note: 'D' };
export const DOCUMENT_TABLES = { invoice: 'invoices', credit_note: 'credit_notes', quotation: 'quotations', debit_note: 'debit_notes' };
const CODE = /^[RCQD]-([0-9A-Z]{2})(?:\/|$)/;

/** The next two-character code after every one that appears in these numbers and prefixes. */
export function nextSeries(texts, atLeast = 1) {
  const used = texts.map((text) => CODE.exec(text)?.[1]).filter(Boolean);
  const next = Math.max(atLeast - 1, 0, ...used.map((code) => parseInt(code, 36))) + 1;
  if (next > 36 * 36 - 1) throw new Error('All recovery series codes are used up.');
  return next.toString(36).toUpperCase().padStart(2, '0');
}

/**
 * Accept the journal as it is now and start new series. `atLeast` is for the case where the
 * journal itself lost history: give a code higher than any on a document that was sent out.
 */
export async function declareRecovery(accounts, userId, reason, { atLeast = 1 } = {}) {
  if (!accounts.journal) throw new Error('A recovery needs the journal. Set RECOVERY_KEY.');
  const account = await accounts.uid(userId);
  const book = await accounts.book(userId);
  const known = [
    ...(await accounts.journal.db.all("SELECT detail AS text FROM events WHERE account = ? AND kind = 'reserve'", [account])),
    ...(await book.db.all('SELECT prefix AS text FROM recovery_series')),
  ];
  for (const table of Object.values(DOCUMENT_TABLES)) known.push(...(await book.db.all(`SELECT number AS text FROM ${table}`)));
  const code = nextSeries(
    known.map(({ text }) => text),
    atLeast,
  );

  await accounts.journal.declare(account, `${reason} (series ${code})`);
  const series = Object.fromEntries(Object.entries(SERIES_LETTERS).map(([document, letter]) => [document, `${letter}-${code}`]));
  await book.db.transaction(async (tx) => {
    for (const [document, prefix] of Object.entries(series)) {
      await tx.run('INSERT INTO recovery_series (document, prefix) VALUES (?, ?) ON CONFLICT (document) DO UPDATE SET prefix = excluded.prefix', [
        document,
        prefix,
      ]);
    }
  });
  return series;
}
