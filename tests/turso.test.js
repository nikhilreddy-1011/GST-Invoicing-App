// The Turso adapter on a local file and against a server that never answers. Neither says
// anything about Turso Cloud itself: scripts/turso-cloud-check.js does that.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, it } from 'node:test';
import { TursoDatabase } from '../server/db/turso.js';
import { runChecks } from '../scripts/turso-checks.js';

describe('the Turso adapter', () => {
  it('passes the same checks as the cloud run, on a local file', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'gst-turso-'));
    const db = await TursoDatabase.open({ url: pathToFileURL(path.join(dir, 'a.db')).href });
    try {
      const failed = (await runChecks(db)).filter((entry) => !entry.ok);
      assert.deepEqual(failed, []);
    } finally {
      await db.close();
      // Windows can keep the file open a moment longer.
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  });

  it('gives up on a server that does not answer, and says it is a network problem', async () => {
    const server = createServer(() => {});
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const url = `https://127.0.0.1:${server.address().port}`;
    await assert.rejects(TursoDatabase.open({ url, authToken: 'not-a-real-token', timeoutMs: 300 }), { kind: 'network' });
    server.closeAllConnections();
    server.close();
  });

  it('refuses an address that is not encrypted, and a missing token', async () => {
    await assert.rejects(TursoDatabase.open({ url: 'http://example.com', authToken: 'x' }), /libsql/);
    await assert.rejects(TursoDatabase.open({ url: 'libsql://example.com' }), /token is missing/);
  });
});
