// The Cloud check for backup and recovery, run on local stand-ins. It shows that the check
// itself works; it says nothing about Turso Cloud.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { userObjects } from '../server/books/remote.js';
import { runPhase7Check } from '../scripts/turso-phase7-checks.js';
import { database, fakeCloud } from './pool-helpers.js';

test('the whole check passes and leaves all four databases empty', async () => {
  const cloud = fakeCloud();
  const dir = mkdtempSync(path.join(tmpdir(), 'gst-p7-test-'));
  const all = ['central', 'journal', 'book-1', 'book-2'].map(database);
  const [central, journal, ...books] = all;
  try {
    // A local file remembers a version number outside its tables, which Turso does not allow.
    const connect = async (options) => {
      const db = await cloud.connect(options);
      if (!(await userObjects(db)).length) await db.exec('PRAGMA user_version = 0');
      return db;
    };
    const outcome = await runPhase7Check({ connect, central, journal, books, dir, invoices: 3 });
    assert.deepEqual(
      outcome.results.filter((result) => !result.ok),
      [],
    );
    assert.equal(outcome.cleaned, true);
    for (const one of all) assert.deepEqual(await cloud.look(one, userObjects), []);
  } finally {
    cloud.cleanUp();
    rmSync(dir, { recursive: true, force: true });
  }
});
