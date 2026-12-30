// Business records must never go to a place that forgets them.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { loadConfig, ROOT } from '../server/config.js';
import { assertPersistentStorage } from '../server/storage.js';
import { Store } from '../server/store.js';

const TURSO = {
  DB_DRIVER: 'turso',
  TURSO_DATABASE_URL: 'libsql://central.example',
  TURSO_AUTH_TOKEN: 'a',
  TURSO_TOKEN_KEY: 'b'.repeat(64),
  TURSO_JOURNAL_URL: 'libsql://journal.example',
  TURSO_JOURNAL_TOKEN: 'c',
  RECOVERY_KEY: Buffer.alloc(32, 1).toString('base64'),
};
/** One disk for everything, as on a hosting service with nothing attached. */
const oneDisk = { device: () => 1, temp: '/tmp' };
/** A disk attached at /var/data. Render runs Linux, so this path is the same on every computer. */
const attached = { device: (dir) => (dir === '/var/data' || dir.startsWith('/var/data/') ? 2 : 1), temp: '/tmp' };

describe('Persistent storage', () => {
  it('uses Turso on a server when it is set up, and needs no disk', () => {
    for (const platform of [{ RENDER: 'true' }, { RAILWAY_ENVIRONMENT: 'x' }, { NODE_ENV: 'production' }]) {
      const env = { ...TURSO, ...platform };
      const config = loadConfig(env);
      assert.ok(config.turso);
      assertPersistentStorage(config, env, oneDisk);
    }
  });

  it('refuses incomplete Turso settings instead of using local files', () => {
    for (const name of Object.keys(TURSO).filter((key) => key !== 'DB_DRIVER')) {
      assert.throws(() => loadConfig({ ...TURSO, RENDER: 'true', [name]: '' }), /DB_DRIVER=turso/, name);
    }
  });

  it('refuses a server where Turso is set up but DB_DRIVER was forgotten', () => {
    const env = { ...TURSO, DB_DRIVER: undefined, NODE_ENV: 'production' };
    assert.throws(() => loadConfig(env), /DB_DRIVER is not/);
    assert.equal(loadConfig({ ...env, DB_DRIVER: 'sqlite' }).turso, null, 'local files when asked for by name');
  });

  it('refuses local files on a hosting service without an attached disk', () => {
    for (const platform of ['RAILWAY_ENVIRONMENT', 'FLY_APP_NAME', 'DYNO', 'K_SERVICE', 'WEBSITE_SITE_NAME', 'KUBERNETES_SERVICE_HOST']) {
      const env = { [platform]: 'x' };
      assert.throws(() => assertPersistentStorage(loadConfig(env), env, oneDisk), /records would be lost/, platform);
    }
    // Render with the right path but no disk behind it, as on the free plan.
    const env = { RENDER: 'true', DATA_DIR: '/var/data/gst-invoicing' };
    assert.throws(() => assertPersistentStorage(loadConfig(env), env, oneDisk), /not on an attached disk/);
    assertPersistentStorage(loadConfig(env), env, attached);
  });

  it('refuses a temporary folder in production', () => {
    const env = { NODE_ENV: 'production', DATA_DIR: path.join(tmpdir(), 'books') };
    assert.throws(() => assertPersistentStorage(loadConfig(env), env), /temporary folder/);
  });

  it('keeps working on your own computer', () => {
    for (const env of [{}, { NODE_ENV: 'development' }, { NODE_ENV: 'production' }, { CODESPACES: 'true' }]) {
      const config = loadConfig(env);
      assert.equal(config.dataDir, path.resolve(ROOT, 'data'));
      assertPersistentStorage(config, env, { temp: path.resolve('/nowhere') });
    }
  });

  const dir = mkdtempSync(path.join(tmpdir(), 'gst-persist-'));
  after(() => rmSync(dir, { recursive: true, force: true }));

  it('finds the records again after a restart', async () => {
    let store = await Store.open(dir);
    await store.db.run("INSERT INTO customers (name, state_code) VALUES ('Kept Ltd', '27')");
    await store.close();
    store = await Store.open(dir);
    assert.deepEqual((await store.db.all('SELECT name FROM customers')).map((row) => row.name), ['Kept Ltd']);
    await store.close();
  });
});
