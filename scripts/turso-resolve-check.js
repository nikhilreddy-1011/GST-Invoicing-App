// Phase 7 Cloud check: abandoned writes, repeated payments and consistent backups. Uses ONE
// empty throwaway database.
//   node --env-file=<file> scripts/turso-resolve-check.js
// The file holds CHECK_BOOK_1_URL and CHECK_BOOK_1_TOKEN. The report holds no address or token.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isRemoteAddress, sameDatabase } from '../server/books/register.js';
import { redact } from '../server/books/secrets.js';
import { TursoDatabase } from '../server/db/turso.js';
import { meterFetch } from './turso-feasibility-lib.js';
import { runResolveCheck } from './turso-resolve-checks.js';

const REPORT = 'phase7-resolve-report.json';
const database = { url: process.env.CHECK_BOOK_1_URL, authToken: process.env.CHECK_BOOK_1_TOKEN };
const secrets = [{ url: database.url, token: database.authToken }];
const stop = (message) => {
  console.error(message);
  process.exit(2);
};
if (!database.url || !database.authToken || !isRemoteAddress(database.url)) stop('Set CHECK_BOOK_1_URL and CHECK_BOOK_1_TOKEN.');
if (process.env.TURSO_DATABASE_URL && sameDatabase(database.url, process.env.TURSO_DATABASE_URL)) stop('That is the database of the app. Nothing was done.');

const meter = meterFetch();
const dir = mkdtempSync(path.join(tmpdir(), 'gst-resolve-'));
try {
  const outcome = await runResolveCheck({
    database,
    open: (options) => TursoDatabase.open(options),
    net: { ...meter, canFail: true },
    dir,
    onResult: (report, result) => {
      console.log(`${result.status.padEnd(7)} ${result.name}${result.note ? `: ${result.note}` : ''}`);
      writeFileSync(
        REPORT,
        redact(JSON.stringify({ ranAt: new Date().toISOString(), node: process.version, platform: process.platform, ...report }, null, 2), secrets),
      );
    },
  });
  if (outcome.refused) stop('The database is not empty, so nothing was changed.');
  // Written again, now that `cleaned` is known.
  writeFileSync(
    REPORT,
    redact(JSON.stringify({ ranAt: new Date().toISOString(), node: process.version, platform: process.platform, ...outcome }, null, 2), secrets),
  );
  const number = (status) => outcome.results.filter((result) => result.status === status).length;
  console.log(`\n${number('PASS')} passed, ${number('FINDING')} findings, ${number('FAIL')} failed, cleaned: ${outcome.cleaned}. Report: ${REPORT}`);
  process.exitCode = number('FAIL') || !outcome.cleaned ? 1 : 0;
} catch (error) {
  console.error(redact(`${error.code ?? error.name}: ${error.message}`, secrets));
  process.exitCode = 1;
} finally {
  meter.restore();
  rmSync(dir, { recursive: true, force: true });
}
