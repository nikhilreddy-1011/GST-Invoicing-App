// Phase 7 Cloud check: the real journal and the real invoice service under load and with a
// broken network. Use three empty THROWAWAY databases, never real ones.
//   node --env-file=<file> scripts/turso-load-check.js [--levels=2,10,20,50]
// Same variables as the other checks: CHECK_CENTRAL_*, CHECK_BOOK_1_* (business database),
// CHECK_BOOK_2_* (journal). The report and the state file hold no addresses or tokens.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { isRemoteAddress, sameDatabase } from '../server/books/register.js';
import { redact } from '../server/books/secrets.js';
import { TursoDatabase } from '../server/db/turso.js';
import { meterFetch } from './turso-feasibility-lib.js';
import { runLoadCheck } from './turso-load-checks.js';

const REPORT = 'phase7-load-report.json';
const STATE = 'phase7-load-state.json';

const read = (name) => ({ url: process.env[`${name}_URL`], authToken: process.env[`${name}_TOKEN`] });
const databases = { central: read('CHECK_CENTRAL'), book: read('CHECK_BOOK_1'), journal: read('CHECK_BOOK_2') };
const all = Object.values(databases).map(({ url, authToken }) => ({ url, token: authToken }));
const levels = (process.argv.find((arg) => arg.startsWith('--levels='))?.slice(9) ?? '2,10,20,50').split(',').map(Number);

const stop = (message) => {
  console.error(message);
  process.exit(2);
};
if (!Object.values(databases).every(({ url, authToken }) => url && authToken && isRemoteAddress(url))) {
  stop('Set a libsql:// address and a token for CHECK_CENTRAL, CHECK_BOOK_1 and CHECK_BOOK_2.');
}
if (all.some((one, index) => all.slice(index + 1).some((other) => sameDatabase(one.url, other.url)))) stop('The three databases must be different.');
if (process.env.TURSO_DATABASE_URL && all.some(({ url }) => sameDatabase(url, process.env.TURSO_DATABASE_URL))) {
  stop('One of them is the database in TURSO_DATABASE_URL. Use throwaway databases only.');
}
if (!levels.every((level) => Number.isInteger(level) && level >= 1 && level <= 100)) stop('--levels takes numbers from 1 to 100.');

if (existsSync(STATE) && JSON.parse(readFileSync(STATE, 'utf8')).cleanup !== 'complete') {
  stop(`The last run did not finish its cleanup. Look with scripts/turso-load-inspect.js, clean up, then delete ${STATE}.`);
}
// Keep the evidence of the earlier run.
if (existsSync(REPORT)) writeFileSync(`phase7-load-report-${Date.now()}.json`, readFileSync(REPORT));

const meter = meterFetch();
const net = { ...meter, canFail: true };
const state = (run, cleanup) => writeFileSync(STATE, JSON.stringify({ run, cleanup, at: new Date().toISOString() }));
let started = null;
try {
  const outcome = await runLoadCheck({
    databases,
    open: (options) => TursoDatabase.open(options),
    net,
    levels,
    onStart: (run) => {
      started = run;
      state(run, 'pending');
    },
    onResult: (report, result) => {
      if (result) console.log(`${result.status.padEnd(7)} ${result.name}${result.note ? `: ${result.note}` : ''}`);
      // Written after every check, so that a stopped run still leaves its evidence.
      writeFileSync(
        REPORT,
        redact(JSON.stringify({ ranAt: new Date().toISOString(), node: process.version, platform: process.platform, ...report }, null, 2), all),
      );
    },
  });
  if (outcome.refused) {
    console.error(`The ${outcome.refused} database is not empty, so nothing was changed. Use empty throwaway databases.`);
    process.exitCode = 2;
  } else {
    state(started, outcome.cleaned ? 'complete' : 'incomplete');
    const number = (status) => outcome.results.filter((result) => result.status === status).length;
    console.log(`\n${number('PASS')} passed, ${number('FINDING')} findings, ${number('FAIL')} failed, ${number('SKIPPED')} skipped. Report: ${REPORT}`);
    process.exitCode = number('FAIL') || number('SKIPPED') || !outcome.cleaned ? 1 : 0;
  }
} catch (error) {
  console.error(redact(`${error.code ?? error.name}: ${error.message}`, all));
  process.exitCode = 1;
} finally {
  meter.restore();
}
