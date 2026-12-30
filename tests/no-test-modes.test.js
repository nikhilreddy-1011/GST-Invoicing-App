// Earlier versions could accept one fixed code. Nothing may switch that on again.
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { loadConfig, ROOT } from '../server/config.js';
import { createSms, noSms } from '../server/sms.js';

const sources = (dir) =>
  readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? sources(full) : [full];
  });

describe('No test or demo mode', () => {
  it('refuses to start with a setting that once switched one on, on any computer', () => {
    for (const env of [{ DEMO_MODE: 'true' }, { LOCAL_TEST_MODE: 'true', NODE_ENV: 'development' }, { SMS_PROVIDER: 'mock' }]) {
      assert.throws(() => loadConfig(env), /Remove .*now sent and checked for real/, JSON.stringify(env));
    }
    assert.throws(() => loadConfig({ SMS_PROVIDER: 'other' }), /must be fast2sms/);
  });

  it('never chooses a provider from the keys alone, and proves nothing without one', async () => {
    assert.equal(loadConfig({ FAST2SMS_API_KEY: 'k', FAST2SMS_OTP_ID: 't' }).sms.provider, null);
    for (const provider of [null, 'mock']) assert.equal(createSms({ provider }), noSms);
    await assert.rejects(noSms.verify('+919876543210', '123456'));
  });

  it('has no fixed code anywhere in the application', () => {
    const files = [...sources(path.join(ROOT, 'server')), ...sources(path.join(ROOT, 'client', 'src'))];
    for (const file of files) assert.doesNotMatch(readFileSync(file, 'utf8'), /['"`]123456['"`]|OTP 123456/, file);
    assert.equal(existsSync(path.join(ROOT, 'server', 'demo.js')), false);
  });
});
