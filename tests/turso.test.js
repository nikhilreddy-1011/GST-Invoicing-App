// The Turso adapter on a local file and against a server that never answers. Neither says
// anything about Turso Cloud itself: scripts/turso-cloud-check.js does that.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { describe, it } from 'node:test';
import { TursoDatabase } from '../server/db/turso.js';

const run = promisify(execFile);
const CHILD = fileURLToPath(new URL('./turso-child.js', import.meta.url));

describe('the Turso adapter', () => {
  it('passes the same checks as the cloud run, on a local file', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'gst-turso-'));
    try {
      // Resolves or rejects only after the child has exited, so nothing holds the file any more.
      const { stdout } = await run(process.execPath, [CHILD, pathToFileURL(path.join(dir, 'a.db')).href], { timeout: 110_000 });
      const { refused, result: results, left } = JSON.parse(stdout);
      assert.equal(refused, false);
      assert.deepEqual(left, [], 'the check must remove everything it made');
      assert.ok(results.length > 0, 'no checks ran');
      assert.deepEqual(
        results.filter((entry) => !entry.ok),
        [],
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('gives up on a server that does not answer, and says it is a network problem', async () => {
    const server = createServer(() => {});
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const url = `https://127.0.0.1:${server.address().port}`;
      await assert.rejects(TursoDatabase.open({ url, authToken: 'not-a-real-token', timeoutMs: 300 }), { kind: 'network' });
    } finally {
      server.closeAllConnections();
      server.close();
      await once(server, 'close');
    }
  });

  it('refuses an address that is not encrypted, and a missing token', async () => {
    await assert.rejects(TursoDatabase.open({ url: 'http://example.com', authToken: 'x' }), /libsql/);
    await assert.rejects(TursoDatabase.open({ url: 'libsql://example.com' }), /token is missing/);
  });
});
