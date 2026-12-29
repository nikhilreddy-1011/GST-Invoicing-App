import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { loadConfig } from '../server/config.js';
import { isLocalRequest } from '../server/localRequest.js';
import { silentLogger } from '../server/logger.js';
import { Mailer } from '../server/mailer.js';
import { LOGIN, OWNER, startApp } from './helpers.js';

const other = (code) => (code === '000000' ? '000001' : '000000');
const NEW_PASSWORD = 'a brand new password';

describe('Sign in with an emailed code', () => {
  let app;
  let time;
  beforeEach(async () => {
    app = await startApp();
    await app.signUp(OWNER);
    await app.send('POST', '/api/logout');
    app.signOutLocally();
    time = Date.now();
    app.clock.now = () => time;
  });
  afterEach(() => app.stop());
  const start = async () => (await app.send('POST', '/api/login', LOGIN)).body;
  const verify = (challenge, code) => app.send('POST', '/api/login/verify', { challenge, code });
  const isSignedIn = async () => (await app.send('GET', '/api/invoices')).status === 200;

  it('makes no session until the right code, on every sign in', async () => {
    for (let round = 0; round < 2; round += 1) {
      const first = await app.send('POST', '/api/login', LOGIN);
      assert.deepEqual([first.status, first.body.step, first.body.email], [202, 'code', 'o***@example.com']);
      assert.equal(first.headers.get('set-cookie'), null);
      assert.equal(app.mails.at(-1).subject, 'Your Login Verification Code');
      assert.equal(await isSignedIn(), false);
      assert.equal((await verify(first.body.challenge, app.lastCode())).status, 200);
      assert.equal(await isSignedIn(), true);
      await app.send('POST', '/api/logout');
      app.signOutLocally();
    }
  });

  it('refuses a wrong password without sending anything', async () => {
    const sent = app.mails.length;
    assert.equal((await app.send('POST', '/api/login', { ...LOGIN, password: 'wrong' })).status, 401);
    assert.equal(app.mails.length, sent);
  });

  it('refuses a wrong, an old and a used code', async () => {
    const first = await start();
    const code = app.lastCode();
    assert.match((await verify(first.challenge, other(code))).body.message, /not correct/);
    time += 300_000;
    assert.match((await verify(first.challenge, code)).body.message, /expired/);
    const second = await start();
    assert.equal((await verify(second.challenge, app.lastCode())).status, 200);
    assert.equal((await verify(second.challenge, app.lastCode())).status, 400);
  });

  it('blocks after five wrong codes', async () => {
    const { challenge } = await start();
    const code = app.lastCode();
    let last;
    for (let i = 0; i < 5; i += 1) last = await verify(challenge, other(code));
    assert.match(last.body.message, /Too many wrong codes/);
    assert.match((await verify(challenge, code)).body.message, /Too many wrong codes/);
    assert.equal(await isSignedIn(), false);
  });

  it('sends a new code after 60 seconds, also after the old one expired', async () => {
    const { challenge } = await start();
    const resend = () => app.send('POST', '/api/codes/resend', { challenge });
    assert.equal((await resend()).status, 429);
    time += 301_000;
    assert.equal((await resend()).status, 200);
    assert.equal((await verify(challenge, app.lastCode())).status, 200);
  });

  it('ends the earlier code when the password is entered again', async () => {
    const first = await start();
    const oldCode = app.lastCode();
    await start();
    assert.equal((await verify(first.challenge, oldCode)).status, 400);
  });

  it('slows a connection with many failures, without locking out others behind the same address', async () => {
    // A different password each time: one password tried on many accounts is stopped much sooner.
    const wrong = (login) => app.send('POST', '/api/login', { login, password: `wrong ${login}` });
    for (let i = 0; i <= 100; i += 1) assert.equal((await wrong(`no${i}@example.com`)).status, 401);
    const again = await wrong('no5@example.com');
    assert.equal(again.status, 429);
    assert.match(again.body.message, /from this connection/);
    assert.equal((await app.send('POST', '/api/login', LOGIN)).status, 202);
  });

  it('gives a new session token at sign in and ends the one the browser had', async () => {
    const before = await app.login(LOGIN);
    const after = await app.login(LOGIN);
    const token = (response) => response.headers.get('set-cookie').split(';')[0];
    assert.notEqual(token(before), token(after));
    assert.equal((await app.accounts.db.get('SELECT COUNT(*) AS n FROM sessions')).n, 1);
  });

  it('never accepts 123456 as a fixed code', async () => {
    const { challenge } = await start();
    if (app.lastCode() !== '123456') assert.equal((await verify(challenge, '123456')).status, 400);
  });

  it('asks an unconfirmed account for an address and signs in only after its code', async () => {
    const { id } = await app.accounts.db.get('SELECT id FROM users');
    const recoveryCode = await app.accounts.setNewRecoveryCode(id);
    await app.accounts.db.run("UPDATE users SET username = 'old-owner', email = NULL, email_verified_at = NULL");
    // Such an account is older than email addresses, so its username is all it has.
    const first = await app.send('POST', '/api/login', { ...LOGIN, login: 'old-owner' });
    assert.equal(first.body.step, 'email');
    assert.equal(first.headers.get('set-cookie'), null);
    assert.equal((await verify(first.body.ticket, '123456')).status, 400);
    const second = await app.send('POST', '/api/login/email', { ticket: first.body.ticket, email: OWNER.email, recoveryCode });
    assert.equal(second.headers.get('set-cookie'), null);
    assert.equal((await verify(second.body.challenge, app.lastCode())).status, 200);
    assert.equal((await app.send('GET', '/api/session')).body.emailVerified, true);
  });
});

describe('The test code for this computer only', () => {
  let app;
  before(async () => {
    app = await startApp({ localTestCode: true });
    await app.signUp(OWNER);
    await app.send('POST', '/api/logout');
    app.signOutLocally();
  });
  after(() => app.stop());

  it('signs in with 123456 and sends no email', async () => {
    const sent = app.mails.length;
    const first = await app.send('POST', '/api/login', LOGIN);
    assert.equal(first.body.delivery, 'development');
    assert.equal(app.mails.length, sent);
    const { challenge } = first.body;
    assert.equal((await app.send('POST', '/api/login/verify', { challenge, code: '654321' })).status, 400);
    assert.equal((await app.send('POST', '/api/login/verify', { challenge, code: '123456' })).status, 200);
  });

  it('still emails a real code to create an account', async () => {
    await app.send('POST', '/api/sign-up', {
      fullName: 'Second',
      email: 'second@example.com',
      phone: '+919800000002',
      password: 'another long one',
      confirmPassword: 'another long one',
    });
    assert.equal(app.mails.at(-1).to, 'second@example.com');
  });

  it('is not used through a proxy, from another site or for another host name', async () => {
    for (const headers of [{ 'X-Forwarded-For': '203.0.113.9' }, { 'X-Forwarded-Host': 'gst.example.com' }]) {
      const first = await app.send('POST', '/api/login', LOGIN, headers);
      assert.equal(first.body.delivery, 'email', JSON.stringify(headers));
    }
    const local = { socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'localhost:3000' } };
    assert.equal(isLocalRequest(local), true);
    assert.equal(isLocalRequest({ ...local, socket: { remoteAddress: '203.0.113.9' } }), false);
    assert.equal(isLocalRequest({ ...local, headers: { host: 'gst.example.com' } }), false);
    assert.equal(isLocalRequest({ ...local, headers: { host: 'localhost.example.com' } }), false);
    assert.equal(isLocalRequest({ ...local, headers: { host: 'localhost:3000', origin: 'https://gst.example.com' } }), false);
  });

  it('stops working for a request that began here but is finished from elsewhere', async () => {
    const { body } = await app.send('POST', '/api/login', LOGIN);
    const elsewhere = await app.send('POST', '/api/login/verify', { challenge: body.challenge, code: '123456' }, { 'X-Forwarded-For': '203.0.113.9' });
    assert.equal(elsewhere.status, 400);
  });

  it('is never switched on by NODE_ENV=development alone', () => {
    assert.equal(loadConfig({ NODE_ENV: 'development', LOCAL_TEST_MODE: 'true' }).localTestCode, true);
    for (const env of [{}, { NODE_ENV: 'development' }, { NODE_ENV: 'production' }, { LOCAL_TEST_MODE: 'false', NODE_ENV: 'development' }]) {
      assert.equal(loadConfig(env).localTestCode, false, JSON.stringify(env));
    }
  });
});

describe('Password reset link', () => {
  let app;
  let time;
  beforeEach(async () => {
    app = await startApp({ appUrl: 'https://gst.example.com' });
    await app.signUp(OWNER);
    time = Date.now();
    app.clock.now = () => time;
  });
  afterEach(() => app.stop());
  const ask = (email = OWNER.email, headers) => app.send('POST', '/api/reset', { email }, headers);
  const confirm = (token, newPassword = NEW_PASSWORD) => app.send('POST', '/api/reset/confirm', { token, newPassword });

  it('answers the same for an unknown address, but sends nothing', async () => {
    const sent = app.mails.length;
    const unknown = await ask('nobody@example.com');
    assert.equal(app.mails.length, sent);
    const known = await ask();
    assert.deepEqual([unknown.status, unknown.body], [known.status, known.body]);
    assert.equal(app.mails.length, sent + 1);
    assert.equal(app.mails.at(-1).subject, 'Reset Your GST Invoicing Password');
    assert.match(app.mails.at(-1).text, /https:\/\/gst\.example\.com\/reset-password\?token=/);
  });

  it('keeps only a hash of the token', async () => {
    await ask();
    const row = await app.accounts.db.get('SELECT token_hash FROM password_resets');
    assert.notEqual(row.token_hash, app.lastResetToken());
    assert.match(row.token_hash, /^[0-9a-f]{64}$/);
  });

  it('changes the password once, without signing in', async () => {
    await ask();
    const token = app.lastResetToken();
    await app.send('POST', '/api/logout');
    app.signOutLocally();
    assert.equal((await app.send('POST', '/api/reset/check', { token })).status, 204);
    assert.ok((await confirm(token, 'password123')).body.fields.newPassword, 'a weak password does not use up the link');
    const done = await confirm(token);
    assert.deepEqual([done.status, done.headers.get('set-cookie')], [204, null]);
    assert.equal((await confirm(token)).status, 410);
    assert.equal((await app.login(LOGIN)).status, 401);
    assert.equal((await app.login({ ...LOGIN, password: NEW_PASSWORD })).status, 200);
  });

  it('stops working after 15 minutes', async () => {
    await ask();
    const token = app.lastResetToken();
    time += 900_000;
    assert.equal((await app.send('POST', '/api/reset/check', { token })).status, 410);
    assert.equal((await confirm(token)).status, 410);
  });

  it('replaces an older link and ends a sign in that was waiting for its code', async () => {
    await ask();
    const older = app.lastResetToken();
    const waiting = (await app.send('POST', '/api/login', LOGIN)).body;
    const code = app.lastCode();
    await ask();
    assert.equal((await confirm(older)).status, 410);
    assert.equal((await confirm(app.lastResetToken())).status, 204);
    assert.equal((await app.send('POST', '/api/login/verify', { challenge: waiting.challenge, code })).status, 400);
  });
});

describe('Resend', () => {
  const fake = (result) => {
    const sent = [];
    return { sent, emails: { send: async (message) => (sent.push(message), result) } };
  };

  it('uses the sender for each kind of email', async () => {
    const resend = fake({ data: { id: '1' }, error: null });
    const mailer = new Mailer({ domain: 'gstinvoice.learniq.study' }, { logger: silentLogger, resend });
    await mailer.sendCode('a@example.com', 'sign-up', '111111');
    await mailer.sendCode('a@example.com', 'login', '222222');
    await mailer.sendResetLink('a@example.com', 'https://x.example/reset-password?token=abc');
    assert.deepEqual(
      resend.sent.map((message) => /<(.*)>/.exec(message.from)[1]),
      ['auth@gstinvoice.learniq.study', 'login@gstinvoice.learniq.study', 'security@gstinvoice.learniq.study'],
    );
    assert.ok(resend.sent.every((message) => message.html && message.text));
  });

  it('reports a refusal from Resend as an error', async () => {
    const mailer = new Mailer({}, { logger: silentLogger, resend: fake({ data: null, error: { name: 'validation_error', message: 'domain not verified' } }) });
    await assert.rejects(mailer.sendCode('a@example.com', 'login', '222222'), /could not be sent/);
  });

  it('never prints codes in production', async () => {
    const lines = [];
    const logger = { warn: (line) => lines.push(line), error() {}, info() {} };
    await assert.rejects(new Mailer({ production: true }, { logger }).sendCode('a@example.com', 'login', '222222'), /cannot send email/);
    assert.deepEqual(lines, []);
  });
});

describe('Pages on another host', () => {
  let app;
  before(async () => {
    app = await startApp({ appUrl: 'https://gst.example.vercel.app', trustProxy: 1 });
  });
  after(() => app.stop());
  const post = (origin) => app.send('POST', '/api/login', LOGIN, { Origin: origin });

  it('accepts changes from the address in APP_URL and from nowhere else', async () => {
    assert.equal((await post('https://gst.example.vercel.app')).status, 401);
    for (const origin of ['https://evil.example', 'http://gst.example.vercel.app', 'https://gst.example.vercel.app.evil.example', 'null']) {
      assert.equal((await post(origin)).status, 403, origin);
    }
  });

  it('marks the session cookie Secure behind the proxy', async () => {
    const started = await app.send('POST', '/api/sign-up', OWNER);
    const done = await app.confirmSignUp(started.body.challenge, app.lastCode(), { 'X-Forwarded-Proto': 'https' });
    assert.match(done.headers.get('set-cookie'), /HttpOnly; Secure; SameSite=Strict/);
  });

  it('never keeps the books outside the disk on Render', () => {
    assert.throws(() => loadConfig({ RENDER: 'true' }), /disk at \/var\/data/);
    assert.throws(() => loadConfig({ RENDER: 'true', DATA_DIR: 'data' }), /disk/);
    assert.equal(loadConfig({ RENDER: 'true', DATA_DIR: '/var/data/gst-invoicing' }).dataDir, '/var/data/gst-invoicing');
    assert.equal(loadConfig({ TRUST_PROXY: 'true', PROXY_HOPS: '3' }).trustProxy, 3);
  });
});
