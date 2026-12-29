// For an old account that has no confirmed email address and no recovery code. Check first that the
// person asking really owns the account. Run it on the computer that has the data:
//   npm run set-email -- USERNAME_OR_PHONE EMAIL
// The address still has to be confirmed with a code at the next sign in.
import { Accounts } from '../server/accounts.js';
import { loadConfig } from '../server/config.js';
import { loginEmailSchema } from '../server/validation.js';

const [login, address] = process.argv.slice(2);
const parsed = loginEmailSchema.shape.email.safeParse(address);
const { dataDir, turso } = loadConfig();
const accounts = await Accounts.open(dataDir, { turso });
const user = login && (await accounts.find(login));

try {
  if (!user || !parsed.success) {
    console.error('Usage: npm run set-email -- USERNAME_OR_PHONE EMAIL');
    process.exitCode = 1;
  } else {
    await accounts.setUnconfirmedEmail(user.id, parsed.data);
    console.log(`Saved. Sign in with ${parsed.data} and the account's password, then enter the emailed code.`);
    console.log('Without the password, run npm run reset-password first.');
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  await accounts.close();
}
