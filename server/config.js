import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { readRecoveryKey } from './recovery/keys.js';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const VERSION = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

/** Set by hosting services. None of them is a developer's own computer. */
const HOSTING_VARIABLES = [
  'VERCEL', 'VERCEL_ENV', 'RENDER', 'RENDER_SERVICE_ID', 'RAILWAY_ENVIRONMENT', 'RAILWAY_PROJECT_ID', 'RAILWAY_SERVICE_ID',
  'FLY_APP_NAME', 'DYNO', 'K_SERVICE', 'WEBSITE_SITE_NAME', 'AWS_LAMBDA_FUNCTION_NAME', 'AWS_EXECUTION_ENV',
  'KUBERNETES_SERVICE_HOST', 'NETLIFY', 'CODESPACES', 'GITPOD_WORKSPACE_ID', 'REPL_ID',
];
/** Cloud development environments: not a place that serves real businesses. */
const DEVELOPMENT_HOSTS = ['CODESPACES', 'GITPOD_WORKSPACE_ID', 'REPL_ID'];
/** The name of the variable that shows a hosting service, or undefined. */
export const hostingPlatform = (env) => HOSTING_VARIABLES.find((name) => env[name] && !DEVELOPMENT_HOSTS.includes(name));

/** Where people open the app, without a slash at the end. */
function appUrl(env, port, hosted) {
  if (!env.APP_URL) {
    if (hosted && env.RESEND_API_KEY) throw new Error('Set APP_URL to the address of the app, for example https://invoices.example.com.');
    return `http://localhost:${port}`;
  }
  const url = URL.canParse(env.APP_URL) ? new URL(env.APP_URL) : null;
  const isLocal = url && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (!url || !(url.protocol === 'https:' || (url.protocol === 'http:' && isLocal))) {
    throw new Error('APP_URL must start with https:// (http:// is allowed for localhost only).');
  }
  return env.APP_URL.replace(/\/+$/, '');
}

/** Read settings from environment variables. Every one has a safe default or is optional. */
export function loadConfig(env = process.env) {
  const port = Number(env.PORT || 3000);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`PORT must be a number from 0 to 65535, not "${env.PORT}".`);
  }
  // Settings of earlier versions that accepted a fixed code. Refused loudly rather than ignored,
  // so that nobody believes they are still in force.
  const removed = [
    env.DEMO_MODE === 'true' && 'DEMO_MODE',
    env.LOCAL_TEST_MODE === 'true' && 'LOCAL_TEST_MODE',
    env.SMS_PROVIDER === 'mock' && 'SMS_PROVIDER=mock',
  ].filter(Boolean);
  if (removed.length) {
    throw new Error(`Remove ${removed.join(' and ')}. Every email and SMS code is now sent and checked for real. For SMS set SMS_PROVIDER=fast2sms.`);
  }
  const admin = [env.ADMIN_USERNAME, env.ADMIN_EMAIL, env.ADMIN_PASSWORD].filter(Boolean).length;
  if (admin !== 0 && admin !== 3) {
    throw new Error('Set ADMIN_USERNAME, ADMIN_EMAIL and ADMIN_PASSWORD together, or none of them.');
  }
  if (env.SMTP_HOST && !env.RESEND_API_KEY && !env.MAIL_FROM) throw new Error('Set MAIL_FROM to the address that emails come from.');
  const hosted = env.TRUST_PROXY === 'true' || Boolean(env.VERCEL || env.RENDER);
  const production = env.NODE_ENV === 'production';
  const driver = env.DB_DRIVER || 'sqlite';
  if (!['sqlite', 'turso'].includes(driver)) throw new Error('DB_DRIVER must be sqlite or turso.');
  const cloud = driver === 'turso';
  const server = hosted || production || Boolean(hostingPlatform(env));
  // Turso was set up but not switched on: local files must not be used instead without being asked for.
  if (server && !env.DB_DRIVER && env.TURSO_DATABASE_URL) {
    throw new Error('TURSO_DATABASE_URL is set but DB_DRIVER is not. Set DB_DRIVER=turso (or DB_DRIVER=sqlite to really use local files).');
  }
  if (cloud && !(env.TURSO_DATABASE_URL && env.TURSO_AUTH_TOKEN && env.TURSO_TOKEN_KEY)) {
    throw new Error('With DB_DRIVER=turso set TURSO_DATABASE_URL, TURSO_AUTH_TOKEN and TURSO_TOKEN_KEY.');
  }
  if (cloud && !(env.TURSO_JOURNAL_URL && env.TURSO_JOURNAL_TOKEN && env.RECOVERY_KEY)) {
    throw new Error('With DB_DRIVER=turso set TURSO_JOURNAL_URL, TURSO_JOURNAL_TOKEN and RECOVERY_KEY. See docs/RECOVERY.md.');
  }
  // Render runs Linux, so its setting is read as a Linux path on every computer. Then the check
  // below gives the same answer when it is tested on Windows.
  const renderDir = env.DATA_DIR?.startsWith('/') ? path.posix.resolve(env.DATA_DIR) : '';
  // Render forgets every file outside its disk at each deploy, so refuse to put the books there.
  if (env.RENDER && !cloud && !renderDir.startsWith('/var/data/')) {
    throw new Error('On Render, attach a disk at /var/data and set DATA_DIR=/var/data/gst-invoicing.');
  }
  const dataDir = env.RENDER && !cloud ? renderDir : path.resolve(ROOT, env.DATA_DIR || 'data');
  const proxyHops = Number(env.PROXY_HOPS || 1);
  if (!Number.isInteger(proxyHops) || proxyHops < 1 || proxyHops > 5) throw new Error('PROXY_HOPS must be a number from 1 to 5.');
  const smsDailyLimit = Number(env.SMS_DAILY_LIMIT || 100);
  if (!Number.isInteger(smsDailyLimit) || smsDailyLimit < 1) throw new Error('SMS_DAILY_LIMIT must be a whole number of at least 1.');
  const wholeNumber = (name, fallback) => {
    const value = Number(env[name] || fallback);
    if (!Number.isInteger(value) || value < 1) throw new Error(`${name} must be a whole number of at least 1.`);
    return value;
  };
  const smtpPort = Number(env.SMTP_PORT || 587);
  const smsProvider = env.SMS_PROVIDER || null;
  if (![null, 'fast2sms'].includes(smsProvider)) throw new Error('SMS_PROVIDER must be fast2sms.');
  const address = appUrl(env, port, hosted);
  const proxySecret = env.PROXY_SECRET || null;
  if (proxySecret && proxySecret.length < 32) throw new Error('PROXY_SECRET must be at least 32 random characters.');
  return {
    port,
    // Only this computer can open the app, unless it is a server. A container has to listen on every
    // address, so the Dockerfile sets LISTEN_HOST; compose.yaml then opens it to this computer only.
    host: env.LISTEN_HOST || (server ? undefined : '127.0.0.1'),
    dataDir,
    // null keeps the books in local files.
    turso: cloud
      ? {
          url: env.TURSO_DATABASE_URL,
          authToken: env.TURSO_AUTH_TOKEN,
          tokenKey: env.TURSO_TOKEN_KEY,
          journal: { url: env.TURSO_JOURNAL_URL, authToken: env.TURSO_JOURNAL_TOKEN },
        }
      : null,
    // Signs the safety journal and encrypts backups. Without it local books work as before.
    recovery: env.RECOVERY_KEY ? { key: readRecoveryKey(env.RECOVERY_KEY), email: env.RECOVERY_EMAIL || null } : null,
    // How many proxies stand in front of the app, or false for none.
    trustProxy: env.TRUST_PROXY === 'true' && proxyHops,
    logClientIp: env.LOG_CLIENT_IP === 'true',
    admin: admin ? { username: env.ADMIN_USERNAME, email: env.ADMIN_EMAIL, password: env.ADMIN_PASSWORD } : null,
    allowSignUp: env.ALLOW_SIGN_UP !== 'false',
    smsDailyLimit,
    // How many accounts may be made in an hour from one connection, and in a day by everyone together.
    newAccountLimits: { perConnection: wholeNumber('NEW_ACCOUNTS_PER_CONNECTION', 20), perDay: wholeNumber('NEW_ACCOUNTS_PER_DAY', 100) },
    // The address in password links. It is never taken from a request, which anyone can forge.
    appUrl: address,
    proxySecret,
    // With an SMS service every new account proves its phone number. Without one nobody can, so the
    // number is kept as unverified and does not work for sign in. The email code is always needed.
    requirePhone: Boolean(smsProvider),
    // Missing keys are reported when an SMS is asked for, so that the rest of the app still works.
    sms: {
      provider: smsProvider,
      apiKey: env.FAST2SMS_API_KEY || null,
      otpId: env.FAST2SMS_OTP_ID || null,
    },
    mail: {
      resendApiKey: env.RESEND_API_KEY || null,
      domain: env.MAIL_DOMAIN || 'gstinvoice.learniq.study',
      hosted,
      production,
      from: env.MAIL_FROM,
      smtp: env.SMTP_HOST
        ? {
            host: env.SMTP_HOST,
            port: smtpPort,
            // Port 465 starts encrypted. Others must switch to encryption before the password is sent.
            secure: smtpPort === 465,
            requireTLS: smtpPort !== 465 && env.SMTP_ALLOW_PLAIN !== 'true',
            auth: env.SMTP_USER ? { user: env.SMTP_USER, pass: env.SMTP_PASSWORD } : undefined,
          }
        : null,
    },
  };
}
