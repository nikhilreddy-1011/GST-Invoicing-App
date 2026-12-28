// Turso Cloud behind the app's database interface. A `file:` URL runs the same client on a local
// file, which is useful for tests but is not proof that something works on Turso Cloud.
import { createClient } from '@libsql/client';
import { Database } from './database.js';
import { DbUsageError } from './errors.js';

const REQUEST_TIMEOUT_MS = 15_000;

const toNumber = (value) => {
  const number = Number(value ?? 0);
  if (!Number.isSafeInteger(number)) throw new DbUsageError('The new row id is too large.');
  return number;
};

/** Bytes always come back as a Buffer, as they do from the local driver. */
function toValue(value) {
  if (value instanceof ArrayBuffer) return Buffer.from(value);
  if (ArrayBuffer.isView(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  return value;
}

/** Plain objects, with the last column winning when two share a name, as with better-sqlite3. */
const toRows = ({ columns, rows }) => rows.map((row) => Object.fromEntries(columns.map((column, index) => [column, toValue(row[index])])));

function toResult(kind, result) {
  if (kind === 'run') return { changes: result.rowsAffected, lastInsertRowid: toNumber(result.lastInsertRowid) };
  const rows = toRows(result);
  return kind === 'get' ? rows[0] : rows;
}

const statement = (sql, args) => ({ sql, args });

/**
 * Run one request. A failure that is not an answer from the database (no network, a timeout,
 * a server error) is marked `network`: nobody knows whether the statement ran.
 */
async function send(work) {
  try {
    return await work();
  } catch (error) {
    if (error instanceof Error && !String(error.code).startsWith('SQLITE') && !(error instanceof DbUsageError)) error.kind = 'network';
    throw error;
  }
}

class TursoDriver {
  kind = 'turso';

  constructor({ url, authToken, timeoutMs = REQUEST_TIMEOUT_MS }) {
    const local = url.startsWith('file:');
    if (!local && !/^(libsql|https):\/\//.test(url)) throw new DbUsageError('The Turso address must start with libsql:// or https://.');
    if (!local && !authToken) throw new DbUsageError('The Turso token is missing.');
    this.client = createClient({
      url,
      authToken,
      intMode: 'number',
      // One connection for a local file, so that its settings stay in force.
      ...(local ? { concurrency: 1 } : { fetch: (request) => fetch(request, { signal: AbortSignal.timeout(timeoutMs) }) }),
    });
  }

  async query(kind, sql, args) {
    return toResult(kind, await send(() => this.client.execute(statement(sql, args))));
  }

  async exec(script) {
    await send(() => this.client.executeMultiple(script));
  }

  async begin(mode) {
    const transaction = await send(() => this.client.transaction(mode));
    return {
      kind: this.kind,
      query: async (kind, sql, args) => toResult(kind, await send(() => transaction.execute(statement(sql, args)))),
      batch: async (statements) => {
        const results = await send(() => transaction.batch(statements.map(({ sql, args }) => statement(sql, args))));
        return results.map((result) => toResult('run', result));
      },
      exec: (script) => send(() => transaction.executeMultiple(script)),
      // Never retried. After a lost connection the data may or may not have been saved.
      commit: async () => {
        try {
          await send(() => transaction.commit());
        } catch (error) {
          if (error.kind === 'network') error.commitUnknown = true;
          throw error;
        }
      },
      rollback: () => transaction.rollback(),
      release: () => transaction.close(),
    };
  }

  close() {
    // For a `file:` URL the libsql library frees the file only at garbage collection, not here.
    // A real Turso database has no local file.
    this.client.close();
  }
}

export class TursoDatabase extends Database {
  /**
   * Refuses a database that would not enforce foreign keys. `verify: false` skips that check,
   * for a test of whether a token is refused: then nothing is sent until the first query.
   */
  static async open({ verify = true, ...options }) {
    const db = new TursoDatabase(new TursoDriver(options));
    if (!verify) return db;
    try {
      if (options.url.startsWith('file:')) await db.exec('PRAGMA foreign_keys = ON');
      const inside = await db.transaction((tx) => tx.get('PRAGMA foreign_keys'));
      if (inside?.foreign_keys !== 1) throw new DbUsageError('This database does not enforce foreign keys, so the app will not use it.');
    } catch (error) {
      await db.close();
      throw error;
    }
    return db;
  }
}
