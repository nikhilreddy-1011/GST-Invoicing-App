import { Accounts } from './accounts.js';
import { createApp } from './app.js';
import { claimDataDir } from './demo.js';
import { scrub } from './books/secrets.js';
import { loadConfig, VERSION } from './config.js';
import { logger } from './logger.js';
import { Mailer } from './mailer.js';
import { hashPassword } from './passwords.js';
import { loadSampleData } from './services/sample.js';
import { createSms } from './sms.js';
import { adminSchema, parse } from './validation.js';
import { todayInIndia } from '../shared/dates.js';

/** For a hosted copy: the owner's account is ready before anyone opens the site. */
async function createAccountFromEnvironment(accounts, config) {
  if (!config.admin || (await accounts.any())) return;
  const input = parse(adminSchema, { ...config.admin, loadSample: config.loadSampleData });
  const { userId } = await accounts.create({ ...input, passwordHash: await hashPassword(input.password) });
  if (input.loadSample) await loadSampleData((await accounts.book(userId)).db, todayInIndia());
  logger.info('Account created from ADMIN_USERNAME', { sampleData: input.loadSample });
}

async function main() {
  const config = loadConfig();
  // New files can be read only by the user who runs the app.
  process.umask(0o077);
  // Before any database is opened.
  claimDataDir(config.dataDir, config.demoMode);
  const mailer = new Mailer(config.mail, { logger });
  // A copy of each deletion record outside the database provider. It is evidence, so a failed email does not stop a deletion.
  const notify =
    config.recovery?.email &&
    (async ({ account, at, n, mac }) => {
      const text = `An account was deleted.\n\nAccount: ${account}\nTime: ${at}\nJournal entry: ${n}\nSignature: ${mac}\n\nKeep this email.`;
      await mailer
        .send({ to: config.recovery.email, subject: 'GST Invoicing deletion record', text })
        .catch(() => logger.warn('The deletion record could not be emailed', { account }));
    });
  const recovery = config.recovery && { key: config.recovery.key, notify, logger };
  const accounts = await Accounts.open(config.dataDir, { turso: config.turso && { ...config.turso, logger }, recovery });
  // Deletions that were interrupted are finished before new requests arrive.
  await accounts.remote?.recover();
  await accounts.reconcileDeletions();
  const tidy = async () => {
    await accounts.remote?.tidyRestores();
    await accounts.reconcileDeletions();
    const places = await accounts.pool?.counts();
    if (places && places.free <= 5) logger.warn('Few empty databases are left. Add more, see docs/RECOVERY.md', { free: places.free });
  };
  await tidy().catch((error) => logger.warn('The daily tidy-up failed', { reason: scrub(error.message) }));
  setInterval(() => tidy().catch((error) => logger.warn('The daily tidy-up failed', { reason: scrub(error.message) })), 24 * 60 * 60 * 1000).unref();
  await createAccountFromEnvironment(accounts, config);

  const { trustProxy, allowSignUp, appUrl, localTestCode, logClientIp, smsDailyLimit, proxySecret } = config;
  const sms = createSms(config.sms, { logger });
  const app = createApp({ accounts, mailer, logger, trustProxy, allowSignUp, appUrl, localTestCode, logClientIp, sms, smsDailyLimit, proxySecret });
  const server = app.listen(config.port, (error) => {
    if (error) {
      const reason = error.code === 'EADDRINUSE' ? `Port ${config.port} is already in use. Set PORT to another number.` : error.message;
      logger.error('The app could not start', { error: reason });
      process.exit(1);
    }
    logger.info(`GST Invoicing ${VERSION} is running at http://localhost:${server.address().port}`, { dataDir: config.dataDir });
    if (!mailer.usable) logger.warn('Set RESEND_API_KEY. Until then nobody can sign up or sign in, because the app cannot send codes');
    else if (!mailer.sends) logger.warn('Email is not set up. Confirmation codes appear here in the terminal');
    if (config.demoMode) logger.warn('PUBLIC DEMO MODE: anyone can verify any phone number with 123456. No SMS is sent. Turso is not used. Never keep real data here');
    else if (config.sms.provider === 'mock') logger.warn('SMS test mode: no SMS is sent. The code is 123456, only in a browser on this computer');
    else if (!config.sms.provider) logger.warn('SMS_PROVIDER is not set, so no phone number can be verified and nobody can sign up');
    else if (!config.sms.apiKey || !config.sms.otpId) logger.warn('Set FAST2SMS_API_KEY and FAST2SMS_OTP_ID. Until then no phone number can be verified');
    if (localTestCode) logger.warn('Development mode: sign in from this computer with the fixed test code. Never use this on a server');
  });

  const stop = (signal) => {
    logger.info('Stopping', { signal });
    server.close(async () => {
      try {
        await accounts.close();
        process.exit(0);
      } catch (error) {
        logger.error('The database did not close cleanly', { error: error.message });
        process.exit(1);
      }
    });
    server.closeIdleConnections();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

main().catch((error) => {
  logger.error('The app could not start', { error: scrub(error.message) });
  process.exit(1);
});
