// Opens the app with a sample business and a month of invoices: npm run sample
//
// The records are made up and are kept in a folder of their own, data-sample. Your real books are
// never opened, and nothing is sent: the settings for email, SMS and Turso are not read. Delete
// the data-sample folder to start again with fresh sample records.
import '../server/checkNode.js';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { hostingPlatform, loadConfig, ROOT } from '../server/config.js';

export const SAMPLE_EMAIL = 'owner@sahyadri.example';
const NAME = 'Sample Owner';
/** Settings that the sample keeps. Everything else about the app takes its default. */
const KEPT = ['PORT', 'LISTEN_HOST', 'SAMPLE_DIR'];
const SETTINGS = /^(PORT|LISTEN_HOST|SAMPLE_DIR|DATA_DIR|NODE_ENV|APP_URL|TRUST_PROXY|PROXY_|ALLOW_SIGN_UP|LOG_CLIENT_IP|MAIL_|RESEND_|SMTP_|SMS_|FAST2SMS_|DB_DRIVER|TURSO_|RECOVERY_|ADMIN_|DEMO_MODE|LOCAL_TEST_MODE)/;

/** The environment of the sample: nothing in it can reach real records or send a message. */
export function sampleEnvironment(env) {
  const platform = hostingPlatform(env);
  if (platform || env.NODE_ENV === 'production') {
    throw new Error('The sample business is only for your own computer. It does not run on a server.');
  }
  const cleared = Object.fromEntries(Object.entries(env).filter(([name]) => !SETTINGS.test(name) || KEPT.includes(name)));
  return { ...cleared, DATA_DIR: env.SAMPLE_DIR || path.join(ROOT, 'data-sample'), ALLOW_SIGN_UP: 'false' };
}

/** Makes the sample account and its records once. The password is new at every start. */
export async function prepareSample(dataDir, today) {
  const { Accounts } = await import('../server/accounts.js');
  const { hashPassword } = await import('../server/passwords.js');
  const { loadSampleData } = await import('./fixtures/sample-book.js');
  const accounts = await Accounts.open(dataDir);
  try {
    const password = `sample-${randomBytes(6).toString('base64url')}`;
    let user = await accounts.find(SAMPLE_EMAIL);
    if (!user) {
      if (await accounts.any()) throw new Error(`${dataDir} holds other accounts, so it is not used for the sample. Set SAMPLE_DIR to an empty folder.`);
      await accounts.create({ username: 'sample', fullName: NAME, email: SAMPLE_EMAIL, passwordHash: await hashPassword(password) });
      user = await accounts.find(SAMPLE_EMAIL);
    } else {
      await accounts.setPassword(user.id, password);
    }
    // Also after a first start that was stopped half way: the records are loaded in one transaction.
    const { db } = await accounts.book(user.id);
    if (!(await db.get('SELECT 1 FROM business'))) await loadSampleData(db, today);
    return { password };
  } finally {
    await accounts.close();
  }
}

async function main() {
  const env = sampleEnvironment(process.env);
  for (const name of Object.keys(process.env)) if (!(name in env)) delete process.env[name];
  Object.assign(process.env, env);
  const { todayInIndia } = await import('../shared/dates.js');
  const { dataDir, port } = loadConfig();
  const { password } = await prepareSample(dataDir, todayInIndia());
  console.log(`
Sample business: made-up records in ${dataDir}

  1. Open     http://localhost:${port}
  2. Email    ${SAMPLE_EMAIL}
  3. Password ${password}
  4. Code     appears below after you sign in. Look for "The code for".

Press Ctrl+C to stop.
`);
  await import('../server/index.js');
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.join(ROOT, 'scripts', 'sample.js')) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
