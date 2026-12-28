// Try the app's database needs on a real Turso database. Use an empty, throwaway database:
// the script fills it and removes its tables again.
//   node --env-file=<file with TURSO_CHECK_URL and TURSO_CHECK_TOKEN> scripts/turso-cloud-check.js
import { TursoDatabase } from '../server/db/turso.js';
import { runChecks } from './turso-checks.js';
import { runInEmptyDatabase } from './turso-guard.js';

const url = process.env.TURSO_CHECK_URL;
const authToken = process.env.TURSO_CHECK_TOKEN;
if (!url || !authToken) {
  console.error('Set TURSO_CHECK_URL and TURSO_CHECK_TOKEN in the file given with --env-file.');
  process.exit(2);
}
if (url.startsWith('file:')) {
  console.error('This check is for Turso Cloud. A local file proves nothing about it.');
  process.exit(2);
}

// Worked out once: a mistyped address must not make the error handler itself throw and print it.
const host = URL.canParse(url) ? new URL(url).host : '';
/** Errors are printed without the address or the token, should a library ever include them. */
const clean = (text) => {
  const safe = String(text).replaceAll(authToken, '<token>').replaceAll(url, '<database>');
  return host ? safe.replaceAll(host, '<database>') : safe;
};

let db;
try {
  db = await TursoDatabase.open({ url, authToken });
  const outcome = await runInEmptyDatabase(db, (empty) => runChecks(empty, (line) => console.log(clean(line))));
  if (outcome.refused) {
    const found = outcome.found.map(({ type, name }) => `${type} ${name}`).join(', ');
    console.error(clean(`This database is not empty, so nothing was changed. It has: ${found}.\nUse a new, empty database for this check.`));
    process.exitCode = 2;
  } else {
    const failed = outcome.result.filter((entry) => !entry.ok).length;
    console.log(`\n${outcome.result.length - failed} of ${outcome.result.length} checks passed.`);
    process.exitCode = failed ? 1 : 0;
  }
} catch (error) {
  console.error(clean(`The check stopped: ${error.code ?? error.name}: ${error.message}`));
  process.exitCode = 1;
} finally {
  await db?.close();
}
