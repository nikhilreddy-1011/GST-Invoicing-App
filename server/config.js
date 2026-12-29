import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { readRecoveryKey } from './recovery/keys.js';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const VERSION = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]'];
/** Set by hosting services. None of them is a developer's own computer. */
const HOSTING_VARIABLES = [
  'VERCEL', 'VERCEL_ENV', 'RENDER', 'RENDER_SERVICE_ID', 'RAILWAY_ENVIRONMENT', 'RAILWAY_PROJECT_ID', 'RAILWAY_SERVICE_ID',
  'FLY_APP_NAME', 'DYNO', 'K_SERVICE', 'WEBSITE_SITE_NAME', 'AWS_LAMBDA_FUNCTION_NAME', 'AWS_EXECUTION_ENV',
  'KUBERNETES_SERVICE_HOST', 'NETLIFY', 'CODESPACES', 'GITPOD_WORKSPACE_ID', 'REPL_ID',
];
const TURSO_VARIABLES = ['TURSO_DATABASE_URL', 'TURSO_AUTH_TOKEN', 'TURSO_JOURNAL_URL', 'TURSO_JOURNAL_TOKEN'];

/** The demo ignores DATA_DIR, and its folder may not be inside one that holds other data. */
function demoDataDir(env) {
  const demo = path.resolve(ROOT, env.DEMO_DATA_DIR || 'data-demo');
  const others = ['data', 'data-dev', env.DATA_DIR].filter(Boolean).map((dir) => path.resolve(ROOT, dir));
  const inside = (dir) => !path.relative(dir, demo).startsWith('..') && !path.isAbsolute(path.relative(dir, demo));
  if (others.some(inside)) throw new Error('DEMO_DATA_DIR must be a folder of its own, outside DATA_DIR, data and data-dev.');
  return demo;
}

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
  if (env.RENDER && !cloud && env.DEMO_MODE !== 'true' && !renderDir.startsWith('/var/data/')) {
    throw new Error('On Render, attach a disk at /var/data and set DATA_DIR=/var/data/gst-invoicing.');
  }
  // The public demo: mock SMS for anyone, with data of its own that may be lost at any time.
  const demoMode = env.DEMO_MODE === 'true';
  const dataDir = demoMode ? demoDataDir(env) : env.RENDER && !cloud ? renderDir : path.resolve(ROOT, env.DATA_DIR || 'data');
  const proxyHops = Number(env.PROXY_HOPS || 1);
  if (!Number.isInteger(proxyHops) || proxyHops < 1 || proxyHops > 5) throw new Error('PROXY_HOPS must be a number from 1 to 5.');
  const smsDailyLimit = Number(env.SMS_DAILY_LIMIT || 100);
  if (!Number.isInteger(smsDailyLimit) || smsDailyLimit < 1) throw new Error('SMS_DAILY_LIMIT must be a whole number of at least 1.');
  const smtpPort = Number(env.SMTP_PORT || 587);
  const smsProvider = env.SMS_PROVIDER || null;
  if (![null, 'mock', 'fast2sms'].includes(smsProvider)) throw new Error('SMS_PROVIDER must be fast2sms or mock.');
  const address = appUrl(env, port, hosted);
  // Test codes must never prove anything about a real account. They have to be asked for, and the
  // app refuses to start if anything suggests that this is not a developer's own computer.
  const localTest = env.LOCAL_TEST_MODE === 'true';
  if (localTest) {
    const found = [
      env.NODE_ENV !== 'development' && 'NODE_ENV is not development',
      hosted && 'TRUST_PROXY, VERCEL or RENDER is set',
      HOSTING_VARIABLES.find((name) => env[name]) && `${HOSTING_VARIABLES.find((name) => env[name])} is set`,
      cloud && 'DB_DRIVER is turso',
      TURSO_VARIABLES.find((name) => env[name]) && `${TURSO_VARIABLES.find((name) => env[name])} is set`,
      !LOCAL_HOSTS.includes(new URL(address).hostname) && 'APP_URL is not on this computer',
      env.PROXY_SECRET && 'PROXY_SECRET is set',
    ].filter(Boolean);
    if (found.length) throw new Error(`LOCAL_TEST_MODE works only on your own computer with local data: ${found.join(', ')}. Remove LOCAL_TEST_MODE.`);
  }
  if (demoMode) {
    const found = [
      smsProvider !== 'mock' && 'SMS_PROVIDER is not mock',
      localTest && 'LOCAL_TEST_MODE is true',
      cloud && 'DB_DRIVER is turso',
      TURSO_VARIABLES.find((name) => env[name]) && `${TURSO_VARIABLES.find((name) => env[name])} is set`,
      (env.FAST2SMS_API_KEY || env.FAST2SMS_OTP_ID) && 'a Fast2SMS setting is set',
    ].filter(Boolean);
    if (found.length) throw new Error(`DEMO_MODE cannot start: ${found.join(', ')}.`);
  }
  if (smsProvider === 'mock' && !localTest && !demoMode) {
    throw new Error('SMS_PROVIDER=mock also needs LOCAL_TEST_MODE=true and NODE_ENV=development, on your own computer only. Use SMS_PROVIDER=fast2sms.');
  }
  const proxySecret = env.PROXY_SECRET || null;
  if (proxySecret && proxySecret.length < 32) throw new Error('PROXY_SECRET must be at least 32 random characters.');
  return {
    port,
    dataDir,
    demoMode,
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
    loadSampleData: env.LOAD_SAMPLE_DATA === 'true',
    allowSignUp: env.ALLOW_SIGN_UP !== 'false',
    smsDailyLimit,
    // The address in password links. It is never taken from a request, which anyone can forge.
    appUrl: address,
    // The fixed test code. isLocalRequest() must also agree for every request.
    localTestCode: localTest,
    proxySecret,
    // Missing keys are reported when an SMS is asked for, so that the rest of the app still works.
    sms: { provider: smsProvider, apiKey: env.FAST2SMS_API_KEY || null, otpId: env.FAST2SMS_OTP_ID || null, demo: demoMode },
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
