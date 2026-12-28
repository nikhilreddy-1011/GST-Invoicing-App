// One secret, RECOVERY_KEY, from which the journal signature and the backup encryption keys come.
import { createHmac, hkdfSync } from 'node:crypto';

export function readRecoveryKey(value) {
  const key = Buffer.from(String(value ?? ''), 'base64');
  if (key.length !== 32) throw new Error('RECOVERY_KEY must be 32 random bytes written in base64.');
  return key;
}

export const derive = (key, purpose) => Buffer.from(hkdfSync('sha256', key, 'gst-invoicing', purpose, 32));

export const sign = (key, parts) => createHmac('sha256', key).update(JSON.stringify(parts)).digest('hex');
