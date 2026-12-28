// Show what the throwaway databases hold. Only SELECTs are sent; nothing is ever changed.
//   node --env-file=<file> scripts/turso-inspect-all.js
import { writeFileSync } from 'node:fs';
import { userObjects } from '../server/books/remote.js';
import { redact } from '../server/books/secrets.js';
import { TursoDatabase } from '../server/db/turso.js';

const out = [];
const secrets = [];
for (const name of ['CHECK_CENTRAL', 'CHECK_JOURNAL', 'CHECK_BOOK_1', 'CHECK_BOOK_2', 'CHECK_BOOK_3']) {
  const url = process.env[`${name}_URL`];
  const authToken = process.env[`${name}_TOKEN`];
  if (!url || !authToken) {
    // The third business database is only needed by the lost-database check.
    if (name !== 'CHECK_BOOK_3') out.push({ name, error: 'no address or token in the settings file' });
    continue;
  }
  secrets.push({ url, token: authToken });
  let db;
  try {
    db = await TursoDatabase.open({ url, authToken, verify: false });
    const objects = await userObjects(db);
    const rows = {};
    for (const { type, name: table } of objects) {
      if (type === 'table') rows[table] = (await db.get(`SELECT COUNT(*) AS n FROM "${table}"`)).n;
    }
    out.push({ name, empty: !objects.length, objects: objects.length, rows });
  } catch (error) {
    out.push({ name, error: `${error.code ?? error.name}: ${error.message}` });
  } finally {
    await db?.close();
  }
}
const text = redact(JSON.stringify({ ranAt: new Date().toISOString(), databases: out }, null, 2), secrets);
writeFileSync('phase7-databases.json', text);
console.log(text);
process.exitCode = out.every((one) => one.empty) ? 0 : 1;
