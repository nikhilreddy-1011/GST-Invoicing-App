// Keeps the cloud check away from any database that already holds something.
import { wipe } from './turso-checks.js';

export const MARKER = 'gst_cloud_check';

/** Every table and view that SQLite or libSQL did not make for itself. */
const userObjects = (db) =>
  db.all(
    `SELECT type, name FROM sqlite_master
     WHERE type IN ('table', 'view') AND lower(substr(name, 1, 7)) NOT IN ('sqlite_', 'libsql_')
     ORDER BY name`,
  );

/**
 * Run `work(db)` only if the database has no tables or views, then remove what the check made.
 * A database with anything in it is refused before a single statement changes it, including one
 * left over from an interrupted run.
 */
export async function runInEmptyDatabase(db, work) {
  const found = await userObjects(db);
  if (found.length) return { refused: true, found };
  // Fails if a second run got here first. That happens outside `try`, so nothing is then removed.
  await db.exec(`CREATE TABLE ${MARKER} (id INTEGER PRIMARY KEY)`);
  try {
    return { refused: false, result: await work(db) };
  } finally {
    await wipe(db);
  }
}
