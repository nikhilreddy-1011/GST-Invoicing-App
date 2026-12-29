// Phone verification: Fast2SMS through a stand-in, and the local test mode. No real SMS is ever sent.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { registerSlot } from '../server/books/register.js';
import { RESERVATION_MS } from '../server/books/slots.js';
import { loadConfig } from '../server/config.js';
import { SqliteDatabase } from '../server/db/sqlite.js';
import { migrate, readSql, schemaVersion } from '../server/migrate.js';
import { Accounts } from '../server/accounts.js';
import { createSms, MOCK_SMS_CODE, noSms } from '../server/sms.js';
import { fakeFast2Sms } from './fakeFast2Sms.js';
import { LOGIN, OWNER, startApp } from './helpers.js';
import { database, fakeCloud } from './pool-helpers.js';

const person = (name, phone) => ({ ...OWNER, fullName: name, email: `${name}@example.com`, phone });
const other = (code) => (code === '000000' ? '000001' : '000000');
const count = async (app, table) => (await app.accounts.db.get(`SELECT COUNT(*) AS n FROM ${table}`)).n;
const sent = (app, action) => app.fast2sms.requests.filter((request) => request.action === action);

/** Sign up and pass the email code, so that an SMS code is waiting. */
async function toSmsStep(app, who = OWNER) {
  const started = await app.send('POST', '/api/sign-up', who);
  assert.equal(started.status, 202, started.body?.message);
  return app.send('POST', '/api/sign-up/confirm', { challenge: started.body.challenge, code: app.lastCode() });
}
const finish = (app, challenge, code) => app.send('POST', '/api/sign-up/phone', { challenge, code });

describe('Sign up with Fast2SMS', () => {
  let app;
  let time;
  beforeEach(async () => {
    app = await startApp();
    time = Date.now();
    app.clock.now = () => time;
  });
  afterEach(() => app.stop());

  it('sends the SMS only after the email code, with the key in the header', async () => {
    const started = await app.send('POST', '/api/sign-up', OWNER);
    assert.equal(app.fast2sms.requests.length, 0);
    const emailed = await app.send('POST', '/api/sign-up/confirm', { challenge: started.body.challenge, code: app.lastCode() });
    const [request] = app.fast2sms.requests;
    assert.equal(request.url, 'https://www.fast2sms.com/dev/otp/send');
    assert.equal(request.headers.authorization, 'test-key');
    assert.deepEqual(request.body, { mobile: '9876543210', otp_id: 'test-template', otp_length: 6, otp_expiry: 5 });
    const answer = emailed.bytes.toString();
    assert.equal(emailed.body.phone, '+91******3210');
    assert.doesNotMatch(answer, new RegExp(`test-key|test-template|${app.lastSmsCode()}|9876543210`));
    assert.equal(await count(app, 'users'), 0);
  });

  it('makes the account after the SMS code, once, and keeps no code', async () => {
    const { body } = await toSmsStep(app);
    const code = app.lastSmsCode();
    const stored = await app.accounts.db.get('SELECT * FROM phone_codes');
    assert.ok(!Object.values(stored).includes(code));
    assert.equal((await finish(app, body.challenge, code)).status, 201);
    assert.equal((await app.send('GET', '/api/session')).body.phoneVerified, true);
    assert.deepEqual(sent(app, 'verify')[0].body, { mobile: '9876543210', otp: code });
    assert.equal((await finish(app, body.challenge, code)).status, 400, 'a code works once');
    assert.equal(sent(app, 'verify').length, 1);
    assert.equal(await count(app, 'users'), 1);
  });

  it('lets one of two simultaneous checks through', async () => {
    const { body } = await toSmsStep(app);
    const code = app.lastSmsCode();
    const results = await Promise.all([finish(app, body.challenge, code), finish(app, body.challenge, code)]);
    assert.equal(results.filter((result) => result.status === 201).length, 1);
    assert.equal(sent(app, 'verify').length, 1);
    assert.equal(await count(app, 'users'), 1);
  });

  it('refuses a wrong code and ends the request after five', async () => {
    const { body } = await toSmsStep(app);
    const code = app.lastSmsCode();
    let last;
    for (let i = 0; i < 5; i += 1) last = await finish(app, body.challenge, other(code));
    assert.match(last.body.message, /Too many wrong codes/);
    assert.equal((await finish(app, body.challenge, code)).status, 400);
    assert.equal(await count(app, 'users'), 0);
  });

  it('refuses a code after five minutes, also when the provider still would not', async () => {
    const { body } = await toSmsStep(app);
    time += 300_000;
    assert.match((await finish(app, body.challenge, app.lastSmsCode())).body.message, /expired/);
    assert.equal(sent(app, 'verify').length, 0);
  });

  it('believes the provider when it says a code expired', async () => {
    const { body } = await toSmsStep(app);
    app.fast2sms.failure = (_action, answer) => answer(false, 'OTP expired');
    assert.match((await finish(app, body.challenge, app.lastSmsCode())).body.message, /expired/);
    assert.equal(await count(app, 'phone_codes'), 0);
  });

  it('creates nothing when the provider fails, and hides what it said', async () => {
    const { body } = await toSmsStep(app);
    for (const failure of [
      (_action, answer) => answer(false, 'Invalid authorization key', 401),
      (_action, answer) => answer(false, 'Invalid OTP ID'),
      () => new Response('<html>error</html>', { status: 502 }),
      () => {
        throw new TypeError('fetch failed');
      },
    ]) {
      app.fast2sms.failure = failure;
      const response = await finish(app, body.challenge, app.lastSmsCode());
      assert.equal(response.status, 502);
      assert.doesNotMatch(response.body.message, /authorization|OTP ID/);
    }
    assert.equal(await count(app, 'users'), 0);
    app.fast2sms.failure = null;
    assert.equal((await finish(app, body.challenge, app.lastSmsCode())).status, 201, 'failures use up no tries');
  });

  it('keeps the proved email when the SMS cannot be sent, and sends on request', async () => {
    app.fast2sms.failure = (_action, answer) => answer(false, 'Insufficient balance');
    const emailed = await toSmsStep(app);
    assert.equal(emailed.status, 202);
    assert.ok(emailed.body.notice);
    assert.equal(emailed.body.resendAfterSeconds, 0);
    app.fast2sms.failure = null;
    assert.equal((await app.send('POST', '/api/sms/resend', { challenge: emailed.body.challenge })).status, 200);
    assert.equal((await finish(app, emailed.body.challenge, app.lastSmsCode())).status, 201);
  });

  it('sends again only after 60 seconds, twice at most, without more time', async () => {
    const { body } = await toSmsStep(app);
    const resend = () => app.send('POST', '/api/sms/resend', { challenge: body.challenge });
    assert.equal((await resend()).status, 429);
    time += 60_000;
    const again = await resend();
    assert.deepEqual([again.status, again.body.expiresInSeconds], [200, 240]);
    assert.deepEqual(sent(app, 'resend')[0].body, { mobile: '9876543210' });
    time += 60_000;
    assert.equal((await resend()).status, 200);
    time += 60_000;
    assert.equal((await resend()).status, 429);
    assert.equal(sent(app, 'resend').length, 2);
  });

  it('limits the SMS sent to one number', async () => {
    let last;
    for (let i = 0; i < 6; i += 1) {
      last = await toSmsStep(app, person(`n${i}`, OWNER.phone));
      time += 300_001;
    }
    assert.ok(last.body.notice);
    assert.equal(sent(app, 'send').length, 5);
  });

  it('does not let two sign ups use one number at the same time', async () => {
    const first = await toSmsStep(app, person('first', OWNER.phone));
    const code = app.lastSmsCode();
    const second = await toSmsStep(app, person('second', OWNER.phone));
    assert.equal(second.status, 429);
    assert.equal(sent(app, 'send').length, 1);
    assert.equal((await finish(app, first.body.challenge, code)).status, 201);
    assert.ok((await toSmsStep(app, person('third', OWNER.phone))).body.fields.phone);
  });

  it('accepts only Indian mobile numbers', async () => {
    for (const phone of ['12', '+442079460958', '+919876']) {
      assert.ok((await app.send('POST', '/api/sign-up', { ...OWNER, phone })).body.fields.phone, phone);
    }
    assert.equal(app.mails.length, 0);
  });
});

describe('Fast2SMS is not set up', () => {
  const cases = {
    'no provider chosen': noSms,
    'no API key': createSms({ provider: 'fast2sms', otpId: 't' }),
    'no OTP ID': createSms({ provider: 'fast2sms', apiKey: 'k' }),
  };
  for (const [name, sms] of Object.entries(cases)) {
    it(`refuses sign up and sends nothing: ${name}`, async () => {
      const app = await startApp({ sms });
      try {
        const response = await app.send('POST', '/api/sign-up', OWNER);
        assert.equal(response.status, 503);
        assert.match(response.body.message, /cannot send SMS/);
        assert.equal(app.mails.length, 0);
      } finally {
        await app.stop();
      }
    });
  }
});

describe('Phone number of an existing account', () => {
  let app;
  let time;
  const NEW = '+919800000007';
  const session = async () => (await app.send('GET', '/api/session')).body;
  const change = (values) => app.send('POST', '/api/phone', { phone: NEW, currentPassword: OWNER.password, ...values });
  const verify = (challenge, code) => app.send('POST', '/api/phone/verify', { challenge, code });

  beforeEach(async () => {
    app = await startApp();
    time = Date.now();
    app.clock.now = () => time;
    await app.signUp(OWNER);
  });
  afterEach(() => app.stop());

  it('needs the password, and limits guesses', async () => {
    assert.ok((await change({ currentPassword: '' })).body.fields.currentPassword);
    const before = sent(app, 'send').length;
    for (let i = 0; i < 5; i += 1) assert.equal((await change({ currentPassword: 'guess' })).status, 400);
    assert.equal((await change({})).status, 429);
    assert.equal(sent(app, 'send').length, before);
  });

  it('keeps the old number until the new one is proved', async () => {
    const { body } = await change({});
    const code = app.lastSmsCode();
    assert.equal((await session()).phone, OWNER.phone);
    assert.equal((await verify(body.challenge, other(code))).status, 400);
    assert.equal((await session()).phone, OWNER.phone);
    assert.equal((await verify(body.challenge, code)).status, 204);
    assert.deepEqual([(await session()).phone, (await session()).phoneVerified], [NEW, true]);
    assert.equal((await verify(body.challenge, code)).status, 400);
  });

  it('signs in only with the proved number, and still sends the code by email', async () => {
    await app.accounts.db.run('UPDATE users SET phone_verified_at = NULL, phone_verified_by = NULL');
    const login = () => app.send('POST', '/api/login', { ...LOGIN, login: OWNER.phone });
    app.signOutLocally();
    assert.equal((await login()).status, 401);
    await app.login(LOGIN);
    const { body } = await change({ phone: OWNER.phone });
    assert.equal((await verify(body.challenge, app.lastSmsCode())).status, 204);
    const messages = sent(app, 'send').length;
    const mails = app.mails.length;
    assert.equal((await login()).status, 202);
    assert.equal(app.mails.length, mails + 1);
    assert.equal(app.mails.at(-1).to, OWNER.email);
    assert.equal(sent(app, 'send').length, messages, 'no SMS at sign in');
  });

  it('gives an unproved number to the person who proves it', async () => {
    await app.accounts.db.run('UPDATE users SET phone_verified_at = NULL, phone_verified_by = NULL');
    app.signOutLocally();
    assert.equal((await app.signUp(person('second', OWNER.phone))).status, 201);
    const rows = await app.accounts.db.all('SELECT phone FROM users ORDER BY id');
    assert.deepEqual(rows.map((row) => row.phone), [null, OWNER.phone]);
  });

  it('leaves the business records as they were', async () => {
    const customer = { name: 'Only Mine Ltd', stateCode: '27', address: 'Pune' };
    assert.equal((await app.send('POST', '/api/customers', customer)).status, 201);
    const before = (await app.send('GET', '/api/customers')).body;
    const { body } = await change({});
    assert.equal((await verify(body.challenge, app.lastSmsCode())).status, 204);
    assert.deepEqual((await app.send('GET', '/api/customers')).body, before);
  });

  it('cannot be checked by another account', async () => {
    const { body } = await change({});
    const code = app.lastSmsCode();
    app.signOutLocally();
    await app.signUp(person('second', '+919800000002'));
    assert.equal((await verify(body.challenge, code)).status, 400);
    assert.equal((await app.send('POST', '/api/sms/resend', { challenge: body.challenge })).status, 410);
  });
});

describe('A sign up that is given up, with a pool of databases', () => {
  let cloud;
  let app;
  let time;
  beforeEach(async () => {
    cloud = fakeCloud();
    app = await startApp({ turso: cloud.settings() });
    time = Date.now();
    app.clock.now = () => time;
    await registerSlot(app.accounts.pool, cloud.connect, database('central').url, { name: 'book-1', ...database('book-1') });
  });
  afterEach(async () => {
    await app.stop();
    cloud.cleanUp();
  });
  const free = async () => (await app.accounts.pool.counts()).free;

  it('releases the held database when the time runs out', async () => {
    await toSmsStep(app);
    assert.equal(await free(), 0);
    time += RESERVATION_MS + 1;
    assert.equal(await free(), 1);
  });

  it('releases it at once after too many wrong SMS codes', async () => {
    const { body } = await toSmsStep(app);
    const code = app.lastSmsCode();
    for (let i = 0; i < 5; i += 1) await finish(app, body.challenge, other(code));
    assert.equal(await free(), 1);
  });
});

describe('Local test mode', () => {
  let app;
  before(async () => {
    app = await startApp({ sms: createSms({ provider: 'mock' }) });
  });
  after(() => app.stop());

  it('refuses requests that are not from this computer itself', async () => {
    for (const headers of [{ 'X-Forwarded-For': '203.0.113.9' }, { 'X-Real-IP': '192.168.1.5' }, { Forwarded: 'for=203.0.113.9' }]) {
      const response = await app.send('POST', '/api/sign-up', OWNER, headers);
      assert.equal(response.status, 403, JSON.stringify(headers));
    }
    const started = await app.send('POST', '/api/sign-up', OWNER);
    const confirm = { challenge: started.body.challenge, code: app.lastCode() };
    const emailed = await app.send('POST', '/api/sign-up/confirm', confirm);
    const remote = await app.send('POST', '/api/sign-up/phone', { challenge: emailed.body.challenge, code: MOCK_SMS_CODE }, { 'X-Forwarded-For': '203.0.113.9' });
    assert.equal(remote.status, 403);
    const local = await app.send('POST', '/api/sign-up/phone', { challenge: emailed.body.challenge, code: MOCK_SMS_CODE });
    assert.equal(local.status, 201);
    assert.equal(app.fast2sms.requests.length, 0);
  });

  it('proves nothing once the app uses Fast2SMS', async () => {
    const row = await app.accounts.db.get('SELECT phone_verified_by FROM users');
    assert.equal(row.phone_verified_by, 'mock');
    app.accounts.trustMockPhones = false;
    assert.equal(await app.accounts.findForLogin(OWNER.phone), undefined);
    app.accounts.trustMockPhones = true;
    assert.ok(await app.accounts.findForLogin(OWNER.phone));
  });

  it('does not exist in Fast2SMS mode', async () => {
    const real = await startApp();
    try {
      const { body } = await toSmsStep(real);
      const response = await finish(real, body.challenge, real.lastSmsCode() === MOCK_SMS_CODE ? '000000' : MOCK_SMS_CODE);
      assert.equal(response.status, 400);
      assert.doesNotMatch(response.bytes.toString(), new RegExp(MOCK_SMS_CODE));
    } finally {
      await real.stop();
    }
  });

  it('keeps the app from starting anywhere but a local development computer', () => {
    const local = { SMS_PROVIDER: 'mock', NODE_ENV: 'development', LOCAL_TEST_MODE: 'true' };
    assert.equal(loadConfig(local).sms.provider, 'mock');
    for (const env of [
      { NODE_ENV: 'production' },
      { NODE_ENV: undefined },
      { TRUST_PROXY: 'true' },
      { RENDER: 'true', DATA_DIR: '/var/data/x' },
      { VERCEL: '1' },
      { RAILWAY_ENVIRONMENT: 'production' },
      { APP_URL: 'https://invoices.example.com' },
      { DB_DRIVER: 'turso', TURSO_DATABASE_URL: 'u', TURSO_AUTH_TOKEN: 't', TURSO_TOKEN_KEY: 'k', TURSO_JOURNAL_URL: 'u', TURSO_JOURNAL_TOKEN: 't', RECOVERY_KEY: Buffer.alloc(32).toString('base64') },
    ]) {
      assert.throws(() => loadConfig({ ...local, ...env }), /LOCAL_TEST_MODE/, JSON.stringify(env));
    }
    assert.throws(() => loadConfig({ SMS_PROVIDER: 'other' }), /fast2sms or mock/);
    // The provider is chosen, never guessed from the keys.
    assert.equal(loadConfig({ FAST2SMS_API_KEY: 'k', FAST2SMS_OTP_ID: 't' }).sms.provider, null);
  });
});

describe('Upgrading a version 6 login database', () => {
  it('keeps every account and calls no saved number proved, also on a second start', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'gst-v6-'));
    // Every database is closed before the folder is removed, also when a check fails. Windows
    // cannot delete an open file, and that error would hide the real one.
    let open = null;
    try {
      // Names relative to server/, as readSql expects. A Windows path such as D:\... is not a URL.
      const files = ['./accounts.sql', ...[2, 3, 4, 5, 6].map((n) => `./migrations/accounts-${n}.sql`)];
      const steps = Object.fromEntries(files.map((file, index) => [index, async (tx) => (await tx.exec(readSql(file)), index + 1)]));
      open = new SqliteDatabase(path.join(dir, 'accounts.db'), { trustedSchema: true });
      await migrate(open, steps, 6);
      await open.run("INSERT INTO users (id, username, full_name, phone, email, password_hash) VALUES (7, 'kept', 'Kept', '+919800000001', 'k@x.com', 'h')");
      await open.close();
      for (let start = 0; start < 2; start += 1) {
        open = await Accounts.open(dir);
        assert.equal((await schemaVersion(open.db)).version, 7);
        const user = await open.user(7);
        assert.deepEqual([user.fullName, user.phone, user.phoneVerified, user.email], ['Kept', '+919800000001', false, 'k@x.com']);
        await open.close();
      }
    } finally {
      await open?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
