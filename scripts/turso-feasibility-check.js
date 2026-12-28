// Phase 7.0 feasibility check. Use three new or emptied THROWAWAY databases, never real ones.
//   node --env-file=<file> scripts/turso-feasibility-check.js [--invoices=5000]
// The file holds CHECK_CENTRAL_URL/_TOKEN, CHECK_BOOK_1_URL/_TOKEN (used as the business
// database) and CHECK_BOOK_2_URL/_TOKEN (used as the journal).
import { writeFileSync } from 'node:fs';
import { isRemoteAddress, sameDatabase } from '../server/books/register.js';
import { redact } from '../server/books/secrets.js';
import { TursoDatabase } from '../server/db/turso.js';
import { runFeasibility } from './turso-feasibility-checks.js';
import { meterFetch } from './turso-feasibility-lib.js';

const read = (name) => ({ url: process.env[`${name}_URL`], token: process.env[`${name}_TOKEN`] });
const databases = { central: read('CHECK_CENTRAL'), book: read('CHECK_BOOK_1'), journal: read('CHECK_BOOK_2') };
const all = Object.values(databases);
const invoices = Number(process.argv.find((arg) => arg.startsWith('--invoices='))?.slice(11) ?? 5000);

const stop = (message) => {
  console.error(message);
  process.exit(2);
};
if (!all.every(({ url, token }) => url && token && isRemoteAddress(url)))
  stop('Set a libsql:// address and a token for CHECK_CENTRAL, CHECK_BOOK_1 and CHECK_BOOK_2.');
if (all.some((one, index) => all.slice(index + 1).some((other) => sameDatabase(one.url, other.url)))) stop('The three databases must be different.');
if (process.env.TURSO_DATABASE_URL && all.some(({ url }) => sameDatabase(url, process.env.TURSO_DATABASE_URL))) {
  stop('One of them is the database in TURSO_DATABASE_URL. Use throwaway databases only.');
}
if (!Number.isInteger(invoices) || invoices < 500 || invoices > 40_000) stop('--invoices must be between 500 and 40000.');

const net = meterFetch();
try {
  const outcome = await runFeasibility({
    connect: (options) => TursoDatabase.open(options),
    databases,
    net,
    childEnv: ({ url, token }) => ({ FEAS_URL: url, FEAS_TOKEN: token }),
    invoices,
    log: console.log,
  });
  if (outcome.refused) {
    console.error(`The ${outcome.which} database is not empty, so nothing was changed. Use empty throwaway databases.`);
    process.exitCode = 2;
  } else {
    const report = { ranAt: new Date().toISOString(), node: process.version, platform: process.platform, invoices, totals: net.totals(), ...outcome };
    writeFileSync('phase7-feasibility-report.json', redact(JSON.stringify(report, null, 2), all));
    const count = (status) => outcome.results.filter((result) => result.status === status).length;
    console.log(`\n${count('PASS')} passed, ${count('FINDING')} findings, ${count('FAIL')} failed. Report: phase7-feasibility-report.json`);
    process.exitCode = count('FAIL') ? 1 : 0;
  }
} catch (error) {
  console.error(redact(`The check stopped: ${error.code ?? error.name}: ${error.message}`, all));
  process.exitCode = 1;
} finally {
  net.restore();
}
