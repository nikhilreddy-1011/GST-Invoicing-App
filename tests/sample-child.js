// The sample through the client that Turso Cloud uses, on a local file and in a process of its own for
// the reason given in turso-child.js. sample.test.js starts it. This is no proof about Turso Cloud.
import { TursoDatabase } from '../server/db/turso.js';
import { migrate } from '../server/migrate.js';
import { addSample, hasSample, isUnused } from '../server/services/sample.js';
import { monthlySummary } from '../server/services/summary.js';
import { BOOK_STEPS, BOOK_VERSION, openBook } from '../server/store.js';

const [, , url, today] = process.argv;
const counts = async (db) => {
  const tables = ['business', 'customers', 'items', 'invoices', 'invoice_lines', 'quotations', 'payments', 'credit_notes', 'rate_confirmations'];
  return Object.fromEntries(await Promise.all(tables.map(async (table) => [table, (await db.get(`SELECT COUNT(*) AS n FROM ${table}`)).n])));
};
const month = async (db) => (await monthlySummary(db, '2026-11')).totals;

const db = await TursoDatabase.open({ url });
const local = await openBook(':memory:');
try {
  await migrate(db, BOOK_STEPS, BOOK_VERSION, { copy: false });
  const result = { kind: db.kind };

  // The connection breaks before anything is saved.
  const { batch } = db;
  db.batch = async () => {
    throw Object.assign(new Error('fetch failed'), { kind: 'network' });
  };
  result.broken = await addSample(db, today).then(() => 'added', (error) => error.kind);
  result.unusedAfterBroken = await isUnused(db);

  // Everything is saved, and only the answer is lost.
  db.batch = async (...given) => {
    await batch.apply(db, given);
    throw Object.assign(new Error('fetch failed'), { kind: 'network', commitUnknown: true });
  };
  result.lostAnswer = await addSample(db, today).then(() => 'added', (error) => error.kind);
  db.batch = batch;

  result.again = await addSample(db, today).then(() => 'added', (error) => error.status);
  result.hasSample = await hasSample(db);
  result.counts = await counts(db);
  result.month = await month(db);

  await addSample(local, today);
  result.localCounts = await counts(local);
  result.localMonth = await month(local);
  process.stdout.write(JSON.stringify(result));
} finally {
  await local.close();
  await db.close();
}
