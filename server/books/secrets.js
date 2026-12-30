// Database tokens are encrypted before they are stored, and never written to the log.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { AppError } from '../errors.js';

/** 32 bytes, given as 64 hex characters. */
export function readTokenKey(text) {
  if (!/^[0-9a-f]{64}$/i.test(text ?? '')) throw new Error('TURSO_TOKEN_KEY must be 64 hex characters.');
  return Buffer.from(text, 'hex');
}

/** `address` is bound to the result, so a token cannot be moved to another row and still be read. */
export function seal(key, token, address) {
  if (!token) throw new Error('The database token is empty.');
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(address));
  const sealed = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), sealed]).toString('base64');
}

/** Says nothing about the token or why it could not be read. */
export class TokenError extends AppError {
  constructor() {
    super(503, 'A stored database token could not be read, so nothing was changed. Ask the person who runs this app.');
  }
}

// 12 bytes of IV, 16 of authentication tag and at least 1 of token.
const SHORTEST = 29;

/** Throws unless the key, the address and every stored byte are the ones it was sealed with. */
export function unseal(key, text, address) {
  try {
    const bytes = Buffer.from(text, 'base64');
    if (bytes.length < SHORTEST) throw new TokenError();
    const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12), { authTagLength: 16 });
    decipher.setAAD(Buffer.from(address));
    decipher.setAuthTag(bytes.subarray(12, 28));
    return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8');
  } catch {
    throw new TokenError();
  }
}

/** Removes database addresses and tokens from text that is about to be logged or printed. */
export const scrub = (text) =>
  String(text ?? '')
    .replaceAll(/\b(?:libsql|https?|wss?):\/\/[^\s'"]+/gi, '<address>')
    .replaceAll(/[\w.-]+\.turso\.io/gi, '<address>')
    .replaceAll(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, '<token>')
    // Mail servers and databases can repeat what was sent to them. Customers' details stay out of the log.
    .replaceAll(/[\w.+-]+@[\w-]+(?:\.[\w-]+)*/g, '<email>')
    .replaceAll(/(?:\+91[\s-]?|\b)[6-9]\d{4}[\s-]?\d{5}\b/g, '<phone>');

/** `scrub`, and also every address, host and token that the caller knows. */
export function redact(text, databases) {
  let safe = String(text ?? '');
  for (const { url, token } of databases) {
    const host = url && URL.canParse(url) ? new URL(url).host : '';
    for (const secret of [token, url, host]) if (secret) safe = safe.replaceAll(secret, '<hidden>');
  }
  return scrub(safe);
}
