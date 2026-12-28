import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const VERSION = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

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
  if (env.SMTP_HOST && !env.MAIL_FROM) throw new Error('Set MAIL_FROM to the address that emails come from.');
  const smtpPort = Number(env.SMTP_PORT || 587);
  return {
    port,
    dataDir: path.resolve(ROOT, env.DATA_DIR || 'data'),
    trustProxy: env.TRUST_PROXY === 'true',
    admin: admin ? { username: env.ADMIN_USERNAME, email: env.ADMIN_EMAIL, password: env.ADMIN_PASSWORD } : null,
    loadSampleData: env.LOAD_SAMPLE_DATA === 'true',
    allowSignUp: env.ALLOW_SIGN_UP !== 'false',
    mail: {
      hosted: env.TRUST_PROXY === 'true',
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
