// Run by pool-safety.test.js: one of several processes that reserve from the same pool.
import { SlotPool } from '../server/books/slots.js';
import { SqliteDatabase } from '../server/db/sqlite.js';

const [file, name] = process.argv.slice(2);
const db = new SqliteDatabase(file);
const pool = new SlotPool(db, { tokenKey: Buffer.alloc(32) });
const got = [];
for (let n = 1; n <= 4; n += 1) {
  try {
    got.push(await pool.reserve(`${name}-${n}@example.com`));
  } catch (error) {
    if (error.status !== 503) throw error;
  }
}
await db.close();
console.log(JSON.stringify(got));
