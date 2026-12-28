import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const readSql = (name) => readFileSync(fileURLToPath(new URL(name, import.meta.url)), 'utf8');

/**
 * Bring a database to the newest version, one step at a time. steps[n] takes it from
 * version n and returns the version it is then at. Each step is all or nothing.
 */
export function migrate(db, steps, newest) {
  let version = db.pragma('user_version', { simple: true });
  while (version !== newest) {
    const step = steps[version];
    if (!step) throw new Error(`The database has version ${version}, but this app needs version ${newest}.`);
    version = db.transaction(() => {
      const next = step(db);
      db.pragma(`user_version = ${next}`);
      return next;
    })();
  }
}
