// For an account without its recovery code: sets a temporary password and ends the lock.
// Run it on the computer that has the data: npm run reset-password -- EMAIL_OR_PHONE
import { randomBytes } from 'node:crypto';
import { Accounts } from '../server/accounts.js';
import { loadConfig } from '../server/config.js';

const login = process.argv[2];
const { dataDir, turso } = loadConfig();
const accounts = await Accounts.open(dataDir, { turso });
const user = login && (await accounts.find(login));

if (user) {
  const password = randomBytes(9).toString('base64url');
  await accounts.setPassword(user.id, password);
  console.log(`Temporary password for ${user.email ?? user.phone ?? user.username}: ${password}`);
  console.log('Sign in with it, then choose your own password in Settings.');
} else {
  const names = (await accounts.db.all('SELECT COALESCE(email, phone, username) AS name FROM users ORDER BY name')).map((row) => row.name);
  console.error('Usage: npm run reset-password -- EMAIL_OR_PHONE');
  console.error(names.length ? `Accounts: ${names.join(', ')}` : 'There are no accounts yet.');
  process.exitCode = 1;
}
await accounts.close();
