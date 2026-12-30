// A copy on someone's own computer, set up from the README alone: no SMS service, no email service.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { getWhenReady, api } from '../client/src/api.js';
import { Accounts } from '../server/accounts.js';
import { nodeProblem } from '../server/checkNode.js';
import { loadConfig } from '../server/config.js';
import { hashPassword } from '../server/passwords.js';
import { monthlySummary } from '../server/services/summary.js';
import { noSms } from '../server/sms.js';
import { prepareSample, SAMPLE_EMAIL, sampleEnvironment } from '../scripts/sample.js';
import { addMonths } from '../shared/dates.js';
import { OWNER, startApp, TODAY } from './helpers.js';

const SERVERS = [{ NODE_ENV: 'production' }, { TRUST_PROXY: 'true' }, { RENDER: 'true', DATA_DIR: '/var/data/x' }, { VERCEL: '1' }, { KUBERNETES_SERVICE_HOST: '1' }];

describe('Settings of a local copy', () => {
  it('explains which version of Node.js is needed, instead of crashing', () => {
    for (const version of ['v18.20.0', 'v22.9.0', 'v22.13.1']) assert.match(nodeProblem(version), /needs Node\.js 22\.14 or newer/, version);
    for (const version of ['v22.14.0', 'v22.24.0', 'v24.1.0', process.version]) assert.equal(nodeProblem(version), '', version);
  });

  it('requires a phone code only when SMS is configured', () => {
    assert.equal(loadConfig({}).requirePhone, false);
    assert.equal(loadConfig({ SMS_PROVIDER: 'fast2sms' }).requirePhone, true);
    for (const env of SERVERS) {
      assert.equal(loadConfig(env).requirePhone, false, JSON.stringify(env));
      assert.equal(loadConfig({ ...env, SMS_PROVIDER: 'fast2sms' }).requirePhone, true, JSON.stringify(env));
    }
  });

  it('listens to this computer only, and to every address on a server or in a container', () => {
    assert.equal(loadConfig({}).host, '127.0.0.1');
    assert.equal(loadConfig({ LISTEN_HOST: '0.0.0.0' }).host, '0.0.0.0');
    for (const env of SERVERS) assert.equal(loadConfig(env).host, undefined, JSON.stringify(env));
  });
});

describe('Signing up without an SMS service', () => {
  let app;
  beforeEach(async () => {
    app = await startApp({ sms: noSms, requirePhone: false });
  });
  afterEach(() => app.stop());
  const start = (person = {}) => app.send('POST', '/api/sign-up', { ...OWNER, ...person });
  const confirm = (challenge, code) => app.send('POST', '/api/sign-up/confirm', { challenge, code });

  it('makes the account after the email code and keeps the number as unverified', async () => {
    assert.deepEqual(((s) => [s.phoneStep, s.sendsSms])((await app.send('GET', '/api/session')).body), [false, false]);
    const started = await start();
    assert.equal(started.status, 202);
    const done = await confirm(started.body.challenge, app.lastCode());
    assert.equal(done.status, 201);
    assert.match(done.body.recoveryCode, /\S/);
    const session = (await app.send('GET', '/api/session')).body;
    assert.deepEqual([session.emailVerified, session.phoneVerified, session.phone], [true, false, OWNER.phone]);
    assert.equal((await app.send('GET', '/api/invoices')).status, 200);

    app.signOutLocally();
    assert.equal((await app.send('POST', '/api/login', { login: OWNER.phone, password: OWNER.password })).status, 401, 'an unproved number is no login');
    assert.equal((await app.login({ login: OWNER.email, password: OWNER.password })).status, 200);
  });

  it('still needs the right email code', async () => {
    const started = await start();
    const code = app.lastCode();
    const wrong = await confirm(started.body.challenge, code === '000000' ? '000001' : '000000');
    assert.equal(wrong.status, 400);
    assert.equal(await app.accounts.any(), false);
    assert.equal((await confirm(started.body.challenge, code)).status, 201);
    assert.notEqual((await confirm(started.body.challenge, code)).status, 201, 'a code works once');
  });

  it('does not give one phone number or email address to two accounts', async () => {
    await confirm((await start()).body.challenge, app.lastCode());
    app.signOutLocally();
    const samePhone = await start({ email: 'second@example.com' });
    assert.deepEqual([samePhone.status, Object.keys(samePhone.body.fields)], [400, ['phone']]);
    const sameEmail = await start({ phone: '+919876543299' });
    assert.equal(sameEmail.status, 202, 'the answer does not say that the address is taken');
    assert.match(app.mails.at(-1).text, /It already has one/);
  });

  it('is refused where a phone number must be proved', async () => {
    const strict = await startApp({ sms: noSms });
    try {
      const session = (await strict.send('GET', '/api/session')).body;
      assert.deepEqual([session.phoneStep, session.sendsSms], [true, false]);
      assert.equal((await strict.send('POST', '/api/sign-up', OWNER)).status, 503);
      assert.equal(strict.mails.length, 0);
    } finally {
      await strict.stop();
    }
  });
});

describe('The sample business', () => {
  let dir;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'gst-sample-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const open = async (work) => {
    const accounts = await Accounts.open(dir);
    try {
      return await work(accounts);
    } finally {
      await accounts.close();
    }
  };

  it('does not run on a server and takes no setting that could reach real records or people', () => {
    for (const env of [{ NODE_ENV: 'production' }, { RENDER: 'true' }, { VERCEL: '1' }]) assert.throws(() => sampleEnvironment(env), /only for your own computer/);
    const env = sampleEnvironment({
      PATH: '/bin', PORT: '3001', DATA_DIR: '/real', DB_DRIVER: 'turso', TURSO_DATABASE_URL: 'x', RESEND_API_KEY: 'x', SMTP_HOST: 'x', SMS_PROVIDER: 'fast2sms',
      FAST2SMS_API_KEY: 'x', RECOVERY_KEY: 'x', ADMIN_EMAIL: 'x', TRUST_PROXY: 'true', SAMPLE_DIR: '/sample',
    });
    assert.deepEqual(env, { PATH: '/bin', PORT: '3001', SAMPLE_DIR: '/sample', DATA_DIR: '/sample', ALLOW_SIGN_UP: 'false' });
  });

  it('has a full month of invoices whose summary adds up, and is loaded only once', async () => {
    const first = await prepareSample(dir, TODAY);
    const read = () =>
      open(async (accounts) => {
        const user = await accounts.find(SAMPLE_EMAIL);
        const { db } = await accounts.book(user.id);
        return { count: (await db.get('SELECT COUNT(*) AS n FROM invoices')).n, summary: await monthlySummary(db, addMonths(TODAY.slice(0, 7), -1)) };
      });
    const { count, summary } = await read();
    assert.ok(summary.totals.invoices.count >= 20);
    assert.equal(summary.totals.creditNotes.count, 3);
    assert.ok(summary.totals.net.igst > 0 && summary.totals.net.cgst > 0);
    assert.equal(summary.reconciled, true);

    const second = await prepareSample(dir, TODAY);
    assert.notEqual(second.password, first.password);
    assert.equal((await read()).count, count);
    await open((accounts) => accounts.checkLogin({ login: SAMPLE_EMAIL, password: second.password }));
  });

  it('is never put into a folder with other accounts', async () => {
    await open(async (accounts) => accounts.create({ username: 'real', email: 'real@example.com', passwordHash: await hashPassword('a real password here') }));
    await assert.rejects(prepareSample(dir, TODAY), /holds other accounts/);
    await open(async (accounts) => assert.equal(await accounts.find(SAMPLE_EMAIL), undefined));
  });
});

describe('A server that is still starting', () => {
  const real = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = real;
  });
  const hostPage = () => new Response('<html>Application loading</html>', { status: 503, headers: { 'content-type': 'text/html' } });

  it('is waited for when something is read', async () => {
    let calls = 0;
    let told = 0;
    globalThis.fetch = async () => ((calls += 1) < 2 ? hostPage() : Response.json({ ok: true }));
    assert.deepEqual(await getWhenReady('/session', () => (told += 1)), { ok: true });
    assert.deepEqual([calls, told], [2, 1]);
  });

  it('is not sent a save a second time', async () => {
    let calls = 0;
    globalThis.fetch = async () => ((calls += 1), hostPage());
    await assert.rejects(api.post('/invoices', {}, 'k'.repeat(16)), /server is starting/);
    assert.equal(calls, 1);
  });

  it('is told apart from an answer of the app itself', async () => {
    globalThis.fetch = async () => Response.json({ message: 'No SMS here.' }, { status: 503 });
    await assert.rejects(getWhenReady('/x', () => assert.fail('not starting')), /No SMS here/);
  });
});
