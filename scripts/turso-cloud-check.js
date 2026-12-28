// Try the app's database needs on a real Turso database. Use an empty, throwaway database:
// the script fills it and removes its tables again.
//   node --env-file=<file with TURSO_CHECK_URL and TURSO_CHECK_TOKEN> scripts/turso-cloud-check.js
import { TursoDatabase } from '../server/db/turso.js';
import { runChecks, wipe } from './turso-checks.js';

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

/** Errors are printed without the address or the token, should a library ever include them. */
const clean = (text) => String(text).replaceAll(authToken, '<token>').replaceAll(new URL(url).host, '<database>');

let db;
try {
  db = await TursoDatabase.open({ url, authToken });
  const names = (await db.all("SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE 'libsql_%'")).map((row) => row.name);
  if (names.length && !names.includes('gst_cloud_check')) {
    console.error('This database already has tables, so nothing was changed. Use a new, empty database for this check.');
    process.exitCode = 2;
  } else {
    await wipe(db);
    await db.exec('CREATE TABLE gst_cloud_check (id INTEGER PRIMARY KEY)');
    const results = await runChecks(db, (line) => console.log(clean(line)));
    const failed = results.filter((entry) => !entry.ok).length;
    console.log(`\n${results.length - failed} of ${results.length} checks passed.`);
    await wipe(db);
    process.exitCode = failed ? 1 : 0;
  }
} catch (error) {
  console.error(clean(`The check stopped: ${error.code ?? error.name}: ${error.message}`));
  process.exitCode = 1;
} finally {
  await db?.close();
}
