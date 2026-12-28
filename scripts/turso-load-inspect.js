// Look at the business database of a load check whose cleanup failed. Reading changes nothing.
//   node --env-file=<file> scripts/turso-load-inspect.js                     look only
//   node --env-file=<file> scripts/turso-load-inspect.js --clean --run=<id>  remove that run's objects
// Only CHECK_BOOK_1 is used. The run id is printed by the first command.
import { readFileSync, writeFileSync } from 'node:fs';
import { isRemoteAddress, sameDatabase } from '../server/books/register.js';
import { redact } from '../server/books/secrets.js';
import { TursoDatabase } from '../server/db/turso.js';
import { todayInIndia } from '../shared/dates.js';
import { inspectLoadDatabase, removeLoadDatabase } from './turso-load-ownership.js';

const options = { url: process.env.CHECK_BOOK_1_URL, authToken: process.env.CHECK_BOOK_1_TOKEN };
const stop = (message) => {
  console.error(message);
  process.exit(2);
};
if (!options.url || !options.authToken || !isRemoteAddress(options.url)) stop('Set CHECK_BOOK_1_URL and CHECK_BOOK_1_TOKEN.');
if (process.env.TURSO_DATABASE_URL && sameDatabase(options.url, process.env.TURSO_DATABASE_URL)) stop('That is the database of the app. Nothing was done.');

const value = (name) => process.argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
// The day of the run, taken from its report, because the sample data depends on it.
let today = value('date');
try {
  today ??= todayInIndia(new Date(JSON.parse(readFileSync('phase7-load-report.json', 'utf8')).ranAt));
} catch {
  today ??= todayInIndia();
}

const clean = process.argv.includes('--clean');
let db;
try {
  // verify: false, so that nothing but the queries below is sent.
  db = await TursoDatabase.open({ ...options, verify: false });
  let outcome;
  if (clean) {
    const run = value('run');
    if (!run) stop('--clean needs --run=<id>, as printed by the inspection.');
    const { removed, report } = await removeLoadDatabase(db, { run, today });
    outcome = { ranAt: new Date().toISOString(), mode: 'clean', removed, before: report, after: await inspectLoadDatabase(db, today) };
  } else outcome = { ranAt: new Date().toISOString(), mode: 'look', ...(await inspectLoadDatabase(db, today)) };
  const text = redact(JSON.stringify(outcome, null, 2), [{ url: options.url, token: options.authToken }]);
  const file = `phase7-load-${clean ? 'cleanup' : 'inspection'}.json`;
  writeFileSync(file, text);
  console.log(text);
  console.log(`\nSaved in ${file}`);
  process.exitCode = (clean ? outcome.after.empty : outcome.empty || outcome.provable) ? 0 : 1;
} catch (error) {
  console.error(redact(`${error.code ?? error.name}: ${error.message}`, [{ url: options.url, token: options.authToken }]));
  process.exitCode = 1;
} finally {
  await db?.close();
}
