// What a new owner is left with when something goes wrong while signing up. Nobody may end up with an
// account they cannot recover, half a sample, or two of anything.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { connectionKey } from '../server/connection.js';
import { loadConfig } from '../server/config.js';
import { hasSample } from '../server/services/sample.js';
import { noSms } from '../server/sms.js';
import { SAMPLE_GSTIN } from '../shared/sample.js';
import { fakeCloud, database } from './pool-helpers.js';
import { BUSINESS, OWNER, startApp } from './helpers.js';

const RECOVERY_CODE = /^([A-HJ-NP-Z2-9]{5}-){3}[A-HJ-NP-Z2-9]{5}$/;
const NEW_PASSWORD = 'another long pass phrase';
const person = (n) => ({ ...OWNER, email: `owner${n}@example.com`, phone: `+9198765432${String(n).padStart(2, '0')}` });
const lostConnection = (values = {}) => Object.assign(new Error('fetch failed for owner@example.com +919876543210'), { kind: 'network', ...values });

/** Every line that the app would have logged. */
function memoryLogger() {
  const lines = [];
  const write = (message, details) => lines.push(JSON.stringify({ message, ...details }));
  return { lines, info: write, warn: write, error: write };
}

const invoiceCount = async (app) => (await app.send('GET', '/api/invoices')).body.count;

for (const [mode, cloudMode] of [
  ['local files', false],
  ['one database for each business', true],
]) {
  describe(`Signing up without an SMS service, with ${mode}`, () => {
    let app;
    let cloud;
    let logger;
    const start = async (options = {}) => {
      logger = memoryLogger();
      cloud = cloudMode ? fakeCloud() : null;
      app = await startApp({ sms: noSms, requirePhone: false, logger, turso: cloud?.settings() ?? null, ...options });
      if (cloud) for (const name of ['one', 'two']) await app.accounts.pool.register({ name, ...database(name) });
    };
    beforeEach(() => start());
    afterEach(async () => {
      await app.stop();
      cloud?.cleanUp();
    });
    const begin = async (values = {}) => {
      const started = await app.send('POST', '/api/sign-up', { ...OWNER, ...values });
      assert.equal(started.status, 202, started.body?.message);
      return () => app.send('POST', '/api/sign-up/confirm', { challenge: started.body.challenge, code });
    };
    let code;
    const signUp = async (values) => {
      const confirm = await begin(values);
      code = app.lastCode();
      return confirm();
    };
    /** The only proof that a recovery code is worth something: it opens the account again. */
    const assertRecovers = async (recoveryCode) => {
      app.signOutLocally();
      const recovered = await app.send('POST', '/api/recover', { login: OWNER.email, recoveryCode, newPassword: NEW_PASSWORD });
      assert.equal(recovered.status, 200, recovered.body?.message);
      assert.equal((await app.login({ login: OWNER.email, password: NEW_PASSWORD })).status, 200);
    };

    it('starts with an empty book unless the sample is asked for', async () => {
      const done = await signUp();
      assert.equal(done.status, 201);
      assert.match(done.body.recoveryCode, RECOVERY_CODE);
      assert.deepEqual([done.body.signedIn, done.body.sample], [true, undefined]);
      assert.equal(await invoiceCount(app), 0);
      const { business, sample } = (await app.send('GET', '/api/business')).body;
      assert.deepEqual([business, sample], [null, false]);
      await assertRecovers(done.body.recoveryCode);
    });

    it('adds the sample when it is asked for, and says that it is one', async () => {
      const done = await signUp({ loadSample: true });
      assert.equal(done.status, 201);
      assert.match(done.body.recoveryCode, RECOVERY_CODE);
      assert.equal(done.body.sample, 'added');
      assert.ok((await invoiceCount(app)) >= 20);
      const { business, sample } = (await app.send('GET', '/api/business')).body;
      assert.deepEqual([business.gstin, sample], [SAMPLE_GSTIN, true]);
      // The owner's own details do not hide that the records are examples.
      assert.equal((await app.send('PUT', '/api/business', BUSINESS)).status, 200);
      assert.equal((await app.send('GET', '/api/business')).body.sample, true);
      await assertRecovers(done.body.recoveryCode);
    });

    it('keeps the account and shows the recovery code when the sample cannot be added', async () => {
      const { book } = app.accounts;
      app.accounts.book = async () => {
        throw lostConnection();
      };
      const done = await signUp({ loadSample: true });
      app.accounts.book = book;
      assert.equal(done.status, 201);
      assert.match(done.body.recoveryCode, RECOVERY_CODE);
      assert.deepEqual([done.body.signedIn, done.body.sample], [true, 'failed']);
      assert.equal(await invoiceCount(app), 0);
      assert.equal((await app.send('GET', '/api/business')).body.sample, false);
      // The empty book is an ordinary one.
      assert.equal((await app.send('PUT', '/api/business', BUSINESS)).status, 200);
      await assertRecovers(done.body.recoveryCode);
    });

    it('leaves nothing of a sample that stops half way, and can add it later exactly once', async () => {
      const { book } = app.accounts;
      app.accounts.book = async (id) => {
        const store = await book.call(app.accounts, id);
        // Everything is written, and then saving it fails.
        const db = Object.create(store.db, {
          transaction: {
            value: (work, ...rest) =>
              store.db.transaction(async (tx) => {
                await work(tx);
                throw lostConnection();
              }, ...rest),
          },
        });
        return Object.create(store, { db: { value: db } });
      };
      const done = await signUp({ loadSample: true });
      app.accounts.book = book;
      assert.deepEqual([done.status, done.body.sample], [201, 'failed']);
      for (const path of ['invoices', 'customers', 'items', 'payments', 'quotations']) {
        const { body } = await app.send('GET', `/api/${path}`);
        assert.equal((body.rows ?? body).length, 0, path);
      }

      const tries = await Promise.all([app.send('POST', '/api/sample'), app.send('POST', '/api/sample')]);
      assert.ok(tries.some(({ status }) => status === 204), JSON.stringify(tries.map(({ body }) => body)));
      assert.ok(tries.every(({ status }) => [204, 409].includes(status)), JSON.stringify(tries.map(({ status }) => status)));
      const count = await invoiceCount(app);
      assert.ok(count >= 20);
      const again = await app.send('POST', '/api/sample');
      assert.deepEqual([again.status, again.body.message], [409, 'Your book already has records, so the sample was not added.']);
      assert.equal(await invoiceCount(app), count);
      assert.equal((await app.send('GET', '/api/customers')).body.length, 10);
    });

    it('never puts the sample over records that the owner entered', async () => {
      await signUp();
      await app.send('PUT', '/api/business', BUSINESS);
      assert.equal((await app.send('POST', '/api/sample')).status, 409);
      const { business, sample } = (await app.send('GET', '/api/business')).body;
      assert.deepEqual([business.name, sample], [BUSINESS.name, false]);
      app.signOutLocally();
      assert.equal((await app.send('POST', '/api/sample')).status, 401);
    });

    it('makes no account when the login database cannot save it, and lets the owner try again', async () => {
      const { insertAccount } = app.accounts;
      app.accounts.insertAccount = async () => {
        throw lostConnection();
      };
      const failed = await signUp({ loadSample: true });
      app.accounts.insertAccount = insertAccount;
      assert.equal(failed.status, 503);
      assert.match(failed.body.message, /was not created.*Nothing was kept/);
      assert.equal(await app.accounts.any(), false);
      if (cloud) assert.deepEqual(await app.accounts.pool.counts(), { free: 2, reserved: 0, assigned: 0, wiping: 0 });

      const done = await signUp();
      assert.equal(done.status, 201);
      await assertRecovers(done.body.recoveryCode);
    });

    it('still shows the recovery code when the answer of the login database is lost after it saved the account', async () => {
      const { insertAccount } = app.accounts;
      app.accounts.insertAccount = async (...given) => {
        await insertAccount.apply(app.accounts, given);
        throw lostConnection({ commitUnknown: true });
      };
      const done = await signUp();
      app.accounts.insertAccount = insertAccount;
      assert.equal(done.status, 201);
      assert.equal((await app.accounts.db.get('SELECT COUNT(*) AS n FROM users')).n, 1);
      await assertRecovers(done.body.recoveryCode);
    });

    it('says so when it cannot know whether the account was saved', async () => {
      const { insertAccount } = app.accounts;
      app.accounts.insertAccount = async () => {
        throw lostConnection({ commitUnknown: true });
      };
      const unsure = await signUp();
      app.accounts.insertAccount = insertAccount;
      assert.equal(unsure.status, 503);
      assert.match(unsure.body.message, /do not know whether.*try to sign in/);
    });

    it('still shows the recovery code when the new owner cannot be signed in', async () => {
      const { run } = app.accounts.db;
      app.accounts.db.run = async function (sql, ...rest) {
        if (/INTO sessions/i.test(sql)) throw lostConnection();
        return run.call(this, sql, ...rest);
      };
      const done = await signUp();
      app.accounts.db.run = run;
      assert.deepEqual([done.status, done.body.signedIn], [201, false]);
      assert.equal((await app.send('GET', '/api/session')).body.username, null);
      await assertRecovers(done.body.recoveryCode);
    });

    it('makes one account when the same code arrives several times at once', async () => {
      const confirm = await begin({ loadSample: true });
      code = app.lastCode();
      const answers = await Promise.all([confirm(), confirm(), confirm()]);
      assert.equal(answers.filter(({ status }) => status === 201).length, 1);
      assert.equal((await app.accounts.db.get('SELECT COUNT(*) AS n FROM users')).n, 1);
      if (cloud) assert.equal((await app.accounts.pool.counts()).assigned, 1);
      const again = await confirm();
      assert.equal(again.status, 400, 'a code works once');
      app.signOutLocally();
      // The same address again: its owner is told by email, and nothing is made.
      const repeated = await signUp({ phone: '+919876543299' }).catch((error) => error);
      assert.ok(repeated instanceof TypeError || repeated.status === 400, 'no code was sent');
      assert.equal((await app.accounts.db.get('SELECT COUNT(*) AS n FROM users')).n, 1);
    });

    it('gives an unproved phone number to one of two people who sign up with it together', async () => {
      const first = await app.send('POST', '/api/sign-up', person(1));
      const firstCode = app.lastCode();
      const second = await app.send('POST', '/api/sign-up', { ...person(2), phone: person(1).phone });
      const secondCode = app.lastCode();
      const answers = await Promise.all([
        app.send('POST', '/api/sign-up/confirm', { challenge: first.body.challenge, code: firstCode }),
        app.send('POST', '/api/sign-up/confirm', { challenge: second.body.challenge, code: secondCode }),
      ]);
      assert.deepEqual(answers.map(({ status }) => status).sort(), [201, 400]);
      assert.deepEqual(Object.keys(answers.find(({ status }) => status === 400).body.fields), ['phone']);
      const users = await app.accounts.db.all('SELECT phone, phone_verified_at FROM users');
      assert.deepEqual(users.map(({ ...row }) => row), [{ phone: person(1).phone, phone_verified_at: null }]);
      if (cloud) assert.deepEqual(await app.accounts.pool.counts(), { free: 1, reserved: 0, assigned: 1, wiping: 0 });
    });

    it('writes no code, password or personal detail to the log', async () => {
      const { book } = app.accounts;
      app.accounts.book = async () => {
        throw lostConnection({ code: `${OWNER.email} ${OWNER.phone}` });
      };
      const done = await signUp({ loadSample: true });
      app.accounts.book = book;
      const { insertAccount } = app.accounts;
      app.accounts.insertAccount = async () => {
        throw lostConnection();
      };
      app.signOutLocally();
      await signUp(person(3));
      app.accounts.insertAccount = insertAccount;
      const log = logger.lines.join('\n');
      assert.match(log, /sample records could not be added/);
      assert.match(log, /account could not be created/);
      for (const secret of [done.body.recoveryCode, OWNER.password, OWNER.email, person(3).email, '9876543210', '9876543203', OWNER.fullName, ...app.mails.map((mail) => /^\d{6}$/m.exec(mail.text)?.[0]).filter(Boolean)]) {
        assert.ok(!log.includes(secret), `the log shows ${secret}`);
      }
    });
  });
}

describe('Signing up where phone numbers are proved by SMS', () => {
  let app;
  beforeEach(async () => {
    app = await startApp();
  });
  afterEach(() => app.stop());

  it('makes the account, and adds the sample, only after both codes', async () => {
    const started = await app.send('POST', '/api/sign-up', { ...OWNER, loadSample: true });
    const emailed = await app.send('POST', '/api/sign-up/confirm', { challenge: started.body.challenge, code: app.lastCode() });
    assert.deepEqual([emailed.status, emailed.body.step, emailed.body.recoveryCode], [202, 'sms', undefined]);
    assert.equal(await app.accounts.any(), false);
    const done = await app.send('POST', '/api/sign-up/phone', { challenge: emailed.body.challenge, code: app.lastSmsCode() });
    assert.deepEqual([done.status, done.body.sample], [201, 'added']);
    assert.match(done.body.recoveryCode, RECOVERY_CODE);
    const session = (await app.send('GET', '/api/session')).body;
    assert.deepEqual([session.emailVerified, session.phoneVerified], [true, true]);
  });

  it('keeps the recovery code when the sample fails after the SMS code', async () => {
    const { book } = app.accounts;
    app.accounts.book = async () => {
      throw lostConnection();
    };
    const done = await app.signUp({ ...OWNER, loadSample: true });
    app.accounts.book = book;
    assert.deepEqual([done.status, done.body.sample], [201, 'failed']);
    assert.match(done.body.recoveryCode, RECOVERY_CODE);
    assert.equal((await app.send('POST', '/api/sample')).status, 204);
    const { db } = await app.accounts.book((await app.accounts.find(OWNER.email)).id);
    assert.equal(await hasSample(db), true);
  });
});

describe('Limits on new accounts', () => {
  let app;
  let cloud;
  afterEach(async () => {
    await app.stop();
    cloud?.cleanUp();
    cloud = null;
  });
  const open = async (newAccountLimits, options = {}) => {
    app = await startApp({ sms: noSms, requirePhone: false, newAccountLimits, ...options });
  };
  const signUp = async (n, headers) => {
    app.signOutLocally();
    const started = await app.send('POST', '/api/sign-up', person(n), headers);
    if (started.status !== 202) return started;
    return app.send('POST', '/api/sign-up/confirm', { challenge: started.body.challenge, code: app.lastCode() }, headers);
  };

  it('stops one connection, sends it no more email, and ends by itself', async () => {
    await open({ perConnection: 2, perDay: 100 });
    assert.deepEqual([(await signUp(1)).status, (await signUp(2)).status], [201, 201]);
    const sent = app.mails.length;
    const refused = await signUp(3);
    assert.equal(refused.status, 429);
    assert.match(refused.body.message, /Too many new accounts from this connection\. Try again in \d+ minutes/);
    assert.ok(Number(refused.headers.get('retry-after')) > 0);
    assert.equal(app.mails.length, sent);
    // People who already have an account are not affected.
    assert.equal((await app.login({ login: person(1).email, password: OWNER.password })).status, 200);
    const later = app.clock.now() + 61 * 60 * 1000;
    app.clock.now = () => later;
    assert.equal((await signUp(3)).status, 201);
  });

  it('stops everyone together at the daily limit, from any number of connections', async () => {
    await open({ perConnection: 20, perDay: 2 }, { trustProxy: 1 });
    const from = (n) => ({ 'X-Forwarded-For': `203.0.113.${n}` });
    assert.deepEqual([(await signUp(1, from(1))).status, (await signUp(2, from(2))).status], [201, 201]);
    const refused = await signUp(3, from(3));
    assert.equal(refused.status, 429);
    assert.match(refused.body.message, /Try again in 24 hours/);
  });

  it('holds when many finish at the same moment, and uses up no code or database', async () => {
    cloud = fakeCloud();
    await open({ perConnection: 2, perDay: 100 }, { turso: cloud.settings() });
    for (const name of ['one', 'two', 'three', 'four']) await app.accounts.pool.register({ name, ...database(name) });
    const waiting = [];
    for (const n of [1, 2, 3, 4]) {
      const started = await app.send('POST', '/api/sign-up', person(n));
      waiting.push({ challenge: started.body.challenge, code: app.lastCode() });
    }
    const answers = await Promise.all(waiting.map((body) => app.send('POST', '/api/sign-up/confirm', body)));
    assert.deepEqual(answers.map(({ status }) => status).sort(), [201, 201, 429, 429]);
    assert.deepEqual(await app.accounts.pool.counts(), { free: 2, reserved: 0, assigned: 2, wiping: 0 });
  });

  it('does not count an account that was not made', async () => {
    await open({ perConnection: 1, perDay: 1 });
    const { insertAccount } = app.accounts;
    app.accounts.insertAccount = async () => {
      throw lostConnection();
    };
    assert.equal((await signUp(1)).status, 503);
    app.accounts.insertAccount = insertAccount;
    assert.equal((await signUp(1)).status, 201);
  });

  it('limits wrong sign-up codes from one connection, and not the right ones', async () => {
    await open({ perConnection: 100, perDay: 1000 });
    const wrong = (code) => (code === '000000' ? '000001' : '000000');
    let last;
    for (let n = 1; n <= 10; n++) {
      const started = await app.send('POST', '/api/sign-up', person(n));
      last = { challenge: started.body.challenge, code: app.lastCode() };
      for (let time = 0; time < 5; time++) {
        assert.equal((await app.send('POST', '/api/sign-up/confirm', { ...last, code: wrong(last.code) })).status, 400);
      }
    }
    const refused = await app.send('POST', '/api/sign-up/confirm', last);
    assert.equal(refused.status, 429);
    assert.match(refused.body.message, /Too many wrong codes from this connection/);
    const later = app.clock.now() + 61 * 60 * 1000;
    app.clock.now = () => later;
    assert.equal((await signUp(20)).status, 201);
  });

  it('is read from the settings', async () => {
    await open(undefined);
    assert.deepEqual(loadConfig({}).newAccountLimits, { perConnection: 20, perDay: 100 });
    assert.deepEqual(loadConfig({ NEW_ACCOUNTS_PER_CONNECTION: '3', NEW_ACCOUNTS_PER_DAY: '9' }).newAccountLimits, { perConnection: 3, perDay: 9 });
    for (const value of ['0', '-1', 'many', '1.5']) assert.throws(() => loadConfig({ NEW_ACCOUNTS_PER_DAY: value }), /NEW_ACCOUNTS_PER_DAY/);
  });

  it('counts a whole IPv6 block as one connection', async () => {
    await open({ perConnection: 1, perDay: 100 }, { trustProxy: 1 });
    assert.equal((await signUp(1, { 'X-Forwarded-For': '2001:db8:1:2::1' })).status, 201);
    assert.equal((await signUp(2, { 'X-Forwarded-For': '2001:db8:1:2:9:9:9:9' })).status, 429);
    assert.equal((await signUp(3, { 'X-Forwarded-For': '2001:db8:1:3::1' })).status, 201);
    assert.equal(connectionKey('203.0.113.7'), '203.0.113.7');
    assert.equal(connectionKey('::ffff:203.0.113.7'), '203.0.113.7');
    assert.equal(connectionKey('2001:0db8:0001:0002::'), connectionKey('2001:db8:1:2:ffff::9'));
  });
});
