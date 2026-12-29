// The slot pool against three real databases: one central and two business databases.
// All three must be empty. Only what this run made is removed again.
import { randomBytes } from 'node:crypto';
import { Accounts } from '../server/accounts.js';
import { mustNotOpen, mustOpen, registerSlot, sameDatabase } from '../server/books/register.js';
import { DROP_BOOK, unknownObjects, userObjects } from '../server/books/remote.js';
import { redact } from '../server/books/secrets.js';
import { SqliteDatabase } from '../server/db/sqlite.js';
import { loadSampleData } from '../server/services/sample.js';
import { todayInIndia } from '../shared/dates.js';

const MARKER = 'gst_pool_check';
// Children before parents.
const CENTRAL_TABLES = [
  'recoveries',
  'lost_databases',
  'restores',
  'quarantined_slots',
  'deleted_accounts',
  'journal_checkpoints',
  'account_deletions',
  'book_slots',
  'password_resets',
  'phone_codes',
  'email_codes',
  'attempts',
  'sessions',
  'users',
  '_schema_version',
  MARKER,
];
const DROP_CENTRAL = CENTRAL_TABLES.map((name) => `DROP TABLE IF EXISTS ${name}`).join(';\n');
const signature = ({ type, name }) => `${type} ${name}`;
const NAMES = ['central', 'business 1', 'business 2'];

const ensure = (condition, message) => {
  if (!condition) throw new Error(message);
};

async function using(connect, { url, token }, work) {
  const db = await connect({ url, authToken: token });
  try {
    return await work(db);
  } finally {
    await db.close();
  }
}

/** What the app puts into a central database, worked out on an empty one in memory. */
async function centralObjects(dir) {
  const connect = async () => new SqliteDatabase(':memory:');
  const reference = await Accounts.open(dir, { turso: { url: 'libsql://reference.invalid', authToken: 'none', tokenKey: '0'.repeat(64), connect } });
  try {
    return new Set([...(await userObjects(reference.db)).map(signature), `table ${MARKER}`]);
  } finally {
    await reference.close();
  }
}

export async function runPoolCheck({ connect, central, books, dir, log = () => {} }) {
  const all = [central, ...books];
  ensure(
    all.every((one, index) => all.slice(index + 1).every((other) => !sameDatabase(one.url, other.url))),
    'Three different databases are needed.',
  );
  // Nothing is changed unless every database is empty.
  for (const [index, database] of all.entries()) {
    const found = await using(connect, database, userObjects);
    if (found.length) return { refused: true, which: NAMES[index] };
  }

  const results = [];
  const check = async (name, work) => {
    const started = Date.now();
    try {
      const note = await work();
      results.push({ name, ok: true });
      log(`PASS  ${name} (${Date.now() - started} ms)${note ? `: ${note}` : ''}`);
    } catch (error) {
      results.push({ name, ok: false });
      log(`FAIL  ${name}: ${redact(`${error.code ?? error.name}: ${error.message}`, all)}`);
    }
  };

  // Token isolation comes first. It only reads, and if it fails nothing else is tried.
  for (const [index, database] of all.entries()) {
    const name = `the ${NAMES[index]} token opens its own database`;
    await check(name, () => mustOpen(connect, database.url, database.token, name));
  }
  for (const [from, holder] of all.entries()) {
    for (const [to, target] of all.entries()) {
      if (from === to) continue;
      const name = `the ${NAMES[from]} token is refused by the ${NAMES[to]} database`;
      await check(name, () => mustNotOpen(connect, target.url, holder.token, name));
    }
  }
  if (results.some((result) => !result.ok)) {
    log('Stopped: token isolation is not proven. No database was changed.');
    return { refused: false, results };
  }

  const expected = await centralObjects(dir);
  const run = randomBytes(16).toString('hex');
  // Fails if a second run got here first. Outside `try`, so nothing is then removed.
  await using(connect, central, (db) =>
    db.transaction(async (tx) => {
      await tx.exec(`CREATE TABLE ${MARKER} (run TEXT NOT NULL)`);
      await tx.run(`INSERT INTO ${MARKER} (run) VALUES (?)`, [run]);
    }),
  );

  const turso = { url: central.url, authToken: central.token, tokenKey: randomBytes(32).toString('hex'), connect };
  let accounts;
  const person = (name) => ({ username: name, email: `${name}@example.com`, passwordHash: 'not-a-real-hash' });
  const slotOf = (userId) => accounts.pool.activeSlot(userId);
  const bookAt = (slot) => books.find((book) => sameDatabase(book.url, slot.url));
  const remove = async (userId) => {
    await accounts.remote.markForDeletion(userId);
    await accounts.remote.finishDeletion(userId);
  };
  // The owner claims that this run made. A book with any other owner is never touched.
  const claims = new Set([run]);
  let first;
  let second;

  try {
    await check('the central database is set up and both databases are registered', async () => {
      accounts = await Accounts.open(dir, { turso });
      for (const [index, book] of books.entries()) await registerSlot(accounts.pool, connect, central.url, { name: `book-${index + 1}`, ...book });
      ensure((await accounts.pool.counts()).free === 2, 'Both databases should be free.');
    });
    await check('two sign ups at the same moment get different databases', async () => {
      [first, second] = await Promise.all(['first', 'second'].map(async (name) => (await accounts.create(person(name))).userId));
      ensure((await slotOf(first)).id !== (await slotOf(second)).id, 'Both got the same database.');
    });
    for (const { claim } of (await accounts?.db.all('SELECT claim FROM book_slots WHERE claim IS NOT NULL')) ?? []) claims.add(claim);
    await check('with no free database, a sign up is refused', async () => {
      await accounts.pool.reserve('third@example.com').then(
        () => ensure(false, 'A database was given out although none was free.'),
        (error) => ensure(error.status === 503, error.message),
      );
    });
    await check('both books are prepared with their owner', async () => {
      for (const userId of [first, second]) {
        const { db } = await accounts.book(userId);
        ensure((await db.get('SELECT user_id FROM _owner')).user_id === userId, 'Wrong owner.');
      }
    });
    await check('the sample data loads within the time Turso allows', async () => {
      await loadSampleData((await accounts.book(first)).db, todayInIndia());
    });
    await check('one account does not see the data of another', async () => {
      ensure((await (await accounts.book(first)).db.get('SELECT COUNT(*) AS n FROM customers')).n > 0, 'The sample customers are missing.');
      ensure((await (await accounts.book(second)).db.get('SELECT COUNT(*) AS n FROM customers')).n === 0, 'Data leaked into the other book.');
    });
    await check('the status page queries work', async () => {
      const store = await accounts.book(first);
      ensure(await store.db.quickCheck(), 'The quick check did not answer ok.');
      return `size reported: ${await store.sizeInBytes()} bytes`;
    });
    for (const [column, wrong] of [
      ['user_id', 999999],
      ['claim', run],
    ]) {
      await check(`a database with a wrong owner ${column} is refused`, async () => {
        const store = await accounts.book(second);
        const slot = await slotOf(second);
        const right = (await store.db.get(`SELECT ${column} AS value FROM _owner`)).value;
        await store.db.run(`UPDATE _owner SET ${column} = ?`, [wrong]);
        await accounts.dropBook(second);
        try {
          await accounts.book(second).then(
            () => ensure(false, 'It was opened.'),
            (error) => ensure(error.status === 503, error.message),
          );
        } finally {
          await using(connect, bookAt(slot), (db) => db.run(`UPDATE _owner SET ${column} = ?`, [right]));
        }
      });
    }
    await check('an interrupted deletion is finished after a restart', async () => {
      const released = bookAt(await slotOf(first));
      await accounts.remote.markForDeletion(first);
      await accounts.close();
      accounts = await Accounts.open(dir, { turso });
      await accounts.remote.recover();
      ensure(!(await accounts.db.get('SELECT 1 FROM users WHERE id = ?', [first])), 'The account is still there.');
      ensure((await accounts.pool.counts()).free === 1, 'The database was not released.');
      ensure((await using(connect, released, userObjects)).length === 0, 'The released database is not empty.');
    });
    await check('an account can also hold a spare database, and deleting it releases both', async () => {
      await accounts.pool.assignSpare(second);
      ensure((await accounts.pool.counts()).assigned === 2, 'Expected an active and a spare database.');
      await remove(second);
      ensure((await accounts.pool.counts()).free === 2, 'Both should be free again.');
    });
  } finally {
    await accounts?.close().catch(() => {});
    for (const [index, book] of books.entries()) {
      await check(`cleanup of the business ${index + 1} database`, () =>
        using(connect, book, (db) =>
          db.transaction(async (tx) => {
            const objects = await userObjects(tx);
            if (!objects.length) return;
            const unknown = unknownObjects(objects);
            ensure(!unknown.length, `It holds things this test did not make, so it was left as it is: ${unknown.join(', ')}`);
            const owner = await tx.get('SELECT claim FROM _owner WHERE id = 1');
            ensure(owner && claims.has(owner.claim), 'Its owner record is not from this run, so it was left as it is.');
            await tx.exec(DROP_BOOK);
          }),
        ),
      );
    }
    await check('cleanup of the central database', () =>
      using(connect, central, (db) =>
        db.transaction(async (tx) => {
          const unknown = (await userObjects(tx)).map(signature).filter((object) => !expected.has(object));
          ensure(!unknown.length, `It holds things this test did not make, so it was left as it is: ${unknown.join(', ')}`);
          ensure((await tx.get(`SELECT run FROM ${MARKER}`))?.run === run, 'Its marker is not from this run, so it was left as it is.');
          await tx.exec(DROP_CENTRAL);
        }),
      ),
    );
  }
  return { refused: false, results };
}
