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
import { loadSampleData } from '../scripts/fixtures/sample-book.js';
import { Store } from '../server/store.js';
import { line, LOGIN, OWNER, startApp, startReadyApp } from './helpers.js';

const person = (email, phone, password = 'a fairly long one') => ({ fullName: 'Someone', email, phone, password, confirmPassword: password });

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

  it('checks every field of a new account', async () => {
    const wrong = await app.send('POST', '/api/sign-up', { fullName: ' ', email: 'nope', phone: '12', password: 'short', confirmPassword: 'other' });
    assert.deepEqual(Object.keys(wrong.body.fields).sort(), ['confirmPassword', 'email', 'fullName', 'password', 'phone']);
    for (const field of ['fullName', 'email', 'phone', 'password', 'confirmPassword']) {
      const without = { ...OWNER, [field]: undefined };
      assert.ok((await app.send('POST', '/api/sign-up', without)).body.fields[field], field);
    }
    for (const password of ['short', 'password123', 'aaaaaaaaaaaa', 'my-owner-secret']) {
      const person = { ...OWNER, password, confirmPassword: password };
      assert.ok((await app.send('POST', '/api/sign-up', person)).body.fields.password, password);
    }
    assert.equal(app.mails.length, 0);
  });

  it('creates the account only after the codes from the email and the SMS', async () => {
    const started = await app.send('POST', '/api/sign-up', OWNER);
    assert.equal(started.status, 202);
    assert.equal(app.mails.at(-1).to, OWNER.email);
    assert.doesNotMatch(started.bytes.toString(), new RegExp(app.lastCode()));
    assert.equal((await app.send('POST', '/api/login', LOGIN)).status, 401);

    const { challenge } = started.body;
    const wrongCode = app.lastCode() === '000000' ? '000001' : '000000';
    assert.ok((await app.send('POST', '/api/sign-up/confirm', { challenge, code: wrongCode })).body.fields.code);
    const emailed = await app.send('POST', '/api/sign-up/confirm', { challenge, code: app.lastCode() });
    assert.deepEqual([emailed.status, emailed.body.step, emailed.headers.get('set-cookie')], [202, 'sms', null]);
    assert.equal((await app.send('POST', '/api/login', LOGIN)).status, 401, 'no account after the email code alone');
    const created = await app.send('POST', '/api/sign-up/phone', { challenge: emailed.body.challenge, code: app.lastSmsCode() });
    assert.equal(created.status, 201);
    assert.match(created.body.recoveryCode, /^([A-Z2-9]{5}-){3}[A-Z2-9]{5}$/);
    assert.equal((await app.send('POST', '/api/sign-up/confirm', { challenge, code: app.lastCode() })).status, 400, 'a code works once');
  });

  it('refuses an email or phone number that is taken, however it is typed', async () => {
    // The answer does not tell that an address is taken: its owner gets an email instead.
    const email = await app.send('POST', '/api/sign-up', { ...OWNER, email: 'Owner@Example.com', phone: '+919800000009' });
    assert.equal(email.status, 202);
    assert.equal(app.mails.at(-1).subject, 'You already have a GST Invoicing account');
    // A taken number is told only to someone who has proved an email address.
    for (const [index, phone] of ['9876543210', '098765 43210', '+91 98765-43210', '0091 9876543210'].entries()) {
      const started = await app.send('POST', '/api/sign-up', { ...OWNER, email: `x${index}@example.com`, phone });
      assert.equal(started.status, 202, phone);
      const taken = await app.send('POST', '/api/sign-up/confirm', { challenge: started.body.challenge, code: app.lastCode() });
      assert.ok(taken.body.fields?.phone, phone);
    }
  });

  it('stores the name, one spelling of the phone number and only a hash of the password', async () => {
    const row = await app.accounts.db.get('SELECT full_name, phone, email, password_hash FROM users WHERE email = ?', [OWNER.email]);
    assert.deepEqual([row.full_name, row.phone, row.email], [OWNER.fullName, '+919876543210', OWNER.email]);
    assert.match(row.password_hash, /^scrypt:/);
  });

  it('lets only one of two people have the same email or phone number', async () => {
    for (const [one, two] of [
      [person('same@example.com', '+919800000003'), person('same@example.com', '+919800000004')],
      [person('a@example.com', '+919800000005'), person('b@example.com', '+919800000005')],
    ]) {
      const first = await app.send('POST', '/api/sign-up', one);
      const firstCode = app.lastCode();
      const second = await app.send('POST', '/api/sign-up', two);
      const secondCode = app.lastCode();
      const confirm = (started, code) => app.confirmSignUp(started.body.challenge, code);
      const results = [(await confirm(first, firstCode)).status, (await confirm(second, secondCode)).status];
      assert.equal(results.filter((status) => status === 201).length, 1, `${one.phone} ${two.phone}`);
    }
  });

  it('signs in with the email or the phone number, and sends the code to the email both times', async () => {
    for (const login of ['owner@example.com', 'OWNER@example.com', '+919876543210', '9876543210', '098765 43210']) {
      await app.send('POST', '/api/logout');
      app.signOutLocally();
      const first = await app.send('POST', '/api/login', { ...LOGIN, login });
      assert.equal(first.status, 202, login);
      assert.equal(app.mails.at(-1).to, OWNER.email, login);
      assert.equal(first.headers.get('set-cookie'), null);
      assert.equal((await app.send('GET', '/api/items')).status, 401);
      assert.equal((await app.send('POST', '/api/login/verify', { challenge: first.body.challenge, code: app.lastCode() })).status, 200);
    }
  });

  it('does not accept a username, and says the same for any unknown login', async () => {
    await app.accounts.db.run("UPDATE users SET username = 'oldname' WHERE email = ?", [OWNER.email]);
    const answers = [];
    for (const login of ['oldname', 'nobody@example.com', '+919800000000']) {
      const response = await app.send('POST', '/api/login', { ...LOGIN, login });
      answers.push([response.status, response.body.message]);
    }
    assert.equal(new Set(answers.map(String)).size, 1);
    assert.equal(answers[0][0], 401);
  });

  it('keeps the login after the browser closes only when asked', async () => {
    const normal = await app.login(LOGIN);
    assert.doesNotMatch(normal.headers.get('set-cookie'), /Max-Age/);
    const kept = await app.login({ ...LOGIN, remember: true });
    assert.match(kept.headers.get('set-cookie'), /Max-Age=2592000/);
  });

  it('gives every account its own book', async () => {
    await app.send('POST', '/api/customers', { name: 'Only for owner', stateCode: '27' });
    await app.signUp(person('second@example.com', '+919800000002', 'another long one'));
    assert.deepEqual((await app.send('GET', '/api/customers')).body, []);
    await app.login(LOGIN);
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
    assert.equal((await app.send('POST', '/api/login', LOGIN)).status, 202);
  });

  it('does not make the lock longer when someone keeps trying', async () => {
    for (let i = 0; i < 5; i += 1) await app.send('POST', '/api/login', wrong);
    time += 300_000;
    assert.equal((await app.send('POST', '/api/login', wrong)).body.retryAfterSeconds, 300);
  });

  it('starts counting again after a correct password', async () => {
    for (let i = 0; i < 4; i += 1) await app.send('POST', '/api/login', wrong);
    assert.equal((await app.send('POST', '/api/login', LOGIN)).status, 202);
    assert.match((await app.send('POST', '/api/login', wrong)).body.message, /4 attempts left/);
  });

  it('counts email and phone together, but does not lock other accounts', async () => {
    await app.signUp(person('second@example.com', '+919800000002', 'another long one'));
    for (let i = 0; i < 3; i += 1) await app.send('POST', '/api/login', wrong);
    for (let i = 0; i < 2; i += 1) await app.send('POST', '/api/login', { ...wrong, login: OWNER.phone });
    assert.equal((await app.send('POST', '/api/login', LOGIN)).status, 429);
    assert.equal((await app.send('POST', '/api/login', { login: 'second@example.com', password: 'another long one' })).status, 202);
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

  it('stop working after 5 minutes', async () => {
    time += 300_000;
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
    assert.equal((await confirm(app.lastCode())).status, 202);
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

describe('An account from before emails were needed', () => {
  let app;
  before(async () => {
    app = await startApp();
    await app.signUp(OWNER);
    await app.accounts.db.run('UPDATE users SET email = NULL, email_verified_at = NULL');
  });
  after(() => app.stop());

  it('must confirm an address before it can open its book', async () => {
    assert.equal((await app.send('GET', '/api/invoices')).status, 403);
    assert.equal((await app.send('GET', '/api/backup')).status, 403);
    // The account has no address on file, so the password alone cannot choose one.
    const without = await app.send('POST', '/api/email', { email: OWNER.email, currentPassword: OWNER.password });
    assert.ok(without.body.fields.recoveryCode);
    const code = await app.accounts.setNewRecoveryCode((await app.accounts.db.get('SELECT id FROM users')).id);
    const started = await app.send('POST', '/api/email', { email: OWNER.email, currentPassword: OWNER.password, recoveryCode: code });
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

describe('Name and phone number of an account', () => {
  let app;
  beforeEach(async () => {
    app = await startApp();
  });
  afterEach(() => app.stop());

  it('asks an older account for a name, keeps its data and never calls its saved number proved', async () => {
    await app.signUp(OWNER);
    assert.equal((await app.send('POST', '/api/customers', { name: 'Kept Ltd', stateCode: '27' })).status, 201);
    await app.accounts.db.run('UPDATE users SET full_name = NULL, phone_verified_at = NULL, phone_verified_by = NULL');
    assert.equal((await app.login(LOGIN)).status, 200);
    const session = (await app.send('GET', '/api/session')).body;
    assert.deepEqual([session.profileComplete, session.phoneVerified], [false, false]);
    assert.equal((await app.send('GET', '/api/customers')).status, 403);
    assert.equal((await app.send('POST', '/api/profile', { fullName: 'Old Owner' })).status, 204);
    assert.equal((await app.send('GET', '/api/customers')).body[0].name, 'Kept Ltd');
  });

  it('never changes a phone number through the profile', async () => {
    await app.signUp(OWNER);
    assert.equal((await app.send('POST', '/api/profile', { fullName: 'Owner', phone: '+919800000007' })).status, 204);
    assert.equal((await app.send('GET', '/api/session')).body.phone, OWNER.phone);
  });
});

describe('Devices and account', () => {
  it('lists devices and signs the others out', async () => {
    const app = await startApp();
    await app.signUp(OWNER);
    // A second device: it has no cookie of the first one.
    app.signOutLocally();
    await app.login(LOGIN, { 'User-Agent': 'Phone' });
    const { body: devices } = await app.send('GET', '/api/sessions');
    assert.deepEqual([devices.length, devices[0].current, devices[0].userAgent], [2, true, 'Phone']);
    assert.equal((await app.send('POST', '/api/sessions/end-others')).body.ended, 1);
    await app.stop();
  });

  it('deletes the account and its files only with the password', async () => {
    const app = await startReadyApp();
    const { dataDir } = await app.accounts.book(1);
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
    await app.accounts.db.run('UPDATE users SET password_hash = ?', [old]);
    for (let i = 0; i < 2; i += 1) assert.equal((await app.login(LOGIN)).status, 200);
    assert.match((await app.accounts.db.get('SELECT password_hash FROM users')).password_hash, /^scrypt:32768:8:3:/);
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
  const recover = (recoveryCode) => app.send('POST', '/api/recover', { login: OWNER.email, recoveryCode, newPassword: 'a brand new password' });

  it('refuses a wrong code', async () => assert.equal((await recover('AAAAA-AAAAA-AAAAA-AAAAA')).status, 401));

  it('sets a new password, ends a lock and gives a new code, which replaces the old one', async () => {
    for (let i = 0; i < 5; i += 1) await app.send('POST', '/api/login', { ...LOGIN, password: 'wrong' });
    assert.equal((await app.send('POST', '/api/login', LOGIN)).status, 429);
    const response = await recover(code.toLowerCase().replaceAll('-', ' '));
    assert.equal(response.status, 200);
    assert.notEqual(response.body.recoveryCode, code);
    assert.equal((await app.send('POST', '/api/login', LOGIN)).status, 401);
    assert.equal((await app.send('POST', '/api/login', { login: OWNER.email, password: 'a brand new password' })).status, 202);
    assert.equal((await recover(code)).status, 401);
  });

  it('gives a new code in Settings only with the current password', async () => {
    assert.equal((await app.send('GET', '/api/items')).status, 401, 'a recovery code does not sign in');
    await app.login({ login: OWNER.email, password: 'a brand new password' });
    assert.ok((await app.send('POST', '/api/recovery-code', { currentPassword: 'x' })).body.fields.currentPassword);
    assert.equal((await app.send('POST', '/api/recovery-code', { currentPassword: 'a brand new password' })).status, 200);
  });
});

it('moves the login and invoices of version 1.0 to an account, once', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'gst-test-'));
  const password = 'a password from before';
  const salt = randomBytes(16);
  const old = await Store.open(dir);
  await loadSampleData(old.db, '2026-12-25');
  await old.db.exec('CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT, password_hash TEXT); CREATE TABLE sessions (id INTEGER)');
  await old.db.run('INSERT INTO users VALUES (1, ?, ?)', ['Nikhil', `${salt.toString('hex')}:${scryptSync(password, salt, 64).toString('hex')}`]);
  // Undo what later versions added.
  await old.db.exec('DROP TABLE quotation_lines; DROP TABLE quotations; DROP TABLE activity');
  for (const table of ['request_receipts', 'skipped_numbers', 'recovery_series', 'maintenance', 'data_generation']) await old.db.exec(`DROP TABLE ${table}`);
  for (const { name } of await old.db.all("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'guard_%'"))
    await old.db.exec(`DROP TRIGGER ${name}`);
  await old.db.exec('ALTER TABLE business DROP COLUMN quotation_prefix; ALTER TABLE business DROP COLUMN locked_until');
  await old.db.exec('DROP VIEW invoice_balances');
  for (const table of ['rate_confirmations', 'refunds', 'debit_note_lines', 'debit_notes', 'invoice_revisions', 'images']) await old.db.exec(`DROP TABLE ${table}`);
  for (const [table, columns] of Object.entries({
    customers: ['supply_location'],
    business: ['debit_note_prefix', 'declaration', 'signature', 'signature_type'],
    items: ['description', 'supply_class'],
    invoices: ['revision', 'discount_type', 'discount_value', 'reverse_charge'],
    invoice_lines: ['supply_class', 'invoice_discount', 'rule_id', 'catalogue_version', 'rate_basis', 'confirm_reason'],
    payments: ['voided_at', 'void_reason'],
    credit_notes: ['kind'],
  })) {
    for (const column of columns) await old.db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
  }
  // Upgrading replaces this view; it only has to exist.
  await old.db.exec('CREATE VIEW invoice_balances AS SELECT 1 AS invoice_id');
  // Files of version 1.0 had no version table.
  await old.db.exec('DROP TABLE _schema_version; PRAGMA user_version = 1');
  const count = (await old.db.get('SELECT COUNT(*) AS n FROM invoices')).n;
  await old.close();

  for (let start = 0; start < 2; start += 1) {
    const accounts = await Accounts.open(dir);
    const userId = await accounts.checkLogin({ login: 'nikhil', password });
    assert.equal((await (await accounts.book(userId)).db.get('SELECT COUNT(*) AS n FROM invoices')).n, count);
    await accounts.close();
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
    assert.equal((await app.invoice(app.local, [line()])).body.number, 'INV/26-27/0003', '0002 was already given out, so it is not used again');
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
