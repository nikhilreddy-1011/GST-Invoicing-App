// What must hold before the pool is tried on real databases: refusals, encryption,
// reservations and what the cloud check is allowed to remove.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import Sqlite from 'better-sqlite3';
import { Accounts } from '../server/accounts.js';
import { mustNotOpen, registerSlot, sameDatabase } from '../server/books/register.js';
import { userObjects } from '../server/books/remote.js';
import { redact, seal, TokenError, unseal } from '../server/books/secrets.js';
import { RESERVATION_MS } from '../server/books/slots.js';
import { TursoDatabase } from '../server/db/turso.js';
import { runPoolCheck } from '../scripts/turso-pool-checks.js';
import { database, fakeCloud, TOKEN_KEY } from './pool-helpers.js';

const central = () => database('central');
const book = (n) => database(`book-${n}`);
const person = (name) => ({ username: name, email: `${name}@example.com`, passwordHash: 'x' });

let cloud;
let accounts;
let now;

beforeEach(() => {
  cloud = fakeCloud();
  now = Date.now();
});
afterEach(async () => {
  await accounts?.close();
  accounts = null;
  cloud.cleanUp();
});

const add = (n, slot = book(n), connect = cloud.connect) => registerSlot(accounts.pool, connect, central().url, { name: `book-${n}`, ...slot });
async function open(slots = 2) {
  accounts = await Accounts.open(cloud.dir, { turso: cloud.settings(), now: () => now });
  for (let n = 1; n <= slots; n += 1) await add(n);
  return accounts;
}
const slotRows = () => accounts.db.all('SELECT * FROM book_slots ORDER BY id');

describe('what counts as a refused token', () => {
  /** The real client library against a small server that always gives one answer. */
  async function answering(status, type, body, work) {
    const server = createServer((req, res) => {
      req.resume();
      res.writeHead(status, { 'content-type': type });
      res.end(body);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      return await work(`libsql://127.0.0.1:${server.address().port}?tls=0`);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  }
  const probe = (url) => mustNotOpen((options) => TursoDatabase.open(options), url, 'some-token', 'it is refused');

  for (const status of [401, 403]) {
    test(`HTTP ${status} is a refusal`, async () => {
      await answering(status, 'application/json', '{"error":"no"}', probe);
      await answering(status, 'text/plain', 'no', probe);
    });
  }
  for (const [status, type, body] of [
    [404, 'application/json', '{"error":"not found"}'],
    [404, 'text/plain', 'unauthorized'],
    [500, 'text/plain', 'unauthorized, forbidden 401'],
    [502, 'text/html', 'bad gateway'],
    [400, 'application/json', '{"error":"invalid token"}'],
    // The library drops the status for this shape, so it cannot be trusted as a refusal.
    [401, 'application/json', '{"message":"unauthorized","code":"UNAUTHORIZED"}'],
    [200, 'application/json', 'not json'],
  ]) {
    test(`HTTP ${status} with ${body} proves nothing`, async () => {
      await assert.rejects(answering(status, type, body, probe), /Could not check/);
    });
  }

  test('an unreachable server, a bad address and a missing database prove nothing', async () => {
    const closed = await answering(200, 'text/plain', '', async (url) => url);
    await assert.rejects(probe(closed), /Could not check/);
    await assert.rejects(probe('libsql://'), /Could not check/);
    await assert.rejects(probe('not an address'), /Could not check/);
  });
});

describe('token isolation when a database is registered', () => {
  for (const [from, to] of [
    ['book-1', 'book-2'],
    ['book-2', 'book-1'],
    ['book-1', 'central'],
    ['book-2', 'central'],
  ]) {
    test(`refuses when the ${from} token opens ${to}`, async () => {
      await open(0);
      cloud.shared.add(`token-of-${from} ${to}`);
      await assert.rejects(async () => {
        await add(1);
        await add(2);
      }, /Refused/);
      assert.ok((await slotRows()).every((slot) => slot.name !== 'book-2'));
    });
  }

  test('refuses a token that does not open its own database', async () => {
    await open(0);
    await assert.rejects(add(1, { url: book(1).url, token: book(2).token }), /opens its own database/);
    assert.deepEqual(await slotRows(), []);
  });

  test('refuses another spelling of the central or of a registered database', async () => {
    await open(1);
    assert.ok(sameDatabase('libsql://A.test', 'https://a.test./'));
    await assert.rejects(add(2, { url: 'https://CENTRAL.test/', token: book(2).token }), /central database/);
    await assert.rejects(add(2, { url: 'https://book-1.test', token: book(1).token }), /same database as book-1/);
  });
});

describe('stored tokens', () => {
  const key = Buffer.from(TOKEN_KEY, 'hex');
  const url = 'libsql://a.test';

  test('use a new random IV every time', () => {
    const sealed = Array.from({ length: 20 }, () => Buffer.from(seal(key, 'secret', url), 'base64'));
    assert.equal(new Set(sealed.map((bytes) => bytes.subarray(0, 12).toString('hex'))).size, 20);
  });

  test('are refused when any byte, the key or the address differs', () => {
    const bytes = Buffer.from(seal(key, 'secret', url), 'base64');
    for (let index = 0; index < bytes.length; index += 1) {
      const changed = Buffer.from(bytes);
      changed[index] ^= 1;
      assert.throws(() => unseal(key, changed.toString('base64'), url), TokenError, `byte ${index}`);
    }
    for (const length of [0, 12, 28, bytes.length - 1]) {
      assert.throws(() => unseal(key, bytes.subarray(0, length).toString('base64'), url), TokenError);
    }
    assert.throws(() => unseal(Buffer.alloc(32, 1), bytes.toString('base64'), url), TokenError);
    assert.throws(() => unseal(key.subarray(0, 16), bytes.toString('base64'), url), TokenError);
    assert.throws(() => unseal(key, bytes.toString('base64'), 'libsql://b.test'), TokenError);
    assert.throws(() => unseal(key, null, url), TokenError);
  });

  test('need a key of exactly 64 hex characters and a token', async () => {
    for (const tokenKey of [undefined, '', 'ab'.repeat(31), 'ab'.repeat(33), 'zz'.repeat(32)]) {
      await assert.rejects(Accounts.open(cloud.dir, { turso: { ...cloud.settings(), tokenKey } }), /64 hex/);
    }
    assert.throws(() => seal(key, '', url), /empty/);
  });

  test('that cannot be read stop the app from connecting', async () => {
    await open(1);
    const { userId } = await accounts.create(person('asha'));
    await accounts.db.run('UPDATE book_slots SET token_sealed = ?', ['AAAA']);
    cloud.opened.length = 0;
    await assert.rejects(accounts.book(userId), TokenError);
    assert.deepEqual(cloud.opened, []);
  });

  test('and addresses are removed from anything printed', () => {
    const text = redact('token plain-secret for host.example at libsql://host.example/x', [{ url: 'libsql://host.example', token: 'plain-secret' }]);
    assert.ok(!text.includes('plain-secret') && !text.includes('host.example'), text);
  });
});

describe('reservations and assignment', () => {
  test('processes that reserve at the same time never share a database', async () => {
    await open(0);
    for (let n = 1; n <= 6; n += 1) await accounts.pool.register({ name: `book-${n}`, ...book(n) });
    const child = fileURLToPath(new URL('./reserve-child.js', import.meta.url));
    const reserve = (name) =>
      new Promise((resolve, reject) => {
        const run = spawn(process.execPath, [child, path.join(cloud.dir, 'central.db'), name]);
        let out = '';
        let errors = '';
        run.stdout.on('data', (data) => (out += data));
        run.stderr.on('data', (data) => (errors += data));
        run.on('close', (code) => (code === 0 ? resolve(JSON.parse(out)) : reject(new Error(errors))));
      });
    const got = (await Promise.all(['a', 'b', 'c'].map(reserve))).flat();
    assert.equal(got.length, 6);
    assert.equal(new Set(got).size, 6);
  });

  test('an expired reservation goes to the next person, and the first can no longer use it', async () => {
    await open(1);
    await accounts.pool.reserve('asha@example.com');
    await assert.rejects(accounts.pool.reserve('bela@example.com'), { status: 503 });
    now += RESERVATION_MS;
    await accounts.pool.reserve('bela@example.com');
    await assert.rejects(accounts.create(person('asha')), { status: 503 });
    await accounts.create(person('bela'));
  });

  test('a sign up that fails leaves no account and keeps the reservation', async () => {
    await open(2);
    await accounts.create(person('asha'));
    await accounts.pool.reserve('other@example.com');
    await assert.rejects(accounts.create({ ...person('asha'), email: 'other@example.com' }));
    assert.deepEqual(
      (await slotRows()).map((slot) => slot.state),
      ['assigned', 'reserved'],
    );
    assert.equal((await accounts.db.get('SELECT COUNT(*) AS n FROM users')).n, 1);
  });

  test('an account that is being deleted gets no more databases', async () => {
    await open(2);
    const { userId } = await accounts.create(person('asha'));
    await accounts.remote.markForDeletion(userId);
    await assert.rejects(accounts.pool.assignSpare(userId), { status: 409 });
  });

  test('a database with a wrong owner claim is refused', async () => {
    await open(1);
    const { userId } = await accounts.create(person('asha'));
    await accounts.book(userId);
    await accounts.dropBook(userId);
    await cloud.look(book(1), (db) => db.run("UPDATE _owner SET claim = 'wrong'"));
    await assert.rejects(accounts.book(userId), { status: 503 });
  });

  test('deleting an account removes nothing from a database that holds something unknown', async () => {
    await open(1);
    const { userId } = await accounts.create(person('asha'));
    await accounts.book(userId);
    await cloud.look(book(1), (db) => db.exec('CREATE TABLE keep (id INTEGER)'));
    await accounts.remote.markForDeletion(userId);
    const before = await cloud.look(book(1), userObjects);
    await assert.rejects(accounts.remote.finishDeletion(userId), { status: 503 });
    assert.deepEqual(await cloud.look(book(1), userObjects), before);
  });
});

describe('what the cloud check may change', () => {
  const all = () => [central(), book(1), book(2)];
  const run = (log) => runPoolCheck({ connect: cloud.connect, central: central(), books: [book(1), book(2)], dir: cloud.dir, log });
  const everything = () => Promise.all(all().map((target) => cloud.look(target, userObjects)));

  for (const [index, name] of ['central', 'business 1', 'business 2'].entries()) {
    for (const statement of ['CREATE TABLE keep (id INTEGER)', 'CREATE VIEW keep AS SELECT 1 AS one']) {
      test(`${statement.split(' ')[1].toLowerCase()} in the ${name} database stops it before any change`, async () => {
        await cloud.look(all()[index], (db) => db.exec(statement));
        const before = await everything();
        assert.deepEqual(await run(), { refused: true, which: name });
        assert.deepEqual(await everything(), before);
      });
    }
  }

  for (const pair of ['token-of-book-1 book-2', 'token-of-book-2 book-1', 'token-of-book-1 central', 'token-of-book-2 central']) {
    test(`stops without any change when ${pair} works`, async () => {
      cloud.shared.add(pair);
      const lines = [];
      const outcome = await run((line) => lines.push(line));
      assert.equal(outcome.results.filter((result) => !result.ok).length, 1);
      assert.match(lines.at(-1), /No database was changed/);
      assert.deepEqual(await everything(), [[], [], []]);
    });
  }

  test('stops without any change when a token does not open its own database', async () => {
    // Already the emptiness check cannot look inside, so the run ends with an error.
    const books = [{ url: book(1).url, token: 'wrong' }, book(2)];
    await assert.rejects(runPoolCheck({ connect: cloud.connect, central: central(), books, dir: cloud.dir }), /401/);
    assert.deepEqual(await everything(), [[], [], []]);
  });

  test('needs three different databases', async () => {
    await assert.rejects(runPoolCheck({ connect: cloud.connect, central: central(), books: [book(1), book(1)], dir: cloud.dir }), /different/);
  });

  for (const [target, label] of [
    ['book-1', 'business 1'],
    ['central', 'central'],
  ]) {
    test(`leaves the ${label} database alone if something unknown appears in it during the run`, async () => {
      let added = false;
      const outcome = await run((line) => {
        if (added || !line.includes('books are prepared')) return;
        added = true;
        const raw = new Sqlite(path.join(cloud.dir, `${target}.db`));
        raw.exec('CREATE TABLE someone_elses (id INTEGER); INSERT INTO someone_elses VALUES (7)');
        raw.close();
      });
      assert.ok(outcome.results.some((result) => !result.ok && result.name === `cleanup of the ${label} database`));
      const rows = await cloud.look(database(target), (db) => db.all('SELECT id FROM someone_elses'));
      assert.deepEqual(rows, [{ id: 7 }]);
    });
  }
});
