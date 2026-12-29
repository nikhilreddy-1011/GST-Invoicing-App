// The public demo: mock SMS on a hosted server, real email codes, and data of its own.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, afterEach, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { Accounts } from '../server/accounts.js';
import { loadConfig, ROOT } from '../server/config.js';
import { claimDataDir, DEMO_MARKER } from '../server/demo.js';
import { createSms } from '../server/sms.js';
import { OWNER, startApp } from './helpers.js';
import { database, fakeCloud, TOKEN_KEY } from './pool-helpers.js';

const hosted = {
  RENDER: 'true',
  NODE_ENV: 'production',
  TRUST_PROXY: 'true',
  APP_URL: 'https://demo.example.vercel.app',
  RESEND_API_KEY: 're_test',
  DEMO_MODE: 'true',
};
/** What a working Turso service already has set. */
const turso = {
  DB_DRIVER: 'turso',
  TURSO_DATABASE_URL: database('central').url,
  TURSO_AUTH_TOKEN: database('central').token,
  TURSO_TOKEN_KEY: TOKEN_KEY,
  TURSO_JOURNAL_URL: database('journal').url,
  TURSO_JOURNAL_TOKEN: database('journal').token,
  RECOVERY_KEY: Buffer.alloc(32, 7).toString('base64'),
  RECOVERY_EMAIL: 'owner@example.com',
  SMS_PROVIDER: 'fast2sms',
  FAST2SMS_API_KEY: 'k',
  FAST2SMS_OTP_ID: 't',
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
      const env = { ...hosted, SMS_PROVIDER: 'mock', DEMO_MODE, DATA_DIR: '/var/data/gst-invoicing' };
      assert.throws(() => loadConfig(env), /SMS_PROVIDER=mock/, String(DEMO_MODE));
    }
  });

  it('leaves LOCAL_TEST_MODE blocked on hosting, with or without the demo', () => {
    const local = { LOCAL_TEST_MODE: 'true', NODE_ENV: 'development' };
    assert.throws(() => loadConfig({ ...hosted, ...local }), /LOCAL_TEST_MODE/);
    assert.throws(() => loadConfig({ ...hosted, ...local, DEMO_MODE: undefined, DATA_DIR: '/var/data/x' }), /LOCAL_TEST_MODE/);
    assert.throws(() => loadConfig({ DEMO_MODE: 'true', SMS_PROVIDER: 'mock', ...local }), /DEMO_MODE/);
  });

  it('starts over a Turso and Fast2SMS setup, and reads none of it', () => {
    for (const env of [turso, { DB_DRIVER: 'turso' }, { DB_DRIVER: 'postgres' }, { SMS_PROVIDER: 'other' }, { RECOVERY_KEY: 'short' }, { ADMIN_EMAIL: 'a@example.com' }]) {
      const config = loadConfig({ ...hosted, ...env });
      assert.deepEqual([config.turso, config.recovery, config.admin], [null, null, null], JSON.stringify(env));
      assert.deepEqual(config.sms, { provider: 'mock', apiKey: null, otpId: null, demo: true });
      assert.equal(config.dataDir, path.resolve(ROOT, 'data-demo'));
    }
  });

  it('gives the Turso setup back when the demo is switched off', () => {
    for (const DEMO_MODE of [undefined, 'false']) {
      const config = loadConfig({ ...hosted, ...turso, DEMO_MODE });
      assert.equal(config.demoMode, false);
      assert.equal(config.turso.url, turso.TURSO_DATABASE_URL);
      assert.equal(config.turso.journal.url, turso.TURSO_JOURNAL_URL);
      assert.equal(config.recovery.email, turso.RECOVERY_EMAIL);
      assert.equal(config.sms.provider, 'fast2sms');
    }
  });

  it('refuses a folder that is, holds or sits inside real data', () => {
    for (const env of [
      { DEMO_DATA_DIR: 'data' },
      { DEMO_DATA_DIR: 'data/demo' },
      { DEMO_DATA_DIR: 'data-dev' },
      { DEMO_DATA_DIR: '.' },
      { DEMO_DATA_DIR: '..' },
      { DEMO_DATA_DIR: '/var/data/gst-invoicing', DATA_DIR: '/var/data/gst-invoicing' },
      { DEMO_DATA_DIR: '/var/data', DATA_DIR: '/var/data/gst-invoicing' },
    ]) {
      assert.throws(() => loadConfig({ ...hosted, ...env }), /DEMO_DATA_DIR/, JSON.stringify(env));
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

describe('The demo and Turso', () => {
  const base = mkdtempSync(path.join(tmpdir(), 'gst-demo-turso-'));
  const cloud = fakeCloud();
  after(() => {
    cloud.cleanUp();
    rmSync(base, { recursive: true, force: true });
  });

  /** A stand-in for Turso that only counts who knocks. */
  async function listener() {
    const seen = { count: 0 };
    const server = createServer((socket) => {
      seen.count += 1;
      socket.destroy();
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { seen, server, url: `https://127.0.0.1:${server.address().port}` };
  }

  /** The real server in its own process, with only the variables given here. */
  function serve(env) {
    const system = Object.fromEntries(['PATH', 'Path', 'SystemRoot', 'TEMP', 'TMP'].flatMap((name) => (process.env[name] ? [[name, process.env[name]]] : [])));
    const child = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], { cwd: ROOT, env: { ...system, ...env } });
    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (output += chunk));
    const exited = new Promise((resolve) => child.once('exit', resolve));
    const until = async (done) => {
      for (let i = 0; i < 300; i += 1) {
        const found = done(output);
        if (found) return found;
        if (child.exitCode !== null) break;
        await sleep(50);
      }
      return done(output) || assert.fail(`The server did not get there:\n${output}`);
    };
    const stop = async () => {
      child.kill();
      await exited;
    };
    return { until, stop };
  }

  const service = (url) => ({ ...hosted, ...turso, TURSO_DATABASE_URL: url, TURSO_JOURNAL_URL: url, PORT: '0' });

  it('the real server starts in demo mode and never knocks at Turso', async () => {
    const { seen, server, url } = await listener();
    const running = serve({ ...service(url), DEMO_DATA_DIR: path.join(base, 'demo') });
    try {
      const port = await running.until((text) => /running at http:\/\/localhost:(\d+)/.exec(text)?.[1]);
      assert.equal((await fetch(`http://127.0.0.1:${port}/api/health`)).status, 200);
      assert.equal((await (await fetch(`http://127.0.0.1:${port}/api/session`)).json()).demoMode, true);
      assert.equal(seen.count, 0);
    } finally {
      await running.stop();
      server.close();
    }
  });

  it('the same settings without DEMO_MODE do connect to Turso', async () => {
    const { seen, server, url } = await listener();
    const running = serve({ ...service(url), DEMO_MODE: 'false', DATA_DIR: path.join(base, 'normal') });
    try {
      await running.until(() => seen.count > 0);
    } finally {
      await running.stop();
      server.close();
    }
  });

  it('keeps the Turso accounts as they were, and finds them again afterwards', async () => {
    const open = (config) =>
      Accounts.open(config.dataDir, { turso: config.turso && { ...config.turso, journal: null, connect: cloud.connect }, recovery: null });
    const env = { ...hosted, ...turso, DATA_DIR: path.join(base, 'cloud-files') };
    const real = loadConfig({ ...env, DEMO_MODE: undefined });

    let accounts = await open(real);
    await accounts.db.run("INSERT INTO users (username, email, password_hash) VALUES ('real', 'real@example.com', 'x')");
    await accounts.close();
    const central = path.join(cloud.dir, 'central.db');
    const before = readFileSync(central);
    const connections = cloud.opened.length;

    accounts = await open(loadConfig({ ...env, DEMO_DATA_DIR: path.join(base, 'demo-data') }));
    assert.equal(await accounts.any(), false, 'the demo starts empty');
    await accounts.db.run("INSERT INTO users (username, email, password_hash) VALUES ('visitor', 'v@example.com', 'x')");
    await accounts.close();
    assert.equal(cloud.opened.length, connections, 'no connection in demo mode');
    assert.ok(readFileSync(central).equals(before), 'the Turso file is byte for byte the same');

    accounts = await open(real);
    assert.deepEqual((await accounts.db.all('SELECT username FROM users')).map((row) => row.username), ['real']);
    await accounts.close();
    assert.ok(cloud.opened.length > connections);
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

  const signIn = async (login) => {
    await send('POST', '/api/logout');
    app.signOutLocally();
    const first = await send('POST', '/api/login', { login, password: OWNER.password });
    assert.equal(first.status, 202, first.body?.message);
    assert.equal(app.mails.at(-1).to, OWNER.email);
    assert.equal(first.body.delivery, 'email', 'an email step is never marked as demo');
    assert.equal((await send('POST', '/api/login/verify', { challenge: first.body.challenge, code: app.lastCode() })).status, 200);
  };

  it('changes a phone number with 123456', async () => {
    await start();
    const { response } = await toPhoneStep();
    await send('POST', '/api/sign-up/phone', { challenge: response.body.challenge, code: '123456' });
    const change = await send('POST', '/api/phone', { phone: '9800000007', currentPassword: OWNER.password });
    assert.equal(change.body.delivery, 'demo');
    assert.equal((await send('POST', '/api/phone/verify', { challenge: change.body.challenge, code: '123456' })).status, 204);
    await signIn('9800000007');
    await signIn(OWNER.email);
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
