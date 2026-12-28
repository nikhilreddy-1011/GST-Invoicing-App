// What a load check left in its business database, and whether all of it is provably its own.
// Reading changes nothing. Removing happens only when every part matches what the check makes.
import { DROP_BOOK, userObjects } from '../server/books/remote.js';
import { loadSampleData } from '../server/services/sample.js';
import { openBook } from '../server/store.js';

const MARKER_SQL = 'CREATE TABLE load_marker (run TEXT NOT NULL) STRICT';
const SAME_ROWS = ['customers', 'items', 'payments', 'credit_notes', 'quotations'];

const schema = (db) => db.all("SELECT type, name, sql FROM sqlite_master WHERE lower(substr(name, 1, 7)) NOT IN ('sqlite_', 'libsql_') ORDER BY type, name");
const plain = (sql) =>
  String(sql ?? '')
    .replace(/\s+/g, ' ')
    .trim();
const key = ({ type, name }) => `${type} ${name}`;
const count = async (db, from) => (await db.get(`SELECT COUNT(*) AS n FROM ${from}`)).n;
const names = async (db, table) => (await db.all(`SELECT name FROM ${table}`)).map((row) => row.name).sort();

/** `today` is the day of the run, because the sample data depends on it. Only SELECTs are sent. */
export async function inspectLoadDatabase(db, today) {
  const found = await schema(db);
  const report = { empty: !found.length, run: null, unknown: [], changed: [], missing: [], counts: {}, reasons: [], provable: false };
  if (report.empty) return report;

  const reference = await openBook(':memory:');
  try {
    await loadSampleData(reference, today);
    const expected = new Map([...(await schema(reference)), { type: 'table', name: 'load_marker', sql: MARKER_SQL }].map((one) => [key(one), plain(one.sql)]));
    for (const one of found) {
      if (!expected.has(key(one))) report.unknown.push(key(one));
      else if (expected.get(key(one)) !== plain(one.sql)) report.changed.push(key(one));
    }
    report.missing = [...expected.keys()].filter((name) => !found.some((one) => key(one) === name));
    if (report.unknown.length) report.reasons.push('there are objects that the check does not make');
    if (report.changed.length) report.reasons.push('some objects differ from what the check makes');

    const has = (table) => found.some((one) => one.type === 'table' && one.name === table);
    const markers = has('load_marker') ? await db.all('SELECT run FROM load_marker') : [];
    if (markers.length === 1 && /^[0-9a-f]{32}$/.test(markers[0].run)) report.run = markers[0].run;
    else report.reasons.push('the marker of a load check is missing or not as expected');

    for (const table of [...SAME_ROWS, 'invoices', 'business']) {
      if (!has(table)) continue;
      report.counts[table] = await count(db, table);
      if (table !== 'invoices' && report.counts[table] !== (await count(reference, table))) report.reasons.push(`${table} has a different number of rows`);
    }
    for (const table of ['business', 'customers', 'items']) {
      if (has(table) && JSON.stringify(await names(db, table)) !== JSON.stringify(await names(reference, table))) {
        report.reasons.push(`${table} holds names that are not sample data`);
      }
    }
    if (has('invoices') && has('invoice_lines')) {
      const added = await count(
        db,
        "invoices WHERE id IN (SELECT invoice_id FROM invoice_lines WHERE description = 'Load') AND id NOT IN (SELECT invoice_id FROM invoice_lines WHERE description <> 'Load')",
      );
      report.counts.invoicesMadeByTheCheck = added;
      if (report.counts.invoices - added !== (await count(reference, 'invoices')))
        report.reasons.push('there are invoices that are neither sample data nor made by the check');
    } else if (report.counts.invoices) report.reasons.push('invoices have no lines table');
  } finally {
    await reference.close();
  }
  report.provable = !report.reasons.length;
  return report;
}

/** Remove what one run made. Checks everything again under the write lock, then drops. */
export async function removeLoadDatabase(db, { run, today }) {
  // What is there before the inspection must still be exactly what is there when we remove it.
  const before = JSON.stringify(await userObjects(db));
  const report = await inspectLoadDatabase(db, today);
  if (report.empty) return { removed: false, report };
  if (!report.provable || report.run !== run) return { removed: false, report };
  await db.transaction(async (tx) => {
    if ((await tx.get('SELECT run FROM load_marker'))?.run !== run) throw new Error('The marker changed, so nothing was removed.');
    if (JSON.stringify(await userObjects(tx)) !== before) throw new Error('Something changed meanwhile, so nothing was removed.');
    await tx.exec(`${DROP_BOOK};\nDROP TABLE load_marker`);
  });
  return { removed: true, report };
}
