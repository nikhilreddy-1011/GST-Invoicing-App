// The whole backup routine, run as the person who runs the app would run it.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { ROOT } from '../server/config.js';

test('backups are made, kept, checked and restored, and failures reach the log', { timeout: 180_000 }, () => {
  const run = spawnSync(process.execPath, ['scripts/backup-drill.js', '--no-report'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);
});
