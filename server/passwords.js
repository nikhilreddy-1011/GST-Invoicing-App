import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(scrypt);

// Each guess costs an attacker about 32 MB of memory and a noticeable amount of time.
const COST = { N: 2 ** 15, r: 8, p: 3 };
const MAX_MEMORY = 64 * 1024 * 1024;
const KEY_LENGTH = 64;
// Versions 1.0 and 1.1 used these weaker settings and stored only "salt:key".
const OLD_COST = { N: 2 ** 14, r: 8, p: 1 };

const derive = (password, salt, cost) => scryptAsync(password, salt, KEY_LENGTH, { ...cost, maxmem: MAX_MEMORY });

/** Stored as "scrypt:N:r:p:salt:key", so the settings can become stronger later. */
export async function hashPassword(password) {
  const salt = randomBytes(16);
  const key = await derive(password, salt, COST);
  return ['scrypt', COST.N, COST.r, COST.p, salt.toString('hex'), key.toString('hex')].join(':');
}

function parse(stored) {
  const parts = stored.split(':');
  if (parts.length === 2) return { cost: OLD_COST, salt: parts[0], key: parts[1] };
  const [, N, r, p, salt, key] = parts;
  return { cost: { N: Number(N), r: Number(r), p: Number(p) }, salt, key };
}

export async function passwordMatches(password, stored) {
  const { cost, salt, key } = parse(stored);
  return timingSafeEqual(await derive(password, Buffer.from(salt, 'hex'), cost), Buffer.from(key, 'hex'));
}

export function isOldHash(stored) {
  const { cost } = parse(stored);
  return cost.N !== COST.N || cost.r !== COST.r || cost.p !== COST.p;
}
