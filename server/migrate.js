import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const readSql = (name) => readFileSync(fileURLToPath(new URL(name, import.meta.url)), 'utf8');

/** Where the app keeps the version. Turso does not allow writing SQLite's own `user_version`. */
export const VERSION_TABLE = '_schema_version';

const CREATE_VERSION_TABLE = `CREATE TABLE IF NOT EXISTS ${VERSION_TABLE} (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  version INTEGER NOT NULL
) STRICT`;

/** The version of a database: from our table, or from a file made before the table existed. */
export async function schemaVersion(db) {
  const table = await db.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", [VERSION_TABLE]);
  if (table) {
    const row = await db.get(`SELECT version FROM ${VERSION_TABLE} WHERE id = 1`);
    if (row) return { version: row.version, recorded: true };
  }
  return { version: (await db.get('PRAGMA user_version')).user_version, recorded: false };
}

export async function setVersion(tx, version) {
  await tx.exec(CREATE_VERSION_TABLE);
  await tx.run(`INSERT INTO ${VERSION_TABLE} (id, version) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET version = excluded.version`, [version]);
  // Local files keep SQLite's own number too, so that version 1.3.0 of the app can still open them.
  if (tx.kind === 'sqlite') await tx.exec(`PRAGMA user_version = ${Number(version)}`);
}

/** A copy of a file, taken before an upgrade changes anything in it. */
async function keepCopy(db, version) {
  const dir = path.join(path.dirname(db.file), 'before-migration');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replaceAll(/[:.]/g, '-');
  await db.backupTo(path.join(dir, `${path.basename(db.file, '.db')}-v${version}-${stamp}.db`));
}

/**
 * Bring a database to the newest version, one step at a time. steps[n] takes it from
 * version n and returns the version it is then at. Each step is all or nothing, together
 * with the new version number. `copy: false` is for a file that is itself a copy.
 */
export async function migrate(db, steps, newest, { copy = true } = {}) {
  let { version, recorded } = await schemaVersion(db);
  if (version !== newest && !steps[version]) {
    throw new Error(`The database has version ${version}, but this app needs version ${newest}.`);
  }
  if (version > 0 && version !== newest && copy && db.backupTo && db.file !== ':memory:') await keepCopy(db, version);
  if (!recorded && version > 0) await db.transaction((tx) => setVersion(tx, version));
  while (version !== newest) {
    const step = steps[version];
    if (!step) throw new Error(`The database has version ${version}, but this app needs version ${newest}.`);
    version = await db.transaction(async (tx) => {
      // Read again under the write lock: another copy of the app may have done this step already.
      const current = await schemaVersion(tx);
      if (current.recorded && current.version !== version) return current.version;
      const next = await step(tx);
      await setVersion(tx, next);
      return next;
    });
  }
}
