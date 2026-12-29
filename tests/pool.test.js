// The pool of business databases. These run on local files, which proves the app's logic
// but nothing about Turso Cloud: for that there is scripts/turso-pool-check.js.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { registerSlot, slotsFrom } from '../server/books/register.js';
import { userObjects } from '../server/books/remote.js';
import { scrub, seal, unseal } from '../server/books/secrets.js';
import { RESERVATION_MS } from '../server/books/slots.js';
import { loadConfig } from '../server/config.js';
import { runPoolCheck } from '../scripts/turso-pool-checks.js';
import { BUSINESS, startApp } from './helpers.js';
import { database, fakeCloud, TOKEN_KEY } from './pool-helpers.js';

const phoneOf = (name) => `+9198${String([...name].reduce((sum, letter) => sum * 31 + letter.charCodeAt(0), 7) % 1e8).padStart(8, '0')}`;
const person = (name) => ({
  fullName: name,
  username: name,
  email: `${name}@example.com`,
  phone: phoneOf(name),
  password: 'correct horse battery',
  confirmPassword: 'correct horse battery',
});
const login = (name) => ({ login: `${name}@example.com`, password: 'correct horse battery' });
const customer = { name: 'Only Mine Ltd', stateCode: '27', address: 'Pune' };

let cloud;
let app;
const central = () => database('central');
const book = (n) => database(`book-${n}`);

async function start(slots = 2, options = {}) {
  app = await startApp({ turso: cloud.settings(), ...options });
  for (let n = 1; n <= slots; n += 1) await registerSlot(app.accounts.pool, cloud.connect, central().url, { name: `book-${n}`, ...book(n) });
  return app;
}
const signUp = async (name) => {
  app.signOutLocally();
  const response = await app.signUp(person(name));
  assert.equal(response.status, 201, response.body?.message);
};
const signIn = async (name) => {
  app.signOutLocally();
  assert.equal((await app.login(login(name))).status, 200);
};
const deleteAccount = () => app.send('DELETE', '/api/account', { currentPassword: 'correct horse battery' });
const userId = async (name) => (await app.accounts.db.get('SELECT id FROM users WHERE email = ?', [`${name}@example.com`]))?.id;
const slots = () => app.accounts.db.all('SELECT name, state, role, user_id FROM book_slots ORDER BY id');
const states = async () => (await slots()).map((slot) => slot.state);
const contents = (n) => cloud.look(book(n), userObjects);

beforeEach(() => {
  cloud = fakeCloud();
});
afterEach(async () => {
  await app?.stop();
  app = null;
  cloud.cleanUp();
});

describe('giving out databases', () => {
  test('the first account gets the first database, the second another one', async () => {
    await start();
    await signUp('asha');
    await signUp('bela');
    assert.deepEqual(await slots(), [
      { name: 'book-1', state: 'assigned', role: 'active', user_id: await userId('asha') },
      { name: 'book-2', state: 'assigned', role: 'active', user_id: await userId('bela') },
    ]);
  });

  test('sign ups at the same moment never get the same database', async () => {
    await start(2);
    const ids = await Promise.all(['a@x.in', 'b@x.in'].map((email) => app.accounts.pool.reserve(email)));
    assert.equal(new Set(ids).size, 2);
    const attempts = await Promise.allSettled(['one', 'two', 'three'].map((name) => app.accounts.create({ ...person(name), passwordHash: 'x' })));
    assert.equal(attempts.filter((attempt) => attempt.status === 'fulfilled').length, 0, 'both are held for someone else');
    const owners = await Promise.all(['a', 'b'].map((name) => app.accounts.create({ username: name, email: `${name}@x.in`, passwordHash: 'x' })));
    assert.equal(new Set((await slots()).map((slot) => slot.user_id)).size, 2);
    assert.equal(owners.length, 2);
  });

  test('when two want the last database, one gets it and the other account is not created', async () => {
    await start(1);
    const attempts = await Promise.allSettled(['one', 'two'].map((name) => app.accounts.create({ ...person(name), passwordHash: 'x' })));
    assert.deepEqual(attempts.map((attempt) => attempt.status).sort(), ['fulfilled', 'rejected']);
    assert.equal(attempts.find((attempt) => attempt.status === 'rejected').reason.status, 503);
    assert.equal((await app.accounts.db.get('SELECT COUNT(*) AS n FROM users')).n, 1);
  });

  test('with no free database no code is sent', async () => {
    await start(1);
    await signUp('asha');
    const sent = app.mails.length;
    const response = await app.send('POST', '/api/sign-up', { ...person('bela') });
    assert.equal(response.status, 503);
    assert.match(response.body.message, /all places are taken/);
    assert.equal(app.mails.length, sent);
    assert.equal((await app.accounts.db.get("SELECT COUNT(*) AS n FROM email_codes WHERE purpose = 'sign-up'")).n, 0);
  });

  test('an abandoned sign up releases its database after a while', async () => {
    await start(1);
    let now = Date.now();
    app.clock.now = () => now;
    const started = await app.send('POST', '/api/sign-up', person('asha'));
    assert.deepEqual(await states(), ['free'], 'nothing is held for an unproved address');
    assert.equal((await app.send('POST', '/api/sign-up/confirm', { challenge: started.body.challenge, code: app.lastCode() })).status, 202);
    assert.deepEqual(await states(), ['reserved']);
    assert.equal((await app.send('POST', '/api/sign-up', person('bela'))).status, 503);
    now += RESERVATION_MS + 1;
    await signUp('bela');
    assert.deepEqual(await states(), ['assigned']);
  });

  test('a code that cannot be sent releases the database', async () => {
    await start(1);
    const release = app.accounts.pool.release.bind(app.accounts.pool);
    let released = 0;
    app.accounts.pool.release = (email) => {
      released += 1;
      return release(email);
    };
    const started = await app.send('POST', '/api/sign-up', person('asha'));
    app.fast2sms.failure = (_action, answer) => answer(false, 'Insufficient balance');
    const confirmed = await app.send('POST', '/api/sign-up/confirm', { challenge: started.body.challenge, code: app.lastCode() });
    assert.ok(confirmed.body.notice);
    assert.equal(released, 1);
    assert.deepEqual(await states(), ['free']);
  });

  test('one account may hold spares, but only one database in use', async () => {
    await start(2);
    await signUp('asha');
    const id = await userId('asha');
    await app.accounts.pool.assignSpare(id);
    assert.deepEqual(
      (await slots()).map((slot) => [slot.role, slot.user_id]),
      [
        ['active', id],
        ['spare', id],
      ],
    );
    await assert.rejects(app.accounts.db.run("UPDATE book_slots SET role = 'active'"), /UNIQUE/);
  });
});

describe('keeping accounts apart', () => {
  test('each account reads and writes only its own database', async () => {
    await start();
    await signUp('asha');
    assert.equal((await app.send('POST', '/api/customers', customer)).status, 201);
    await signUp('bela');
    const tried = await app.send('GET', '/api/customers?userId=1&database=book-1', undefined, { 'X-Database': 'book-1' });
    assert.ok(!JSON.stringify(tried.body).includes(customer.name));
    assert.equal((await app.send('GET', '/api/customers')).body.length, 0);
    assert.equal((await cloud.look(book(1), (db) => db.get('SELECT COUNT(*) AS n FROM customers'))).n, 1);
  });

  test('a database whose owner record names someone else is refused and left alone', async () => {
    await start();
    await signUp('asha');
    await app.send('POST', '/api/customers', customer);
    await cloud.look(book(1), (db) => db.run('UPDATE _owner SET user_id = 99'));
    await app.accounts.dropBook(await userId('asha'));
    const response = await app.send('GET', '/api/customers');
    assert.equal(response.status, 503);
    assert.ok(!JSON.stringify(response.body).includes(customer.name));
    assert.equal((await cloud.look(book(1), (db) => db.get('SELECT COUNT(*) AS n FROM customers'))).n, 1);
  });

  test('central records that point at another account database do not open it', async () => {
    await start();
    await signUp('asha');
    await app.send('POST', '/api/customers', customer);
    await signUp('bela');
    await app.send('GET', '/api/customers');
    // Swap the two addresses and tokens, as a damaged central record would.
    const rows = await app.accounts.db.all('SELECT id, url, token_sealed FROM book_slots ORDER BY id');
    for (const row of rows) await app.accounts.db.run('UPDATE book_slots SET url = ? WHERE id = ?', [`libsql://moving-${row.id}.test`, row.id]);
    for (const [index, row] of rows.entries()) {
      const other = rows[1 - index];
      await app.accounts.db.run('UPDATE book_slots SET url = ?, token_sealed = ? WHERE id = ?', [other.url, other.token_sealed, row.id]);
    }
    await app.accounts.dropBook(await userId('bela'));
    assert.equal((await app.send('GET', '/api/customers')).status, 503);
  });

  test('a database that lost its tables is reported, not quietly made new', async () => {
    await start(1);
    await signUp('asha');
    await app.send('GET', '/api/customers');
    await app.accounts.dropBook(await userId('asha'));
    await cloud.look(book(1), async (db) => {
      for (const { type, name } of await db.all("SELECT type, name FROM sqlite_master WHERE type = 'view'")) await db.exec(`DROP ${type} ${name}`);
      await db.exec('PRAGMA foreign_keys = OFF');
      for (const { name } of await db.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"))
        await db.exec(`DROP TABLE ${name}`);
    });
    assert.equal((await app.send('GET', '/api/customers')).status, 503);
    assert.deepEqual(await contents(1), []);
  });

  test('a failed connection is not kept, and the next request uses the same database', async () => {
    await start();
    await signUp('asha');
    cloud.down.add(book(1).url);
    assert.equal((await app.send('GET', '/api/customers')).status, 503);
    assert.equal(app.accounts.remote.cache.size, 0);
    cloud.down.clear();
    cloud.opened.length = 0;
    assert.equal((await app.send('GET', '/api/customers')).status, 200);
    assert.deepEqual(cloud.opened, ['book-1']);
  });

  test('a backup downloads and restores through a spare database', async () => {
    await start(2);
    await signUp('asha');
    await app.send('POST', '/api/customers', customer);
    const backup = await app.send('GET', '/api/backup');
    assert.equal(backup.status, 200);
    await app.send('POST', '/api/customers', { ...customer, name: 'Added Later' });

    assert.equal((await app.send('POST', '/api/restore', backup.bytes)).status, 204);
    assert.deepEqual(
      (await app.send('GET', '/api/customers')).body.map((entry) => entry.name),
      ['Only Mine Ltd'],
    );
    assert.deepEqual(
      (await slots()).map((slot) => slot.role),
      ['spare', 'active'],
    );
    // The replaced database still holds the newer data.
    assert.equal((await cloud.look(book(1), (db) => db.get('SELECT COUNT(*) AS n FROM customers'))).n, 2);
    // A second restore empties it and uses it again.
    assert.equal((await app.send('POST', '/api/restore', backup.bytes)).status, 204);
    assert.equal((await app.send('GET', '/api/customers')).body.length, 1);
  });

  test('a restore that is interrupted leaves the data as it was and can be repeated', async () => {
    await start(2);
    await signUp('asha');
    const backup = await app.send('GET', '/api/backup');
    await app.send('POST', '/api/customers', customer);
    cloud.down.add(book(2).url);
    assert.equal((await app.send('POST', '/api/restore', backup.bytes)).status, 503);
    assert.equal((await app.send('GET', '/api/customers')).body.length, 1);
    cloud.down.clear();
    await app.accounts.remote.tidyRestores();
    assert.deepEqual(await states(), ['assigned', 'free']);
    assert.equal((await app.send('POST', '/api/restore', backup.bytes)).status, 204);
    assert.equal((await app.send('GET', '/api/customers')).body.length, 0);
  });

  /** Every business row of one database, without the lease and the write counter. */
  const rows = (n) =>
    cloud.look(book(n), async (db) => {
      const tables = await db.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT IN ('maintenance', 'data_generation') ORDER BY name");
      const all = {};
      for (const { name } of tables) all[name] = await db.all(`SELECT * FROM "${name}" ORDER BY 1, 2`);
      return all;
    });
  const leases = (n) => cloud.look(book(n), (db) => db.all('SELECT owner FROM maintenance'));
  /** Run `hook` once, just before the restore writes its first business row into book 2. */
  const whileLoading = (hook) => {
    const connect = app.accounts.remote.connect;
    let done = false;
    app.accounts.remote.connect = async (options) => {
      const db = await connect(options);
      if (options.url !== book(2).url) return db;
      const run = db.run.bind(db);
      db.run = async (sql, args) => {
        if (!done && sql.startsWith('INSERT INTO "business"')) {
          done = true;
          await hook();
        }
        return run(sql, args);
      };
      return db;
    };
  };
  const prepare = async () => {
    await start(2);
    await signUp('asha');
    assert.equal((await app.send('PUT', '/api/business', BUSINESS)).status, 200);
    const backup = await app.send('GET', '/api/backup');
    await app.send('POST', '/api/customers', customer);
    return backup.bytes;
  };

  test('an interrupted restore closes the uploaded file, keeps every row and gives the pause back', async () => {
    const backup = await prepare();
    const before = await rows(1);
    cloud.down.add(book(2).url);
    assert.equal((await app.send('POST', '/api/restore', backup)).status, 503);
    // Windows refuses to delete a file that is still open. Linux lists open files here.
    if (process.platform === 'linux') {
      const open = readdirSync('/proc/self/fd').flatMap((fd) => {
        try {
          return [readlinkSync(`/proc/self/fd/${fd}`)];
        } catch {
          return [];
        }
      });
      assert.deepEqual(
        open.filter((file) => /upload-.*\.tmp/.test(file)),
        [],
      );
    }
    assert.deepEqual(await rows(1), before);
    assert.deepEqual(await leases(1), []);
    cloud.down.clear();
    assert.equal((await app.send('POST', '/api/restore', backup)).status, 204);
    assert.deepEqual(await rows(1), before, 'the replaced database is kept as it was');
    assert.deepEqual(await leases(2), []);
  });

  test('a lost reply at the switch does not remove the replaced database', async () => {
    const backup = await prepare();
    const before = await rows(1);
    const central = app.accounts.db;
    const transaction = central.transaction.bind(central);
    let lost = false;
    central.transaction = async (work) => {
      const result = await transaction(work);
      if (!lost && (await central.get("SELECT 1 FROM restores WHERE state = 'switched'"))) {
        lost = true;
        throw Object.assign(new Error('the reply was lost'), { kind: 'network' });
      }
      return result;
    };
    assert.equal((await app.send('POST', '/api/restore', backup)).status, 503);
    assert.deepEqual(await rows(1), before);
    assert.deepEqual((await app.send('GET', '/api/customers')).body, [], 'the switch had happened');
  });

  test('a restore that lost its pause does not switch', async () => {
    const backup = await prepare();
    const before = await rows(1);
    whileLoading(() => cloud.look(book(1), (db) => db.run('DELETE FROM maintenance')));
    assert.equal((await app.send('POST', '/api/restore', backup)).status, 503);
    assert.deepEqual(await rows(1), before);
    assert.deepEqual(await states(), ['assigned', 'free']);
    assert.equal((await app.send('GET', '/api/customers')).body.length, 1);
  });

  test('a tidy-up during a restore does not remove the replaced database', async () => {
    const backup = await prepare();
    const before = await rows(1);
    let tidy;
    whileLoading(async () => {
      tidy = app.accounts.remote.tidyRestores();
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    assert.equal((await app.send('POST', '/api/restore', backup)).status, 204);
    await tidy;
    assert.deepEqual(await rows(1), before);
  });

  test('restore needs a spare database, and refuses a file that is not a backup', async () => {
    await start(1);
    await signUp('asha');
    const backup = await app.send('GET', '/api/backup');
    assert.equal((await app.send('POST', '/api/restore', backup.bytes)).status, 503);
    assert.equal((await app.send('POST', '/api/restore', Buffer.from('anything'))).status, 400);
    // The book takes changes again afterwards: the lease was given back.
    assert.equal((await app.send('POST', '/api/customers', customer)).status, 201);
  });
});

describe('deleting an account', () => {
  test('removes the data and releases the database for the next account', async () => {
    await start(1);
    await signUp('asha');
    await app.send('POST', '/api/customers', customer);
    assert.equal((await deleteAccount()).status, 204);
    assert.deepEqual(await states(), ['free']);
    assert.deepEqual(await contents(1), []);
    assert.equal(await userId('asha'), undefined);
    await signUp('bela');
    assert.equal((await app.send('GET', '/api/customers')).body.length, 0);
  });

  test('needs the current password', async () => {
    await start(1);
    await signUp('asha');
    assert.equal((await app.send('DELETE', '/api/account', { currentPassword: 'wrong password here' })).status, 400);
    assert.deepEqual(await states(), ['assigned']);
  });

  test('also empties and releases spare databases', async () => {
    await start(2);
    await signUp('asha');
    await app.accounts.pool.assignSpare(await userId('asha'));
    assert.equal((await deleteAccount()).status, 204);
    assert.deepEqual(await states(), ['free', 'free']);
  });

  test('that is interrupted closes the account at once and is finished after a restart', async () => {
    await start(1, { keepDir: true });
    await signUp('asha');
    await app.send('POST', '/api/customers', customer);
    cloud.down.add(book(1).url);
    assert.equal((await deleteAccount()).status, 503);
    assert.deepEqual(await states(), ['wiping']);
    assert.equal((await app.send('GET', '/api/customers')).status, 401);
    app.signOutLocally();
    assert.equal((await app.send('POST', '/api/login', login('asha'))).status, 401);
    await assert.rejects(app.accounts.pool.reserve('bela@example.com'), { status: 503 });

    await app.stop();
    cloud.down.clear();
    app = await startApp({ turso: cloud.settings() });
    await app.accounts.remote.recover();
    assert.deepEqual(await states(), ['free']);
    assert.deepEqual(await contents(1), []);
    assert.equal(await userId('asha'), undefined);
  });

  test('that stopped after the data was removed only releases the database', async () => {
    await start(1);
    await signUp('asha');
    await app.send('GET', '/api/customers');
    const id = await userId('asha');
    await app.accounts.remote.markForDeletion(id);
    const [slot] = await app.accounts.db.all('SELECT * FROM book_slots');
    await app.accounts.remote.wipe(slot);
    await app.accounts.remote.recover();
    assert.deepEqual(await states(), ['free']);
    assert.equal(await userId('asha'), undefined);
  });

  test('never empties a database that belongs to someone else', async () => {
    await start(1);
    await signUp('asha');
    await app.send('POST', '/api/customers', customer);
    await cloud.look(book(1), (db) => db.run("UPDATE _owner SET claim = 'another'"));
    assert.equal((await deleteAccount()).status, 503);
    assert.deepEqual(await states(), ['wiping']);
    assert.equal((await cloud.look(book(1), (db) => db.get('SELECT COUNT(*) AS n FROM customers'))).n, 1);
  });
});

describe('registering databases', () => {
  test('stores the token encrypted and accepts the same database again', async () => {
    await start(1);
    const row = await app.accounts.db.get('SELECT * FROM book_slots');
    assert.ok(!JSON.stringify(row).includes(book(1).token));
    assert.equal(app.accounts.pool.token(row), book(1).token);
    assert.equal(await registerSlot(app.accounts.pool, cloud.connect, central().url, { name: 'book-1', ...book(1) }), 'updated');
  });

  test('refuses the central database, a used database and a token that opens too much', async () => {
    await start(0);
    const add = (slot, connect = cloud.connect) => registerSlot(app.accounts.pool, connect, central().url, { name: 'book-1', ...slot });
    await assert.rejects(add(central()), /central database/);
    await cloud.look(book(1), (db) => db.exec('CREATE TABLE keep (id INTEGER)'));
    await assert.rejects(add(book(1)), /not empty/);
    const open = (options) => cloud.connect({ ...options, authToken: `token-of-${new URL(options.url).hostname.replace('.test', '')}` });
    await assert.rejects(add(book(2), open), /cannot open the central database/);
    await assert.rejects(add({ url: 'file:local.db', token: 'x' }), /libsql/);
    assert.deepEqual(await slots(), []);
  });

  test('tokens cannot be moved to another address, and are removed from messages', () => {
    const key = Buffer.from(TOKEN_KEY, 'hex');
    const sealed = seal(key, 'secret', 'libsql://a.test');
    assert.equal(unseal(key, sealed, 'libsql://a.test'), 'secret');
    assert.throws(() => unseal(key, sealed, 'libsql://b.test'));
    assert.equal(scrub('failed libsql://a-b.turso.io/x eyJab.cd-e.fg_h at db.aws.turso.io'), 'failed <address> <token> at <address>');
  });

  test('reads numbered pairs from the environment', () => {
    assert.deepEqual(slotsFrom({ BOOK_1_URL: 'libsql://a', BOOK_1_TOKEN: 't' }), [{ name: 'book-1', url: 'libsql://a', token: 't' }]);
    assert.throws(() => slotsFrom({ BOOK_1_URL: 'libsql://a' }), /BOOK_1_TOKEN/);
  });

  test('local files stay the default, and Turso needs all three settings', () => {
    assert.equal(loadConfig({}).turso, null);
    assert.throws(() => loadConfig({ DB_DRIVER: 'turso' }), /TURSO_TOKEN_KEY/);
    assert.throws(() => loadConfig({ DB_DRIVER: 'mysql' }), /sqlite or turso/);
    const settings = { DB_DRIVER: 'turso', TURSO_DATABASE_URL: 'libsql://c', TURSO_AUTH_TOKEN: 't', TURSO_TOKEN_KEY: TOKEN_KEY };
    assert.throws(() => loadConfig(settings), /RECOVERY_KEY/);
    const config = loadConfig({ ...settings, TURSO_JOURNAL_URL: 'libsql://j', TURSO_JOURNAL_TOKEN: 'j', RECOVERY_KEY: Buffer.alloc(32, 7).toString('base64') });
    assert.equal(config.turso.url, 'libsql://c');
  });
});

test('the whole flow also works through the Turso client library', () => {
  // In a process of its own: the library frees local files only when the process ends.
  const dir = mkdtempSync(path.join(tmpdir(), 'gst-libsql-'));
  try {
    const run = spawnSync(process.execPath, [fileURLToPath(new URL('./pool-child.js', import.meta.url)), dir], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stdout + run.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('the cloud check, run on stand-in databases', () => {
  const run = () => runPoolCheck({ connect: cloud.connect, central: central(), books: [book(1), book(2)], dir: cloud.dir });

  test('passes and leaves all three databases empty', async () => {
    const outcome = await run();
    assert.deepEqual(
      outcome.results.filter((result) => !result.ok),
      [],
    );
    for (const target of [central(), book(1), book(2)]) assert.deepEqual(await cloud.look(target, userObjects), []);
  });

  test('refuses a database that holds something, and changes nothing', async () => {
    await cloud.look(book(2), (db) => db.exec('CREATE TABLE keep (id INTEGER)'));
    assert.deepEqual(await run(), { refused: true, which: 'business 2' });
    assert.deepEqual(await cloud.look(central(), userObjects), []);
    assert.equal((await cloud.look(book(2), userObjects)).length, 1);
  });
});
