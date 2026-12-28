import assert from 'node:assert/strict';
import { randomBytes, scryptSync } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import Database from 'better-sqlite3';
import { Accounts } from '../server/accounts.js';
import { loadConfig } from '../server/config.js';
import { silentLogger } from '../server/logger.js';
import { Mailer } from '../server/mailer.js';
import { loadSampleData } from '../server/services/sample.js';
import { Store } from '../server/store.js';
import { line, LOGIN, OWNER, startApp, startReadyApp } from './helpers.js';

describe('Sign up and sign in', () => {
  let app;
  before(async () => {
    app = await startApp();
  });
  after(() => app.stop());

  it('answers the health check without a login and hides everything else', async () => {
    assert.equal((await app.send('GET', '/api/health')).body.status, 'ok');
    for (const path of ['invoices', 'customers', 'business', 'backup', 'summary/2026-12']) {
      assert.equal((await app.send('GET', `/api/${path}`)).status, 401, path);
    }
  });

  it('checks a new account and needs an email', async () => {
    const wrong = await app.send('POST', '/api/sign-up', { username: 'a b', email: 'nope', password: 'short' });
    assert.deepEqual(Object.keys(wrong.body.fields).sort(), ['email', 'password', 'username']);
    const none = await app.send('POST', '/api/sign-up', { username: 'owner', password: OWNER.password });
    assert.ok(none.body.fields.email);
    for (const password of ['short', 'password123', 'aaaaaaaaaaaa', 'my-owner-secret']) {
      assert.ok((await app.send('POST', '/api/sign-up', { ...OWNER, password })).body.fields.password, password);
    }
  });

  it('creates the account only after the code from the email', async () => {
    const started = await app.send('POST', '/api/sign-up', OWNER);
    assert.equal(started.status, 202);
    assert.equal(app.mails.at(-1).to, OWNER.email);
    assert.doesNotMatch(started.bytes.toString(), new RegExp(app.lastCode()));
    assert.equal((await app.send('POST', '/api/login', LOGIN)).status, 401);

    const { challenge } = started.body;
    const wrongCode = app.lastCode() === '000000' ? '000001' : '000000';
    assert.ok((await app.send('POST', '/api/sign-up/confirm', { challenge, code: wrongCode })).body.fields.code);
    const created = await app.send('POST', '/api/sign-up/confirm', { challenge, code: app.lastCode() });
    assert.equal(created.status, 201);
    assert.match(created.body.recoveryCode, /^([A-Z2-9]{5}-){3}[A-Z2-9]{5}$/);
    assert.equal((await app.send('POST', '/api/sign-up/confirm', { challenge, code: app.lastCode() })).status, 400, 'a code works once');
  });

  it('refuses a username or email that is taken, in any letter case', async () => {
    assert.ok((await app.send('POST', '/api/sign-up', { ...OWNER, username: 'OWNER', email: 'x@example.com' })).body.fields.username);
    assert.ok((await app.send('POST', '/api/sign-up', { ...OWNER, username: 'other', email: 'Owner@Example.com' })).body.fields.email);
  });

  it('lets only one of two people have the same email', async () => {
    const person = (username) => ({ username, email: 'same@example.com', password: 'a fairly long one' });
    const first = await app.send('POST', '/api/sign-up', person('first-one'));
    const firstCode = app.lastCode();
    const second = await app.send('POST', '/api/sign-up', person('second-one'));
    assert.equal((await app.send('POST', '/api/sign-up/confirm', { challenge: first.body.challenge, code: firstCode })).status, 400);
    assert.equal((await app.send('POST', '/api/sign-up/confirm', { challenge: second.body.challenge, code: app.lastCode() })).status, 201);
  });

  it('signs in with the username or the email, in any letter case', async () => {
    for (const login of ['owner', 'Owner', 'OWNER@example.com']) {
      assert.equal((await app.send('POST', '/api/login', { ...LOGIN, login })).status, 200, login);
    }
  });

  it('keeps the login after the browser closes only when asked', async () => {
    const normal = await app.send('POST', '/api/login', LOGIN);
    assert.doesNotMatch(normal.headers.get('set-cookie'), /Max-Age/);
    const kept = await app.send('POST', '/api/login', { ...LOGIN, remember: true });
    assert.match(kept.headers.get('set-cookie'), /Max-Age=2592000/);
  });

  it('gives every account its own book', async () => {
    await app.send('POST', '/api/customers', { name: 'Only for owner', stateCode: '27' });
    await app.signUp({ username: 'second', email: 'second@example.com', password: 'another long one' });
    assert.deepEqual((await app.send('GET', '/api/customers')).body, []);
    await app.send('POST', '/api/login', LOGIN);
    assert.equal((await app.send('GET', '/api/customers')).body.length, 1);
  });

  it('refuses changes that come from another website', async () => {
    const response = await app.send('POST', '/api/customers', { name: 'X', stateCode: '27' }, { Origin: 'https://evil.example' });
    assert.equal(response.status, 403);
  });

  it('ends the session on sign out', async () => {
    assert.equal((await app.send('GET', '/api/items')).status, 200);
    await app.send('POST', '/api/logout');
    assert.equal((await app.send('GET', '/api/items')).status, 401);
  });

  it('can switch new accounts off', async () => {
    const closed = await startApp({ allowSignUp: false });
    assert.equal((await closed.send('POST', '/api/sign-up', OWNER)).status, 403);
    await closed.stop();
  });
});

describe('Lock after wrong passwords', () => {
  const wrong = { ...LOGIN, password: 'wrong' };
  let app;
  let time;
  beforeEach(async () => {
    app = await startApp();
    await app.signUp(OWNER);
    time = Date.now();
    app.clock.now = () => time;
  });
  afterEach(() => app.stop());

  it('counts down, locks at the fifth wrong password and opens after exactly 10 minutes', async () => {
    for (const left of ['4 attempts', '3 attempts', '2 attempts', '1 attempt']) {
      const response = await app.send('POST', '/api/login', wrong);
      assert.equal(response.status, 401);
      assert.ok(response.body.message.includes(`${left} left`), response.body.message);
    }
    const locked = await app.send('POST', '/api/login', wrong);
    assert.deepEqual([locked.status, locked.body.retryAfterSeconds], [429, 600]);
    assert.match(locked.body.message, /Try again in 10 minutes/);

    time += 599_000;
    const almost = await app.send('POST', '/api/login', LOGIN);
    assert.deepEqual([almost.status, almost.body.retryAfterSeconds], [429, 1]);
    time += 1000;
    assert.equal((await app.send('POST', '/api/login', LOGIN)).status, 200);
  });

  it('does not make the lock longer when someone keeps trying', async () => {
    for (let i = 0; i < 5; i += 1) await app.send('POST', '/api/login', wrong);
    time += 300_000;
    assert.equal((await app.send('POST', '/api/login', wrong)).body.retryAfterSeconds, 300);
  });

  it('starts counting again after a correct password', async () => {
    for (let i = 0; i < 4; i += 1) await app.send('POST', '/api/login', wrong);
    assert.equal((await app.send('POST', '/api/login', LOGIN)).status, 200);
    assert.match((await app.send('POST', '/api/login', wrong)).body.message, /4 attempts left/);
  });

  it('counts username and email together, but does not lock other accounts', async () => {
    await app.signUp({ username: 'second', email: 'second@example.com', password: 'another long one' });
    for (let i = 0; i < 3; i += 1) await app.send('POST', '/api/login', wrong);
    for (let i = 0; i < 2; i += 1) await app.send('POST', '/api/login', { ...wrong, login: OWNER.email });
    assert.equal((await app.send('POST', '/api/login', LOGIN)).status, 429);
    assert.equal((await app.send('POST', '/api/login', { login: 'second', password: 'another long one' })).status, 200);
  });

  it('cannot be passed by sending many attempts at once', async () => {
    const responses = await Promise.all(Array.from({ length: 20 }, () => app.send('POST', '/api/login', wrong)));
    assert.equal(responses.filter((response) => response.status === 401).length, 4);
  });
});

describe('Email codes', () => {
  let app;
  let time;
  let started;
  beforeEach(async () => {
    app = await startApp();
    time = Date.now();
    app.clock.now = () => time;
    started = (await app.send('POST', '/api/sign-up', OWNER)).body;
  });
  afterEach(() => app.stop());
  const confirm = (code) => app.send('POST', '/api/sign-up/confirm', { challenge: started.challenge, code });

  it('stop working after 10 minutes', async () => {
    time += 600_000;
    assert.equal((await confirm(app.lastCode())).status, 400);
  });

  it('stop working after five wrong tries, also when the sixth is right', async () => {
    const right = app.lastCode();
    const wrong = right === '000000' ? '000001' : '000000';
    await Promise.all(Array.from({ length: 5 }, () => confirm(wrong)));
    assert.equal((await confirm(right)).status, 400);
  });

  it('can be sent again after a minute, and the old code then ends', async () => {
    const old = app.lastCode();
    const resend = () => app.send('POST', '/api/codes/resend', { challenge: started.challenge });
    assert.equal((await resend()).status, 429);
    time += 60_000;
    assert.equal((await resend()).status, 200);
    assert.equal(app.mails.length, 2);
    if (app.lastCode() !== old) assert.equal((await confirm(old)).status, 400);
    assert.equal((await confirm(app.lastCode())).status, 201);
  });

  it('cannot flood one mailbox', async () => {
    for (let i = 0; i < 4; i += 1) assert.equal((await app.send('POST', '/api/sign-up', OWNER)).status, 202);
    assert.equal((await app.send('POST', '/api/sign-up', OWNER)).status, 429);
    assert.equal(app.mails.length, 5);
  });

  it('are refused on a hosted server without email', async () => {
    const mailer = new Mailer({ hosted: true }, { logger: silentLogger });
    const hosted = await startApp({ mailer });
    assert.equal((await hosted.send('GET', '/api/session')).body.allowSignUp, false);
    assert.equal((await hosted.send('POST', '/api/sign-up', OWNER)).status, 503);
    await hosted.stop();
  });
});

describe('New password by email', () => {
  let app;
  before(async () => {
    app = await startApp();
    await app.signUp(OWNER);
  });
  after(() => app.stop());

  it('answers the same for an unknown account, but sends nothing', async () => {
    const sent = app.mails.length;
    const unknown = await app.send('POST', '/api/reset', { login: 'nobody@example.com' });
    assert.equal(unknown.status, 202);
    assert.equal(app.mails.length, sent);
    const known = await app.send('POST', '/api/reset', { login: 'owner' });
    assert.deepEqual(Object.keys(known.body), Object.keys(unknown.body));
    assert.equal(app.mails.length, sent + 1);
  });

  it('changes the password, signs other devices out and tells the owner', async () => {
    const started = await app.send('POST', '/api/reset', { login: OWNER.email });
    const input = { challenge: started.body.challenge, code: app.lastCode(), newPassword: 'a brand new password' };
    assert.ok((await app.send('POST', '/api/reset/confirm', { ...input, newPassword: 'password123' })).body.fields.newPassword);
    assert.equal((await app.send('POST', '/api/reset/confirm', input)).status, 204);
    assert.match(app.mails.at(-1).subject, /password was changed/);
    assert.equal((await app.send('POST', '/api/login', LOGIN)).status, 401);
    assert.equal((await app.send('GET', '/api/sessions')).body.length, 1);
  });

  it('stops sending after a few requests in an hour, without ending the last code', async () => {
    let last = null;
    let sentCount;
    let requests = 0;
    do {
      sentCount = app.mails.length;
      const { status, body } = await app.send('POST', '/api/reset', { login: 'owner' });
      assert.equal(status, 202);
      if (app.mails.length > sentCount) last = { challenge: body.challenge, code: app.lastCode() };
      requests += 1;
    } while (app.mails.length > sentCount);
    assert.ok(requests <= 6);
    assert.equal((await app.send('POST', '/api/reset/confirm', { ...last, newPassword: 'one more new password' })).status, 204);
  });
});

describe('An account from before emails were needed', () => {
  let app;
  before(async () => {
    app = await startApp();
    await app.signUp(OWNER);
    app.accounts.db.prepare('UPDATE users SET email = NULL, email_verified_at = NULL').run();
  });
  after(() => app.stop());

  it('must confirm an address before it can open its book', async () => {
    assert.equal((await app.send('GET', '/api/invoices')).status, 403);
    assert.equal((await app.send('GET', '/api/backup')).status, 403);
    const started = await app.send('POST', '/api/email', { email: OWNER.email });
    await app.send('POST', '/api/email/confirm', { challenge: started.body.challenge, code: app.lastCode() });
    assert.equal((await app.send('GET', '/api/invoices')).status, 200);
  });

  it('needs the password to change a confirmed address', async () => {
    assert.ok((await app.send('POST', '/api/email', { email: 'new@example.com' })).body.fields.currentPassword);
    const started = await app.send('POST', '/api/email', { email: 'new@example.com', currentPassword: OWNER.password });
    assert.equal((await app.send('POST', '/api/email/confirm', { challenge: started.body.challenge, code: app.lastCode() })).status, 204);
    assert.equal((await app.send('GET', '/api/session')).body.email, 'new@example.com');
  });
});

describe('Devices and account', () => {
  it('lists devices and signs the others out', async () => {
    const app = await startApp();
    await app.signUp(OWNER);
    await app.send('POST', '/api/login', LOGIN, { 'User-Agent': 'Phone' });
    const { body: devices } = await app.send('GET', '/api/sessions');
    assert.deepEqual([devices.length, devices[0].current, devices[0].userAgent], [2, true, 'Phone']);
    assert.equal((await app.send('POST', '/api/sessions/end-others')).body.ended, 1);
    await app.stop();
  });

  it('deletes the account and its files only with the password', async () => {
    const app = await startReadyApp();
    const { dataDir } = app.accounts.book(1);
    assert.ok((await app.send('DELETE', '/api/account', { currentPassword: 'x' })).body.fields.currentPassword);
    assert.equal((await app.send('DELETE', '/api/account', { currentPassword: OWNER.password })).status, 204);
    assert.equal(existsSync(dataDir), false);
    assert.equal((await app.send('POST', '/api/login', LOGIN)).status, 401);
    await app.stop();
  });

  it('makes an old password hash stronger at the next sign in', async () => {
    const app = await startApp();
    await app.signUp(OWNER);
    const salt = randomBytes(16);
    const old = `${salt.toString('hex')}:${scryptSync(OWNER.password, salt, 64).toString('hex')}`;
    app.accounts.db.prepare('UPDATE users SET password_hash = ?').run(old);
    for (let i = 0; i < 2; i += 1) assert.equal((await app.send('POST', '/api/login', LOGIN)).status, 200);
    assert.match(app.accounts.db.prepare('SELECT password_hash FROM users').get().password_hash, /^scrypt:32768:8:3:/);
    await app.stop();
  });
});

describe('Forgotten password', () => {
  let app;
  let code;
  before(async () => {
    app = await startApp();
    code = (await app.signUp(OWNER)).body.recoveryCode;
  });
  after(() => app.stop());
  const recover = (recoveryCode) => app.send('POST', '/api/recover', { login: 'owner', recoveryCode, newPassword: 'a brand new password' });

  it('refuses a wrong code', async () => assert.equal((await recover('AAAAA-AAAAA-AAAAA-AAAAA')).status, 401));

  it('sets a new password, ends a lock and gives a new code, which replaces the old one', async () => {
    for (let i = 0; i < 5; i += 1) await app.send('POST', '/api/login', { ...LOGIN, password: 'wrong' });
    assert.equal((await app.send('POST', '/api/login', LOGIN)).status, 429);
    const response = await recover(code.toLowerCase().replaceAll('-', ' '));
    assert.equal(response.status, 200);
    assert.notEqual(response.body.recoveryCode, code);
    assert.equal((await app.send('POST', '/api/login', LOGIN)).status, 401);
    assert.equal((await app.send('POST', '/api/login', { login: 'owner', password: 'a brand new password' })).status, 200);
    assert.equal((await recover(code)).status, 401);
  });

  it('gives a new code in Settings only with the current password', async () => {
    assert.ok((await app.send('POST', '/api/recovery-code', { currentPassword: 'x' })).body.fields.currentPassword);
    assert.equal((await app.send('POST', '/api/recovery-code', { currentPassword: 'a brand new password' })).status, 200);
  });
});

it('moves the login and invoices of version 1.0 to an account, once', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'gst-test-'));
  const password = 'a password from before';
  const salt = randomBytes(16);
  const old = new Store(dir);
  loadSampleData(old.db, '2026-12-25');
  old.db.exec('CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT, password_hash TEXT); CREATE TABLE sessions (id INTEGER)');
  old.db.prepare('INSERT INTO users VALUES (1, ?, ?)').run('Nikhil', `${salt.toString('hex')}:${scryptSync(password, salt, 64).toString('hex')}`);
  // Undo what later versions added.
  old.db.exec('DROP TABLE quotation_lines; DROP TABLE quotations; DROP TABLE activity');
  old.db.exec('ALTER TABLE business DROP COLUMN quotation_prefix; ALTER TABLE business DROP COLUMN locked_until');
  old.db.pragma('user_version = 1');
  const count = old.db.prepare('SELECT COUNT(*) AS n FROM invoices').get().n;
  old.close();

  for (let start = 0; start < 2; start += 1) {
    const accounts = new Accounts(dir);
    const userId = await accounts.checkLogin({ login: 'nikhil', password });
    assert.equal(accounts.book(userId).db.prepare('SELECT COUNT(*) AS n FROM invoices').get().n, count);
    accounts.close();
  }
  rmSync(dir, { recursive: true, force: true });
});

describe('Backup and restore', () => {
  let app;
  before(async () => {
    app = await startReadyApp();
  });
  after(() => app.stop());

  it('brings back exactly what was saved', async () => {
    await app.invoice(app.local, [line()]);
    const backup = await app.send('GET', '/api/backup');
    assert.equal(backup.status, 200);
    await app.invoice(app.local, [line()]);
    assert.equal((await app.send('GET', '/api/invoices')).body.count, 2);

    assert.equal((await app.send('POST', '/api/restore', backup.bytes)).status, 204);
    assert.equal((await app.send('GET', '/api/invoices')).body.count, 1);
    assert.equal((await app.invoice(app.local, [line()])).body.number, 'INV/26-27/0002');
    assert.ok((await app.send('GET', '/api/status')).body.lastBackupAt);
    assert.equal(backup.bytes.includes('password_hash'), false, 'a backup holds no login');
  });

  it('refuses a backup with a hidden trigger or without our rules', async () => {
    const { bytes } = await app.send('GET', '/api/backup');
    const file = path.join(tmpdir(), `gst-hostile-${process.pid}.db`);
    for (const change of ['CREATE TRIGGER evil AFTER INSERT ON payments BEGIN UPDATE invoices SET total = 1; END', 'DROP TRIGGER invoices_no_delete']) {
      writeFileSync(file, bytes);
      const hostile = new Database(file);
      hostile.exec(change);
      hostile.close();
      assert.match((await app.send('POST', '/api/restore', readFileSync(file))).body.message, /changed outside the app/);
    }
    rmSync(file);
    assert.equal((await app.send('POST', '/api/restore', bytes)).status, 204, 'the untouched file is fine');
  });

  it('refuses other files and keeps the current data', async () => {
    assert.match((await app.send('POST', '/api/restore', Buffer.from('not a database'))).body.message, /not a backup/);
    assert.equal((await app.send('GET', '/api/invoices')).body.count, 2);
  });
});

describe('Settings', () => {
  let app;
  before(async () => {
    app = await startReadyApp();
  });
  after(() => app.stop());

  it('changes the password only with the current one', async () => {
    const wrong = await app.send('PUT', '/api/password', { currentPassword: 'nope', newPassword: 'another long one' });
    assert.ok(wrong.body.fields.currentPassword);
    const right = await app.send('PUT', '/api/password', { currentPassword: OWNER.password, newPassword: 'another long one' });
    assert.equal(right.status, 204);
    assert.equal((await app.send('GET', '/api/items')).status, 200);
  });

  it('accepts only real images as a logo', async () => {
    assert.equal((await app.send('PUT', '/api/business/logo', Buffer.from('<svg/>'))).status, 400);
  });

  it('does not allow two customers with one GSTIN', async () => {
    const { id: _id, ...copy } = app.local;
    assert.match((await app.send('POST', '/api/customers', copy)).body.message, /already has this GSTIN/);
  });

  it('rejects wrong environment settings with a clear message', () => {
    assert.throws(() => loadConfig({ PORT: 'abc' }), /PORT/);
    assert.throws(() => loadConfig({ ADMIN_USERNAME: 'x' }), /together/);
    assert.throws(() => loadConfig({ SMTP_HOST: 'mail.example.com' }), /MAIL_FROM/);
  });
});
