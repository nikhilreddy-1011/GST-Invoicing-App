// Stands in for Turso Cloud: each address is its own local file with its own token.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SqliteDatabase } from '../server/db/sqlite.js';

export const TOKEN_KEY = 'ab'.repeat(32);
export const refusal = (status = 401) =>
  Object.assign(new Error(`SERVER_ERROR: Server returned HTTP status ${status}`), { cause: { name: 'HttpServerError', status } });
export const database = (name) => ({ url: `libsql://${name}.test`, token: `token-of-${name}` });

export function fakeCloud() {
  const dir = mkdtempSync(path.join(tmpdir(), 'gst-cloud-'));
  const cloud = {
    dir,
    /** Addresses that cannot be reached at the moment. */
    down: new Set(),
    opened: [],
    /** "token name" pairs that wrongly work, to imitate a token that opens too much. */
    shared: new Set(),
    async connect({ url, authToken }) {
      const name = new URL(url).hostname.replace('.test', '');
      if (cloud.down.has(url)) throw Object.assign(new Error('fetch failed'), { kind: 'network' });
      if (authToken !== `token-of-${name}` && !cloud.shared.has(`${authToken} ${name}`)) throw refusal();
      cloud.opened.push(name);
      return new SqliteDatabase(path.join(dir, `${name}.db`));
    },
    async look({ url, token }, work) {
      const db = await cloud.connect({ url, authToken: token });
      try {
        return await work(db);
      } finally {
        await db.close();
      }
    },
    settings: () => ({ url: database('central').url, authToken: database('central').token, tokenKey: TOKEN_KEY, connect: cloud.connect }),
    cleanUp: () => rmSync(dir, { recursive: true, force: true }),
  };
  return cloud;
}
