// The public demo: mock SMS on a hosted server, real email codes, and data of its own.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, afterEach, describe, it } from 'node:test';
import { loadConfig, ROOT } from '../server/config.js';
import { claimDataDir, DEMO_MARKER } from '../server/demo.js';
import { createSms } from '../server/sms.js';
import { OWNER, startApp } from './helpers.js';

const hosted = {
  RENDER: 'true',
  NODE_ENV: 'production',
  TRUST_PROXY: 'true',
  APP_URL: 'https://demo.example.vercel.app',
  RESEND_API_KEY: 're_test',
  DEMO_MODE: 'true',
  SMS_PROVIDER: 'mock',
};
// As Vercel and Render pass a visitor's request on.
const PUBLIC = { 'X-Forwarded-For': '203.0.113.9', Origin: 'https://demo.example.vercel.app' };

describe('Demo mode settings', () => {
  it('starts on a hosted server without a disk or Fast2SMS, in its own folder', () => {
    const config = loadConfig(hosted);
    assert.equal(config.demoMode, true);
    assert.equal(config.dataDir, path.resolve(ROOT, 'data-demo'));
    assert.equal(config.localTestCode, false, 'no fixed email code');
    assert.deepEqual(createSms(config.sms).delivery, 'demo');
    assert.equal(loadConfig({ ...hosted, DATA_DIR: '/var/data/gst-invoicing' }).dataDir, config.dataDir, 'DATA_DIR is ignored');
  });

  it('refuses mock SMS on hosting without DEMO_MODE', () => {
    for (const DEMO_MODE of [undefined, 'false', '1', 'TRUE']) {
      const env = { ...hosted, DEMO_MODE, DATA_DIR: '/var/data/gst-invoicing' };
      assert.throws(() => loadConfig(env), /SMS_PROVIDER=mock/, String(DEMO_MODE));
    }
  });

  it('leaves LOCAL_TEST_MODE blocked on hosting, with or without the demo', () => {
    const local = { LOCAL_TEST_MODE: 'true', NODE_ENV: 'development' };
    assert.throws(() => loadConfig({ ...hosted, ...local }), /LOCAL_TEST_MODE/);
    assert.throws(() => loadConfig({ ...hosted, ...local, DEMO_MODE: undefined, DATA_DIR: '/var/data/x' }), /LOCAL_TEST_MODE/);
    assert.throws(() => loadConfig({ DEMO_MODE: 'true', SMS_PROVIDER: 'mock', ...local }), /DEMO_MODE/);
  });

  it('refuses to mix with real services or real data', () => {
    for (const env of [
      { SMS_PROVIDER: 'fast2sms' },
      { SMS_PROVIDER: undefined },
      { FAST2SMS_API_KEY: 'k' },
      { FAST2SMS_OTP_ID: 't' },
      { TURSO_DATABASE_URL: 'libsql://example.invalid' },
      { DEMO_DATA_DIR: 'data' },
      { DEMO_DATA_DIR: 'data/demo' },
      { DEMO_DATA_DIR: 'data-dev' },
      { DEMO_DATA_DIR: '/var/data/gst-invoicing', DATA_DIR: '/var/data/gst-invoicing' },
    ]) {
      assert.throws(() => loadConfig({ ...hosted, ...env }), /DEMO/, JSON.stringify(env));
    }
  });

  it('leaves Fast2SMS as it was', () => {
    const config = loadConfig({ SMS_PROVIDER: 'fast2sms', FAST2SMS_API_KEY: 'k', FAST2SMS_OTP_ID: 't' });
    assert.equal(config.demoMode, false);
    assert.equal(config.dataDir, path.resolve(ROOT, 'data'));
    const sms = createSms(config.sms);
    assert.deepEqual([sms.name, sms.delivery, sms.demo], ['fast2sms', 'sms', undefined]);
    assert.equal(createSms({ provider: 'mock' }).delivery, 'development', 'the local mock is unchanged');
  });
});

describe('Demo data stays apart', () => {
  const base = mkdtempSync(path.join(tmpdir(), 'gst-demo-'));
  after(() => rmSync(base, { recursive: true, force: true }));

  it('marks a new folder, and only the demo opens it again', () => {
    const dir = path.join(base, 'new');
    claimDataDir(dir, true);
    claimDataDir(dir, true);
    assert.ok(existsSync(path.join(dir, DEMO_MARKER)));
    assert.throws(() => claimDataDir(dir, false), /demo data/);
  });

  it('does not touch a folder that holds other data', () => {
    const dir = path.join(base, 'real');
    mkdirSync(dir);
    writeFileSync(path.join(dir, 'accounts.db'), 'real');
    assert.throws(() => claimDataDir(dir, true), /not empty/);
    assert.deepEqual(readdirSync(dir), ['accounts.db']);
    assert.equal(readFileSync(path.join(dir, 'accounts.db'), 'utf8'), 'real');
    claimDataDir(dir, false);
  });
});

describe('Using the public demo', () => {
  let app;
  afterEach(() => app.stop());
  const start = async () => (app = await startApp({ sms: createSms({ provider: 'mock', demo: true }), trustProxy: 1, appUrl: PUBLIC.Origin }));
  const send = (method, url, body) => app.send(method, url, body, PUBLIC);
  const toPhoneStep = async (who = OWNER) => {
    const started = await send('POST', '/api/sign-up', who);
    assert.equal(started.status, 202, started.body?.message);
    assert.equal(started.body.delivery === 'development', false);
    const code = app.lastCode();
    assert.match(code, /^\d{6}$/);
    assert.equal(app.mails.at(-1).to, who.email, 'the email code really is sent');
    return { code, response: await send('POST', '/api/sign-up/confirm', { challenge: started.body.challenge, code }) };
  };

  it('tells the screens', async () => {
    await start();
    assert.equal((await send('GET', '/api/session')).body.demoMode, true);
  });

  it('accepts no fixed email code', async () => {
    await start();
    const { body } = await send('POST', '/api/sign-up', OWNER);
    const wrong = app.lastCode() === '123456' ? '654321' : '123456';
    assert.equal((await send('POST', '/api/sign-up/confirm', { challenge: body.challenge, code: wrong })).status, 400);
  });

  it('signs up with 123456 for the phone, then signs in by phone with an emailed code', async () => {
    await start();
    const { response } = await toPhoneStep();
    assert.equal(response.body.delivery, 'demo');
    const phone = (code) => send('POST', '/api/sign-up/phone', { challenge: response.body.challenge, code });
    assert.equal((await phone('000000')).status, 400);
    assert.equal((await phone('123456')).status, 201);
    await send('POST', '/api/logout');
    app.signOutLocally();
    const first = await send('POST', '/api/login', { login: OWNER.phone, password: OWNER.password });
    assert.equal(first.status, 202);
    const verify = await send('POST', '/api/login/verify', { challenge: first.body.challenge, code: app.lastCode() });
    assert.equal(verify.status, 200);
  });

  it('changes a phone number with 123456', async () => {
    await start();
    const { response } = await toPhoneStep();
    await send('POST', '/api/sign-up/phone', { challenge: response.body.challenge, code: '123456' });
    const change = await send('POST', '/api/phone', { phone: '9800000007', currentPassword: OWNER.password });
    assert.equal(change.body.delivery, 'demo');
    assert.equal((await send('POST', '/api/phone/verify', { challenge: change.body.challenge, code: '123456' })).status, 204);
  });

  it('keeps the limit on wrong codes', async () => {
    await start();
    const { response } = await toPhoneStep();
    const phone = (code) => send('POST', '/api/sign-up/phone', { challenge: response.body.challenge, code });
    for (let i = 0; i < 5; i += 1) await phone('000000');
    assert.notEqual((await phone('123456')).status, 201);
    assert.equal(await app.accounts.any(), false);
  });

  it('keeps a limit on SMS codes for one connection', async () => {
    await start();
    const notices = [];
    // 30 emails an hour from one connection is the lower limit, so the clock moves on between halves.
    let time = app.clock.now();
    app.clock.now = () => time;
    for (let i = 0; i < 61; i += 1) {
      if (i && i % 29 === 0) await app.accounts.db.run("DELETE FROM attempts WHERE key LIKE 'mail-from:%'");
      const { response } = await toPhoneStep({ ...OWNER, email: `r${i}@example.com`, phone: `98000001${String(i).padStart(2, '0')}` });
      notices.push(response.body.notice);
    }
    assert.equal(notices.slice(0, 60).filter(Boolean).length, 0);
    assert.match(notices[60], /Too many SMS codes from this connection/);
  });
});
