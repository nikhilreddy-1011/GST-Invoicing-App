// Register business databases that you already made in Turso. The app never makes one itself.
//   node --env-file=<file> scripts/add-database-slots.js
// The file holds TURSO_DATABASE_URL, TURSO_AUTH_TOKEN, TURSO_TOKEN_KEY and, for every business
// database, BOOK_1_URL and BOOK_1_TOKEN, BOOK_2_URL and BOOK_2_TOKEN, and so on.
// Keep that file outside the project. Nothing secret is printed.
import { Accounts } from '../server/accounts.js';
import { loadConfig } from '../server/config.js';
import { registerSlot, slotsFrom } from '../server/books/register.js';
import { redact } from '../server/books/secrets.js';

let accounts;
try {
  const { turso, dataDir } = loadConfig({ ...process.env, DB_DRIVER: 'turso' });
  const slots = slotsFrom(process.env);
  accounts = await Accounts.open(dataDir, { turso });
  for (const slot of slots) {
    console.log(`${slot.name}: ${await registerSlot(accounts.pool, accounts.connect, turso.url, slot)}`);
  }
  const counts = await accounts.pool.counts();
  console.log(
    Object.entries(counts)
      .map(([state, n]) => `${state}: ${n}`)
      .join(', '),
  );
} catch (error) {
  const known = [{ url: process.env.TURSO_DATABASE_URL, token: process.env.TURSO_AUTH_TOKEN }];
  for (let n = 1; process.env[`BOOK_${n}_URL`]; n += 1) known.push({ url: process.env[`BOOK_${n}_URL`], token: process.env[`BOOK_${n}_TOKEN`] });
  console.error(redact(error.message, [...known, { token: process.env.TURSO_TOKEN_KEY }]));
  process.exitCode = 1;
} finally {
  await accounts?.close();
}
