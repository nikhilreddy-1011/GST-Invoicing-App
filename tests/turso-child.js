// Runs the adapter checks on a local file, in a process of its own. turso.test.js starts it.
// The libsql library keeps a local file open after close() until its statements are garbage
// collected. Windows cannot delete an open file, and only the end of the process frees it for sure.
import { TursoDatabase } from '../server/db/turso.js';
import { runChecks } from '../scripts/turso-checks.js';
import { runInEmptyDatabase } from '../scripts/turso-guard.js';

const db = await TursoDatabase.open({ url: process.argv[2] });
try {
  const outcome = await runInEmptyDatabase(db, (empty) => runChecks(empty));
  const left = await db.all("SELECT name FROM sqlite_master WHERE type IN ('table', 'view') AND substr(name, 1, 7) <> 'sqlite_'");
  process.stdout.write(JSON.stringify({ ...outcome, left }));
} finally {
  await db.close();
}
