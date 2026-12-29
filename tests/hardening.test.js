// When a business database is held, where test codes work, how an old account gets an email
// address, and the limits on passwords and SMS. No real email or SMS is ever sent.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { Accounts } from '../server/accounts.js';
import { registerSlot } from '../server/books/register.js';
import { loadConfig } from '../server/config.js';
import { SqliteDatabase } from '../server/db/sqlite.js';
import { isLocalRequest } from '../server/localRequest.js';
import { migrate, readSql } from '../server/migrate.js';
import { createSms } from '../server/sms.js';
import { passwordProblem } from '../shared/password.js';
import { LOGIN, OWNER, startApp } from './helpers.js';
import { database, fakeCloud } from './pool-helpers.js';

const person = (name, phone) => ({ ...OWNER, fullName: name, email: `${name}@example.com`, phone });
const people = [person('asha', '+919800000001'), person('bela', '+919800000002'), person('chitra', '+919800000003')];
const other = (code) => (code === '000000' ? '000001' : '000000');
const rows = async (app, sql) => (await app.accounts.db.all(sql)).map((row) => Object.values(row)[0]);
const states = (app) => rows(app, 'SELECT state FROM book_slots ORDER BY id');

/** Sign up as far as the emailed code. The code is read at once, before another mail arrives. */
async function begin(app, who) {
  const started = await app.send('POST', '/api/sign-up', who);
  assert.equal(started.status, 202, started.body?.message);
  return { challenge: started.body.challenge, code: app.lastCode() };
}
const confirm = (app, pending) => app.send('POST', '/api/sign-up/confirm', pending);
const finish = (app, challenge, code) => app.send('POST', '/api/sign-up/phone', { challenge, code });
const smsCode = (app, who) => app.fast2sms.lastCode(who.phone);

describe('A business database is held only for a proved email address', () => {
  let cloud;
  let app;
  let time;
  beforeEach(async () => {
    cloud = fakeCloud();
    app = await startApp({ turso: cloud.settings() });
    time = Date.now();
    app.clock.now = () => time;
  });
  afterEach(async () => {
    await app.stop();
    cloud.cleanUp();
  });
  const addSlots = async (count) => {
    for (let n = 1; n <= count; n += 1) await registerSlot(app.accounts.pool, cloud.connect, database('central').url, { name: `book-${n}`, ...database(`book-${n}`) });
  };

  it('holds nothing however many sign ups are started and left', async () => {
    await addSlots(1);
    for (const who of people) await begin(app, who);
    assert.deepEqual(await states(app), ['free']);
    assert.equal(app.fast2sms.requests.length, 0);
  });

  it('never gives two people the same database when they confirm at once', async () => {
    await addSlots(2);
    const pending = [];
    for (const who of people) pending.push(await begin(app, who));
    const results = await Promise.all(pending.map((one) => confirm(app, one)));
    assert.deepEqual(results.map((result) => result.status).sort(), [202, 202, 503]);
    assert.deepEqual(await states(app), ['reserved', 'reserved']);
    assert.equal(new Set(await rows(app, 'SELECT reserved_for FROM book_slots')).size, 2);
    assert.equal((await rows(app, 'SELECT phone FROM phone_codes')).length, 2);

    const winners = people.filter((_who, index) => results[index].status === 202);
    for (const who of winners) {
      const { challenge } = results[people.indexOf(who)].body;
      assert.equal((await finish(app, challenge, smsCode(app, who))).status, 201);
    }
    assert.deepEqual(await states(app), ['assigned', 'assigned']);
    assert.equal(new Set(await rows(app, 'SELECT user_id FROM book_slots')).size, 2);
  });

  it('keeps the email code usable when every database is taken at that moment', async () => {
    await addSlots(1);
    const first = await begin(app, people[0]);
    const second = await begin(app, people[1]);
    assert.equal((await confirm(app, first)).status, 202);
    const full = await confirm(app, second);
    assert.equal(full.status, 503);
    assert.match(full.body.message, /all places are taken/);
    assert.equal((await rows(app, 'SELECT phone FROM phone_codes')).length, 1);
    time += 5 * 60 * 1000 - 1000;
    // The first sign up is given up, its time runs out, and the same code still works.
    await app.accounts.db.run('UPDATE book_slots SET reserved_until = 0');
    assert.equal((await confirm(app, second)).status, 202);
  });

  it('does not let a wrong email code hold anything', async () => {
    await addSlots(1);
    const pending = await begin(app, people[0]);
    assert.equal((await confirm(app, { ...pending, code: other(pending.code) })).status, 400);
    assert.deepEqual(await states(app), ['free']);
  });

  it('holds nothing when the SMS cannot be sent, and holds again when it is asked for', async () => {
    await addSlots(1);
    app.fast2sms.failure = (_action, answer) => answer(false, 'Insufficient balance');
    const { body } = await confirm(app, await begin(app, people[0]));
    assert.ok(body.notice);
    assert.deepEqual(await states(app), ['free']);
    app.fast2sms.failure = null;
    assert.equal((await app.send('POST', '/api/sms/resend', { challenge: body.challenge })).status, 200);
    assert.deepEqual(await states(app), ['reserved']);
    assert.equal((await finish(app, body.challenge, smsCode(app, people[0]))).status, 201);
  });

  it('releases the database when the SMS check fails for good, and makes no account', async () => {
    await addSlots(1);
    const { body } = await confirm(app, await begin(app, people[0]));
    app.fast2sms.failure = (_action, answer) => answer(false, 'OTP expired');
    assert.equal((await finish(app, body.challenge, '000000')).status, 400);
    assert.deepEqual(await states(app), ['free']);
    assert.equal(await app.accounts.any(), false);
  });
});

describe('Test codes need a real development computer', () => {
  const local = { NODE_ENV: 'development', LOCAL_TEST_MODE: 'true' };
  const turso = { TURSO_DATABASE_URL: 'u', TURSO_AUTH_TOKEN: 't', TURSO_TOKEN_KEY: 'k', TURSO_JOURNAL_URL: 'u', TURSO_JOURNAL_TOKEN: 't' };
  const hosts = {
    Render: { RENDER: 'true', DATA_DIR: '/var/data/x' },
    'a Render service id': { RENDER_SERVICE_ID: 'srv-1' },
    Vercel: { VERCEL: '1' },
    'a Vercel environment': { VERCEL_ENV: 'preview' },
    Railway: { RAILWAY_ENVIRONMENT: 'dev' },
    'a Railway project': { RAILWAY_PROJECT_ID: 'p' },
    'Fly.io': { FLY_APP_NAME: 'a' },
    Heroku: { DYNO: 'web.1' },
    'Google Cloud Run': { K_SERVICE: 's' },
    Azure: { WEBSITE_SITE_NAME: 's' },
    'AWS Lambda': { AWS_LAMBDA_FUNCTION_NAME: 'f' },
    AWS: { AWS_EXECUTION_ENV: 'AWS_ECS_FARGATE' },
    Kubernetes: { KUBERNETES_SERVICE_HOST: '10.0.0.1' },
    Netlify: { NETLIFY: 'true' },
    Codespaces: { CODESPACES: 'true' },
    Gitpod: { GITPOD_WORKSPACE_ID: 'w' },
    Replit: { REPL_ID: 'r' },
    'a proxy': { TRUST_PROXY: 'true' },
    'a public address': { APP_URL: 'https://invoices.example.com' },
    'a proxy secret': { PROXY_SECRET: 'x'.repeat(40) },
    'Turso mode': { DB_DRIVER: 'turso', ...turso, RECOVERY_KEY: Buffer.alloc(32).toString('base64') },
    'Turso settings': { TURSO_DATABASE_URL: 'libsql://example.invalid' },
    production: { NODE_ENV: 'production' },
    'no NODE_ENV': { NODE_ENV: '' },
  };
  for (const [name, env] of Object.entries(hosts)) {
    it(`refuses to start with test codes: ${name}`, () => {
      assert.throws(() => loadConfig({ ...local, ...env }), /LOCAL_TEST_MODE/);
      assert.throws(() => loadConfig({ ...local, ...env, SMS_PROVIDER: 'mock' }), /LOCAL_TEST_MODE/);
    });
  }

  it('switches nothing on from NODE_ENV alone', () => {
    assert.equal(loadConfig({ NODE_ENV: 'development' }).localTestCode, false);
    assert.throws(() => loadConfig({ NODE_ENV: 'development', SMS_PROVIDER: 'mock' }), /LOCAL_TEST_MODE=true/);
    assert.equal(loadConfig({ ...local, SMS_PROVIDER: 'mock' }).sms.provider, 'mock');
  });

  it('refuses a request that shows a proxy or tunnel', () => {
    const request = (headers) => ({ socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'localhost:3000', ...headers } });
    assert.equal(isLocalRequest(request({})), true);
    for (const name of ['via', 'cf-connecting-ip', 'cf-ray', 'true-client-ip', 'x-client-ip', 'x-original-host', 'fly-client-ip', 'x-vercel-id', 'ngrok-trace-id', 'cdn-loop']) {
      assert.equal(isLocalRequest(request({ [name]: '1' })), false, name);
    }
  });

  it('never uses the test SMS code when Fast2SMS fails or has no key', async () => {
    for (const sms of [
      createSms({ provider: 'fast2sms' }),
      createSms({ provider: 'fast2sms', apiKey: 'k', otpId: 't' }, { fetch: () => Promise.reject(new TypeError('offline')) }),
    ]) {
      assert.equal(sms.name, 'fast2sms');
      await assert.rejects(sms.verify('+919800000001', '123456', {}), (error) => error.status === 502 || error.status === 503);
    }
  });
});

describe('An old account gets an email address', () => {
  let app;
  let recoveryCode;
  let id;
  const NEW = 'new-address@example.com';
  beforeEach(async () => {
    app = await startApp();
    await app.signUp(OWNER);
    assert.equal((await app.send('PUT', '/api/business', { ...(await import('./helpers.js')).BUSINESS })).status, 200);
    ({ id } = await app.accounts.db.get('SELECT id FROM users'));
    recoveryCode = await app.accounts.setNewRecoveryCode(id);
    await app.send('POST', '/api/logout');
    app.signOutLocally();
    await app.accounts.db.run("UPDATE users SET username = 'old-owner', email = NULL, email_verified_at = NULL");
  });
  afterEach(() => app.stop());
  const start = async () => (await app.send('POST', '/api/login', { login: 'old-owner', password: OWNER.password })).body;
  const address = (ticket, email, code) => app.send('POST', '/api/login/email', { ticket, email, ...(code && { recoveryCode: code }) });

  it('not with the old password alone, and not with a wrong recovery code', async () => {
    const { ticket, step } = await start();
    assert.equal(step, 'email');
    const sent = app.mails.length;
    for (const code of [undefined, 'AAAAA-AAAAA-AAAAA-AAAAA']) {
      const response = await address(ticket, NEW, code);
      assert.equal(response.status, 400);
      assert.ok(response.body.fields.recoveryCode);
      assert.equal(response.headers.get('set-cookie'), null);
    }
    assert.equal(app.mails.length, sent);
    assert.equal((await app.accounts.db.get('SELECT email FROM users')).email, null);
  });

  it('locks after five wrong recovery codes', async () => {
    const { ticket } = await start();
    for (let i = 0; i < 5; i += 1) await address(ticket, NEW, 'AAAAA-AAAAA-AAAAA-AAAAA');
    assert.equal((await address(ticket, NEW, recoveryCode)).status, 429);
  });

  it('with the recovery code, keeping the account and its data', async () => {
    const { ticket } = await start();
    const sent = await address(ticket, NEW, recoveryCode);
    assert.equal(sent.status, 202);
    assert.equal(sent.headers.get('set-cookie'), null, 'no session before the emailed code');
    assert.equal((await app.send('POST', '/api/login/verify', { challenge: sent.body.challenge, code: app.lastCode() })).status, 200);
    assert.deepEqual(await rows(app, 'SELECT id FROM users'), [id]);
    assert.equal((await app.send('GET', '/api/business')).body.business.name, 'Test Traders');
    assert.equal((await app.send('POST', '/api/login', { login: NEW, password: OWNER.password })).body.step, 'code');
  });

  it('accepts the address already on file without a recovery code', async () => {
    await app.accounts.db.run('UPDATE users SET email = ?', [OWNER.email]);
    const { ticket } = (await app.send('POST', '/api/login', LOGIN)).body;
    assert.equal((await address(ticket, NEW)).status, 400);
    assert.equal((await address(ticket, OWNER.email)).status, 202);
  });

  it('through the person who runs the app when there is no recovery code', async () => {
    await app.accounts.db.run('UPDATE users SET recovery_hash = NULL');
    assert.equal((await address((await start()).ticket, NEW, recoveryCode)).status, 400);
    await app.accounts.setUnconfirmedEmail(id, NEW);
    const { ticket, email } = (await app.send('POST', '/api/login', { login: NEW, password: OWNER.password })).body;
    assert.equal(email, NEW);
    const sent = await address(ticket, NEW);
    assert.equal(sent.status, 202);
    assert.equal((await app.send('POST', '/api/login/verify', { challenge: sent.body.challenge, code: app.lastCode() })).status, 200);
    await assert.rejects(app.accounts.setUnconfirmedEmail(id, 'third@example.com'), { status: 409 });
  });

  it('nor through a session left over from the old version', async () => {
    // Signed in first, then made old, as a browser that stayed signed in through the upgrade.
    await app.accounts.db.run('UPDATE users SET email = ?, email_verified_at = datetime()', [OWNER.email]);
    assert.equal((await app.login(LOGIN)).status, 200);
    await app.accounts.db.run('UPDATE users SET email = NULL, email_verified_at = NULL');
    const attach = (body) => app.send('POST', '/api/email', { email: NEW, ...body });
    assert.equal((await attach({})).status, 400);
    assert.ok((await attach({ currentPassword: OWNER.password })).body.fields.recoveryCode);
    assert.equal((await app.send('POST', '/api/recovery-code', { currentPassword: OWNER.password })).status, 403);
    assert.equal((await attach({ currentPassword: OWNER.password, recoveryCode })).status, 202);
  });

  it('also for accounts that come from a version 1 login database', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'gst-v1-'));
    let open = null;
    try {
      open = new SqliteDatabase(path.join(dir, 'accounts.db'), { trustedSchema: true });
      await migrate(open, { 0: async (tx) => (await tx.exec(readSql('./accounts.sql')), 1) }, 1);
      await open.run("INSERT INTO users (id, username, password_hash) VALUES (4, 'kept', 'h')");
      await open.close();
      open = await Accounts.open(dir);
      await assert.rejects(open.proveNewAddress(4, NEW, ''), { status: 400 });
      await assert.rejects(open.proveNewAddress(4, NEW, 'AAAAA-AAAAA-AAAAA-AAAAA'), { status: 400 });
      assert.deepEqual([(await open.user(4)).username, (await open.user(4)).email], ['kept', '']);
    } finally {
      await open?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Passwords, guesses and SMS cost', () => {
  let app;
  let options = {};
  afterEach(async () => {
    await app.stop();
    options = {};
  });

  it('refuses the email address or phone number as the password', async () => {
    app = await startApp();
    for (const password of ['+919876543210', '098765 43210', '91 98765-43210']) {
      const response = await app.send('POST', '/api/sign-up', { ...OWNER, password, confirmPassword: password });
      assert.match(response.body.fields.password, /phone number/, password);
    }
    const byEmail = { ...OWNER, email: 'ab@example.com', password: 'AB@example.com', confirmPassword: 'AB@example.com' };
    assert.match((await app.send('POST', '/api/sign-up', byEmail)).body.fields.password, /email address/);
    assert.equal(passwordProblem('correct horse battery', OWNER), null);

    await app.signUp(OWNER);
    const changed = await app.send('PUT', '/api/password', { currentPassword: OWNER.password, newPassword: '9876501234' });
    assert.equal(changed.status, 204, 'another number is only a weak choice, not the own one');
    const own = await app.send('PUT', '/api/password', { currentPassword: '9876501234', newPassword: '98765 43210' });
    assert.ok(own.body.fields.newPassword);
  });

  it('applies the same rule with a recovery code, without using the code up', async () => {
    app = await startApp();
    await app.signUp(OWNER);
    const code = await app.accounts.setNewRecoveryCode((await app.accounts.db.get('SELECT id FROM users')).id);
    const recover = (newPassword) => app.send('POST', '/api/recover', { login: OWNER.email, recoveryCode: code, newPassword });
    assert.ok((await recover('098765-43210')).body.fields.newPassword);
    assert.equal((await recover('a brand new password')).status, 200);
  });

  const guarded = {
    'password change': ['PUT', '/api/password', { newPassword: 'a brand new password' }],
    'email change': ['POST', '/api/email', { email: 'new@example.com' }],
    'recovery code': ['POST', '/api/recovery-code', {}],
    'account deletion': ['DELETE', '/api/account', {}],
    'phone change': ['POST', '/api/phone', { phone: '+919800000007' }],
  };
  for (const [name, [method, url, body]] of Object.entries(guarded)) {
    it(`locks after five wrong current passwords: ${name}`, async () => {
      app = await startApp();
      await app.signUp(OWNER);
      for (let i = 0; i < 5; i += 1) assert.equal((await app.send(method, url, { ...body, currentPassword: 'wrong' })).status, 400);
      const locked = await app.send(method, url, { ...body, currentPassword: OWNER.password });
      assert.equal(locked.status, 429);
      // One count for all of them.
      assert.equal((await app.send('DELETE', '/api/account', { currentPassword: OWNER.password })).status, 429);
    });
  }

  it('stops one password that is tried on many accounts', async () => {
    app = await startApp();
    await app.signUp(OWNER);
    await app.send('POST', '/api/logout');
    app.signOutLocally();
    const attempt = (login, password) => app.send('POST', '/api/login', { login, password });
    for (let i = 0; i < 10; i += 1) assert.equal((await attempt(`nobody${i}@example.com`, 'Welcome@2026')).status, 401);
    assert.equal((await attempt('nobody10@example.com', 'Welcome@2026')).status, 429);
    assert.equal((await attempt(OWNER.email, 'Welcome@2026')).status, 429);
    assert.equal((await attempt(OWNER.email, OWNER.password)).status, 202, 'other passwords are not affected');
    const stored = await rows(app, 'SELECT key FROM attempts');
    assert.ok(stored.every((key) => !key.includes('Welcome')));
  });

  it('stops it also when the tries arrive at the same moment', async () => {
    app = await startApp();
    const results = await Promise.all(
      Array.from({ length: 30 }, (_, i) => app.send('POST', '/api/login', { login: `nobody${i}@example.com`, password: 'Welcome@2026' })),
    );
    assert.equal(results.filter((result) => result.status === 401).length, 10);
    assert.equal(results.filter((result) => result.status === 429).length, 20);
  });

  it('never sends more SMS in a day than allowed, to anyone', async () => {
    options = { smsDailyLimit: 2 };
    app = await startApp(options);
    let time = Date.parse('2026-12-29T01:00:00Z');
    app.clock.now = () => time;
    const notices = [];
    for (const who of people) notices.push((await confirm(app, await begin(app, who))).body.notice);
    assert.deepEqual(notices.map(Boolean), [false, false, true]);
    assert.match(notices[2], /all the SMS codes it may send today/);
    assert.equal(app.fast2sms.requests.length, 2);
    time += 24 * 60 * 60 * 1000;
    assert.equal((await confirm(app, await begin(app, person('dev', '+919800000004')))).body.notice, undefined);
    assert.throws(() => loadConfig({ SMS_DAILY_LIMIT: '0' }), /SMS_DAILY_LIMIT/);
  });

  it('answers a wrong code the same way for a taken and a free address', async () => {
    app = await startApp();
    await app.signUp(OWNER);
    app.signOutLocally();
    const answers = [];
    for (const who of [{ ...OWNER, phone: '+919800000009' }, person('asha', '+919800000001')]) {
      const { body } = await app.send('POST', '/api/sign-up', who);
      const response = await app.send('POST', '/api/sign-up/confirm', { challenge: body.challenge, code: '000000' });
      answers.push([response.status, response.body.message, response.body.fields]);
    }
    assert.equal(answers[0][0], 400);
    assert.deepEqual(answers[0], answers[1]);
  });

  it('sends a taken address a notice, and looks the same on screen', async () => {
    app = await startApp();
    await app.signUp(OWNER);
    app.signOutLocally();
    const taken = await app.send('POST', '/api/sign-up', { ...OWNER, phone: '+919800000009' });
    const notice = app.mails.at(-1);
    const free = await app.send('POST', '/api/sign-up', person('asha', '+919800000001'));
    assert.deepEqual([taken.status, Object.keys(taken.body)], [free.status, Object.keys(free.body)]);
    assert.doesNotMatch(notice.text, /^\d{6}$/m);
    const resend = app.clock.now() + 61_000;
    app.clock.now = () => resend;
    assert.equal((await app.send('POST', '/api/codes/resend', { challenge: taken.body.challenge })).status, 200);
    assert.equal(app.mails.at(-1).subject, notice.subject, 'never a code');
  });
});

describe('Telling visitors apart behind a front end', () => {
  const secret = 'front-end-secret-'.repeat(3);
  let app;
  afterEach(() => app.stop());
  const limitKeys = async () => (await rows(app, "SELECT key FROM attempts WHERE key LIKE 'sign-up-from:%' ORDER BY key")).map((key) => key.slice(13));
  const signUp = (headers) => app.send('POST', '/api/sign-up', OWNER, headers);

  it('believes the forwarded address only with the right secret', async () => {
    app = await startApp({ trustProxy: 1, proxySecret: secret });
    // As it arrives: the visitor first, then the address that the last proxy saw.
    const chain = (visitor) => ({ 'X-Forwarded-For': `${visitor}, 198.51.100.7` });
    await signUp({ ...chain('203.0.113.1'), 'X-Proxy-Secret': secret });
    await signUp({ ...chain('203.0.113.2'), 'X-Proxy-Secret': secret });
    await signUp({ ...chain('203.0.113.3'), 'X-Proxy-Secret': 'wrong' });
    await signUp(chain('203.0.113.4'));
    assert.deepEqual(await limitKeys(), ['198.51.100.7', '203.0.113.1', '203.0.113.2']);
  });

  it('changes nothing without PROXY_SECRET', async () => {
    app = await startApp({ trustProxy: 1 });
    await signUp({ 'X-Forwarded-For': '203.0.113.1, 198.51.100.7', 'X-Proxy-Secret': secret });
    assert.deepEqual(await limitKeys(), ['198.51.100.7']);
    assert.equal(loadConfig({}).proxySecret, null);
    assert.throws(() => loadConfig({ PROXY_SECRET: 'short' }), /PROXY_SECRET/);
  });
});
