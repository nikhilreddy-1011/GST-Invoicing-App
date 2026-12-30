// A restore must never bring back a number that was already given to a customer. The counters of
// the book in use are carried into the backup before it replaces that book. When the book in use
// cannot vouch for the backup (a new computer, a new account, another book), nothing is restored
// until the owner says which number was used last.
import Sqlite from 'better-sqlite3';
import { financialYear, financialYearStart } from '../shared/dates.js';
import { AppError } from './errors.js';

const DOCUMENTS = ['invoice', 'credit_note', 'debit_note'];
const NAMES = { invoice: 'Invoices', credit_note: 'Credit notes', debit_note: 'Debit notes' };
const TABLES = { invoice: 'invoices', credit_note: 'credit_notes', quotation: 'quotations', debit_note: 'debit_notes' };
const DATES = { invoice: 'invoice_date', credit_note: 'note_date', quotation: 'quotation_date', debit_note: 'note_date' };

/** The restore needs the last issued numbers. `numbering` lists the series to ask about. */
export class NumbersNeededError extends AppError {
  constructor(series, message) {
    super(409, message);
    this.numbering = series;
  }
}

const COUNTERS = 'SELECT document, fy, last_seq FROM counters';
const keyOf = ({ document, fy }) => `${document} ${fy}`;
const highest = (rows) => new Map(rows.map((row) => [keyOf(row), row.last_seq]));

/**
 * True when the book in use holds everything the backup recorded: each line of the activity log
 * (which cannot be edited) and each invoice and credit note. Then the backup is an earlier state
 * of this book, and the counters here cover every number given out since. A backup with nothing
 * in it adds no risk.
 */
async function vouchesFor(current, backup) {
  const HISTORY = [
    'SELECT at, action, subject, detail FROM activity',
    ...DOCUMENTS.map((document) => `SELECT number, created_at FROM ${TABLES[document]}`),
  ];
  for (const select of HISTORY) {
    const identity = (row) => JSON.stringify(Object.values({ ...row }));
    const have = new Set((await current.all(select, [])).map(identity));
    for (const row of backup.prepare(select).iterate()) {
      if (!have.has(identity(row))) return false;
    }
  }
  const have = highest(await current.all(COUNTERS, []));
  return backup.prepare(COUNTERS).all().every((row) => (have.get(keyOf(row)) ?? 0) >= row.last_seq);
}

/** Every financial year from the oldest one in the backup (at least last year) to this one. */
function yearsToAsk(backup, today) {
  const thisYear = Number(financialYearStart(today).slice(0, 4));
  const starts = backup.prepare(COUNTERS).all().map((row) => 2000 + Number(row.fy.slice(0, 2)));
  const years = [];
  for (let year = Math.min(thisYear - 1, ...starts); year <= Math.max(thisYear, ...starts); year++) years.push(financialYear(`${year}-04-01`));
  return years;
}

/** Check the owner's answers and give the last number of every series. */
function answersFor(series, issued) {
  if (!issued) {
    throw new NumbersNeededError(
      series,
      'Nothing was restored yet. The app cannot tell which numbers were used after this backup. Enter the last number you issued in each series.',
    );
  }
  const given = new Map(issued.map((row) => [keyOf(row), row.last]));
  return series.map((row) => {
    const last = given.get(keyOf(row));
    const name = `${NAMES[row.document]} ${row.fy}`;
    if (last === undefined) throw new NumbersNeededError(series, `${name}: enter the last number issued, or 0 if none.`);
    if (last < row.minimum) throw new NumbersNeededError(series, `${name}: number ${row.minimum} is already used. Enter ${row.minimum} or higher.`);
    return { ...row, last };
  });
}

/**
 * Write what is known about used numbers into the file that is about to replace the book.
 * `current` answers `all(sql, args)` for the book in use. `issued` are the owner's answers.
 * Returns the numbers of documents that the backup does not have. All or nothing.
 */
export async function carryNumbers(current, incomingFile, { issued, today }) {
  const incoming = new Sqlite(incomingFile, { fileMustExist: true });
  try {
    incoming.pragma('foreign_keys = ON');
    const before = highest(incoming.prepare(COUNTERS).all());
    const counted = await current.all(COUNTERS, []);
    const used = highest(counted);

    let answers = [];
    if (!(await vouchesFor(current, incoming))) {
      const series = DOCUMENTS.flatMap((document) =>
        yearsToAsk(incoming, today).map((fy) => {
          const key = keyOf({ document, fy });
          return { document, fy, minimum: Math.max(before.get(key) ?? 0, used.get(key) ?? 0) };
        }),
      );
      answers = answersFor(series, issued);
    }

    const gaps = await current.all('SELECT document, fy, first, last, prefix, on_date FROM skipped_numbers', []);
    const newSeries = await current.all('SELECT document, prefix FROM recovery_series', []);
    const lost = [];
    const missing = [];
    for (const { document, fy, last_seq: last } of counted) {
      const had = before.get(keyOf({ document, fy })) ?? 0;
      if (last <= had) continue;
      const rows = await current.all(`SELECT number, seq, ${DATES[document]} AS date FROM ${TABLES[document]} WHERE fy = ? AND seq > ? ORDER BY seq`, [fy, had]);
      for (const row of rows) {
        missing.push([document, fy, row.seq, row.seq, row.number.split('/')[0], row.date]);
        if (document !== 'quotation') lost.push(row.number);
      }
    }

    const skip = incoming.prepare('INSERT OR IGNORE INTO skipped_numbers (document, fy, first, last, prefix, on_date) VALUES (?, ?, ?, ?, ?, ?)');
    const count = incoming.prepare(
      'INSERT INTO counters (document, fy, last_seq) VALUES (?, ?, ?) ON CONFLICT (document, fy) DO UPDATE SET last_seq = max(last_seq, excluded.last_seq)',
    );
    const rename = incoming.prepare('INSERT INTO recovery_series (document, prefix) VALUES (?, ?) ON CONFLICT (document) DO UPDATE SET prefix = excluded.prefix');
    incoming.transaction(() => {
      for (const gap of gaps) skip.run(gap.document, gap.fy, gap.first, gap.last, gap.prefix, gap.on_date);
      for (const row of newSeries) rename.run(row.document, row.prefix);
      for (const row of missing) skip.run(...row);
      for (const row of counted) count.run(row.document, row.fy, row.last_seq);

      const business = incoming
        .prepare('SELECT invoice_prefix AS invoice, credit_note_prefix AS credit_note, debit_note_prefix AS debit_note FROM business')
        .get();
      for (const { document, fy, minimum, last } of answers) {
        // The owner's numbers that no book knows about show up as skipped in the returns.
        if (last > minimum) skip.run(document, fy, minimum + 1, last, business?.[document] ?? { invoice: 'INV', credit_note: 'CRN', debit_note: 'DBN' }[document], today);
        if (last > 0) count.run(document, fy, last);
      }
    })();
    return { lost };
  } finally {
    incoming.close();
  }
}
