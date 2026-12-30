import path from 'node:path';
import { existsSync } from 'node:fs';
import { Accounts } from './accounts.js';
import { createApp } from './app.js';
import { scrub } from './books/secrets.js';
import { loadConfig, VERSION } from './config.js';
import { assertPersistentStorage } from './storage.js';
import { logger } from './logger.js';
import { Mailer } from './mailer.js';
import { hashPassword } from './passwords.js';
import { createSms } from './sms.js';
import { adminSchema, parse } from './validation.js';

/** For a hosted copy: the owner's account is ready before anyone opens the site. */
async function createAccountFromEnvironment(accounts, config) {
  if (!config.admin || (await accounts.any())) return;
  const input = parse(adminSchema, config.admin);
  const { userId } = await accounts.create({ ...input, passwordHash: await hashPassword(input.password) });
  logger.info('Account created from ADMIN_USERNAME', { userId });
}

async function main() {
  const config = loadConfig();
  assertPersistentStorage(config);
  // New files can be read only by the user who runs the app.
  process.umask(0o077);
  // Before any database is opened.
  // A folder left by the removed demo holds made-up records. It is never opened as a real one.
  if (existsSync(path.join(config.dataDir, 'DEMO_DATA'))) throw new Error(`${config.dataDir} holds old demonstration records. Set DATA_DIR to another folder.`);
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

  const { trustProxy, allowSignUp, appUrl, logClientIp, smsDailyLimit, proxySecret, requirePhone } = config;
  const sms = createSms(config.sms, { logger });
  const app = createApp({ accounts, mailer, logger, trustProxy, allowSignUp, appUrl, logClientIp, sms, smsDailyLimit, proxySecret, requirePhone });
  const server = app.listen({ port: config.port, host: config.host }, (error) => {
    if (error) {
      const reason = error.code === 'EADDRINUSE' ? `Port ${config.port} is already in use. Set PORT to another number.` : error.message;
      logger.error('The app could not start', { error: reason });
      process.exit(1);
    }
    logger.info(`GST Invoicing ${VERSION} is running at http://localhost:${server.address().port}`, { dataDir: config.dataDir });
    logger.info(config.turso ? 'Business records are kept in Turso' : 'Business records are kept in SQLite files in the data folder');
    if (!mailer.usable) logger.warn('Set RESEND_API_KEY. Until then nobody can sign up or sign in, because the app cannot send codes');
    else if (!mailer.sends) logger.warn('Email is not set up. Confirmation codes appear here in the terminal');
    else if (!config.sms.provider && !requirePhone) logger.info('SMS is not set up. New accounts keep their phone number as unverified');
    else if (!config.sms.provider) logger.warn('SMS_PROVIDER is not set, so no phone number can be verified and nobody can sign up');
    else if (!config.sms.apiKey || !config.sms.otpId) logger.warn('Set FAST2SMS_API_KEY and FAST2SMS_OTP_ID. Until then no phone number can be verified');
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
