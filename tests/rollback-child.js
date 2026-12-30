// Runs a rollback in its own process and ends that process part way, as a power cut would.
// Arguments: the folder of the stand-in databases, the data folder, the account, the file, the moment.
import path from 'node:path';
import { Accounts } from '../server/accounts.js';
import { SqliteDatabase } from '../server/db/sqlite.js';
import { rollBackBook } from '../scripts/rollback-book.js';
import { database, TOKEN_KEY } from './pool-helpers.js';

const [cloudDir, dataDir, userId, file, moment] = process.argv.slice(2);
const connect = async ({ url }) => new SqliteDatabase(path.join(cloudDir, `${new URL(url).hostname.replace('.test', '')}.db`));
const central = database('central');
const accounts = await Accounts.open(dataDir, {
  turso: { url: central.url, authToken: central.token, tokenKey: TOKEN_KEY, connect },
});
const die = () => process.exit(9);

if (moment === 'loading') {
  const connectTo = accounts.remote.connectTo.bind(accounts.remote);
  accounts.remote.connectTo = async (slot) => {
    const db = await connectTo(slot);
    if (slot.role === 'spare') {
      const run = db.run.bind(db);
      db.run = (sql, ...args) => (sql.startsWith('INSERT INTO "items"') ? die() : run(sql, ...args));
    }
    return db;
  };
}
if (moment === 'switched') {
  const run = accounts.db.run.bind(accounts.db);
  accounts.db.run = (sql, ...args) => (sql.startsWith('DELETE FROM restores') ? die() : run(sql, ...args));
}

await rollBackBook(accounts, { userId: Number(userId), key: Buffer.alloc(32, 7), file, tempRoot: dataDir });
