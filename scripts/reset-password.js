// For an account without its recovery code: sets a temporary password and ends the lock.
// Run it on the computer that has the data: npm run reset-password -- USERNAME
import { randomBytes } from 'node:crypto';
import { Accounts } from '../server/accounts.js';
import { loadConfig } from '../server/config.js';

const login = process.argv[2];
const accounts = new Accounts(loadConfig().dataDir);
const user = login && accounts.find(login);

if (user) {
  const password = randomBytes(9).toString('base64url');
  await accounts.setPassword(user.id, password);
  console.log(`Temporary password for ${user.username}: ${password}`);
  console.log('Sign in with it, then choose your own password in Settings.');
} else {
  const names = accounts.db
    .prepare('SELECT username FROM users ORDER BY username')
    .all()
    .map((row) => row.username);
  console.error('Usage: npm run reset-password -- USERNAME');
  console.error(names.length ? `Accounts: ${names.join(', ')}` : 'There are no accounts yet.');
  process.exitCode = 1;
}
accounts.close();
