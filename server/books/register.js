// Puts databases that were made by hand in Turso into the pool, after checking each one.
import { userObjects } from './remote.js';
import { scrub } from './secrets.js';

/**
 * True only for an HTTP 401 or 403, as the client library records it. A message that merely
 * says "unauthorized" or "not found", a 404, a timeout or a bad address proves nothing.
 */
export function isDenied(error) {
  for (let cause = error; cause; cause = cause.cause) {
    if (cause.name === 'HttpServerError') return cause.status === 401 || cause.status === 403;
  }
  return false;
}

const hostOf = (url) => new URL(url).host.toLowerCase().replace(/\.(?=:|$)/, '');
/** Two spellings of one address are one database. */
export const sameDatabase = (first, second) => hostOf(first) === hostOf(second);

export const isRemoteAddress = (url) => /^(libsql|https):\/\//.test(url) && URL.canParse(url) && Boolean(new URL(url).host);

const reason = (error) => scrub(`${error.code ?? error.name}: ${error.message}`);

/** The token must work on its own database. Without this, a refusal elsewhere means nothing. */
export async function mustOpen(connect, url, authToken, what, work = (db) => db.get('SELECT 1')) {
  let db;
  try {
    db = await connect({ url, authToken });
    await work(db);
  } catch (error) {
    throw new Error(`Could not confirm that ${what}. ${reason(error)}`);
  } finally {
    await db?.close();
  }
}

/** The database must answer this token with a refusal. Anything else fails. */
export async function mustNotOpen(connect, url, authToken, what) {
  let db;
  try {
    // A plain read, so that a token that may only read is not mistaken for a refused one.
    db = await connect({ url, authToken, verify: false });
    await db.get('SELECT 1');
  } catch (error) {
    if (isDenied(error)) return;
    throw new Error(`Could not check that ${what}. ${reason(error)}`);
  } finally {
    await db?.close();
  }
  throw new Error(`Refused: it is not true that ${what}.`);
}

export async function registerSlot(pool, connect, centralUrl, { name, url, token }) {
  if (!isRemoteAddress(url)) throw new Error(`${name}: the address must start with libsql:// or https://.`);
  if (sameDatabase(url, centralUrl)) throw new Error(`${name} is the central database. A business database must be a separate one.`);
  const slots = await pool.db.all(`SELECT name, url, token_sealed, id IN (SELECT slot_id FROM quarantined_slots) AS aside FROM book_slots ORDER BY id`);
  const known = slots.find((slot) => slot.url === url);
  const others = slots.filter((slot) => slot !== known);
  const twin = others.find((slot) => sameDatabase(slot.url, url));
  if (twin) throw new Error(`${name} is the same database as ${twin.name}.`);

  try {
    await mustOpen(connect, url, token, `the token of ${name} opens its own database`, async (db) => {
      if (!known && (await userObjects(db)).length) throw new Error('It is not empty. Only a new, empty database can be added.');
    });
  } catch (error) {
    // A database that was set aside may be gone for good. It must not stop the others from being added.
    if (known?.aside) return 'set aside and not answering, left as it is';
    throw error;
  }
  await mustNotOpen(connect, centralUrl, token, `the token of ${name} cannot open the central database`);
  for (const other of others) {
    await mustNotOpen(connect, other.url, token, `the token of ${name} cannot open ${other.name}`).catch((error) => {
      // For a database that was set aside and does not answer there is nothing to check. If it
      // opens, that is still refused.
      if (!other.aside || !error.message.startsWith('Could not check')) throw error;
    });
    await mustNotOpen(connect, url, pool.token(other), `the token of ${other.name} cannot open ${name}`);
  }
  return pool.register({ name, url, token });
}

/** BOOK_1_URL and BOOK_1_TOKEN, BOOK_2_URL and BOOK_2_TOKEN, and so on. */
export function slotsFrom(env) {
  const slots = [];
  for (let n = 1; env[`BOOK_${n}_URL`] || env[`BOOK_${n}_TOKEN`]; n += 1) {
    const url = env[`BOOK_${n}_URL`];
    const token = env[`BOOK_${n}_TOKEN`];
    if (!url || !token) throw new Error(`Set both BOOK_${n}_URL and BOOK_${n}_TOKEN.`);
    slots.push({ name: `book-${n}`, url, token });
  }
  return slots;
}
