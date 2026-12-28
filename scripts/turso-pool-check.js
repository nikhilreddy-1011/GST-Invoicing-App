// Try the slot pool on real Turso databases. Use three new, empty, throwaway databases.
//   node --env-file=<file> scripts/turso-pool-check.js
// The file holds CHECK_CENTRAL_URL, CHECK_CENTRAL_TOKEN, CHECK_BOOK_1_URL, CHECK_BOOK_1_TOKEN,
// CHECK_BOOK_2_URL and CHECK_BOOK_2_TOKEN.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isRemoteAddress, sameDatabase } from '../server/books/register.js';
import { redact } from '../server/books/secrets.js';
import { TursoDatabase } from '../server/db/turso.js';
import { runPoolCheck } from './turso-pool-checks.js';

const read = (name) => ({ url: process.env[`${name}_URL`], token: process.env[`${name}_TOKEN`] });
const all = ['CHECK_CENTRAL', 'CHECK_BOOK_1', 'CHECK_BOOK_2'].map(read);
const usable = all.every(({ url, token }) => url && token && isRemoteAddress(url));
if (!usable || all.some((one, index) => all.slice(index + 1).some((other) => sameDatabase(one.url, other.url)))) {
  console.error('Set a libsql:// address and a token for CHECK_CENTRAL, CHECK_BOOK_1 and CHECK_BOOK_2, three different databases.');
  process.exit(2);
}

const dir = mkdtempSync(path.join(tmpdir(), 'gst-pool-check-'));
try {
  const [central, ...books] = all;
  const outcome = await runPoolCheck({ connect: (options) => TursoDatabase.open(options), central, books, dir, log: console.log });
  if (outcome.refused) {
    console.error(`The ${outcome.which} database is not empty, so nothing was changed. Use new, empty databases.`);
    process.exitCode = 2;
  } else {
    const passed = outcome.results.filter((result) => result.ok).length;
    console.log(`\n${passed} of ${outcome.results.length} checks passed.`);
    process.exitCode = passed === outcome.results.length ? 0 : 1;
  }
} catch (error) {
  console.error(redact(`The check stopped: ${error.code ?? error.name}: ${error.message}`, all));
  process.exitCode = 1;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
