// Backup, restore, recovery and deletion on real Turso databases. Use four new, empty,
// throwaway databases.
//   node --env-file=<file> scripts/turso-phase7-check.js [--invoices=60]
// The file holds CHECK_CENTRAL_URL/_TOKEN, CHECK_JOURNAL_URL/_TOKEN, CHECK_BOOK_1_URL/_TOKEN
// and CHECK_BOOK_2_URL/_TOKEN. The report phase7-cloud-report.json holds no addresses or tokens.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isRemoteAddress, sameDatabase } from '../server/books/register.js';
import { redact } from '../server/books/secrets.js';
import { TursoDatabase } from '../server/db/turso.js';
import { runPhase7Check } from './turso-phase7-checks.js';

const read = (name) => ({ url: process.env[`${name}_URL`], token: process.env[`${name}_TOKEN`] });
const names = ['CHECK_CENTRAL', 'CHECK_JOURNAL', 'CHECK_BOOK_1', 'CHECK_BOOK_2'];
const all = names.map(read);
const usable = all.every(({ url, token }) => url && token && isRemoteAddress(url));
if (!usable || all.some((one, index) => all.slice(index + 1).some((other) => sameDatabase(one.url, other.url)))) {
  console.error(`Set a libsql:// address and a token for ${names.join(', ')}, four different databases.`);
  process.exit(2);
}
const invoices = Number(process.argv.find((arg) => arg.startsWith('--invoices='))?.split('=')[1] ?? 60);

const lines = [];
const log = (line) => {
  const safe = redact(line, all);
  lines.push(safe);
  console.log(safe);
};
const dir = mkdtempSync(path.join(tmpdir(), 'gst-p7-check-'));
try {
  const [central, journal, ...books] = all;
  const outcome = await runPhase7Check({ connect: (options) => TursoDatabase.open(options), central, journal, books, dir, invoices, log });
  if (outcome.refused) {
    console.error(`The ${outcome.which} database is not empty, so nothing was changed. Use new, empty databases.`);
    process.exitCode = 2;
  } else {
    const passed = outcome.results.filter((result) => result.ok).length;
    log(`\n${passed} of ${outcome.results.length} checks passed. Databases emptied: ${outcome.cleaned ? 'yes' : 'NO'}.`);
    const report = { at: new Date().toISOString(), node: process.version, platform: process.platform, invoices, cleaned: outcome.cleaned, log: lines };
    writeFileSync('phase7-cloud-report.json', redact(JSON.stringify(report, null, 2), all));
    process.exitCode = passed === outcome.results.length && outcome.cleaned ? 0 : 1;
  }
} catch (error) {
  console.error(redact(`The check stopped: ${error.code ?? error.name}: ${error.message}`, all));
  process.exitCode = 1;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
