// The one database interface of the app. A driver (SQLite or Turso) runs the SQL; this file
// decides who may run it and when, so that nothing slips into another request's transaction.
import { AsyncLocalStorage } from 'node:async_hooks';
import { BusyError, DbUsageError, normalizeError } from './errors.js';
import { prepareArguments } from './params.js';

const nothing = () => {};
const MODES = ['write', 'read', 'deferred'];

/** Runs tasks one after another, in the order they arrive. */
class Queue {
  #tail = Promise.resolve();

  run(task) {
    const result = this.#tail.then(task);
    this.#tail = result.then(nothing, nothing);
    return result;
  }
}

/** The handle that a transaction callback receives. Everything inside the transaction goes through it. */
class Transaction {
  #connection;
  #context;
  #depth;
  #queue = new Queue();
  #running = new Set();
  #nested = false;
  open = true;

  constructor(connection, context, depth) {
    this.#connection = connection;
    this.#context = context;
    this.#depth = depth;
    this.kind = connection.kind;
  }

  #track(work) {
    if (!this.open) throw new DbUsageError('This transaction has already ended.');
    if (this.#nested) throw new DbUsageError('A nested transaction is running. Use its handle until it ends.');
    return this.#remember(work());
  }

  #remember(promise) {
    const entry = promise.then(nothing, nothing).then(() => this.#running.delete(entry));
    this.#running.add(entry);
    return promise;
  }

  async #query(kind, sql, params) {
    const args = prepareArguments(sql, params);
    return this.#track(async () => {
      try {
        return await this.#connection.query(kind, sql, args);
      } catch (error) {
        throw normalizeError(error);
      }
    });
  }

  get(sql, params) {
    return this.#query('get', sql, params);
  }

  all(sql, params) {
    return this.#query('all', sql, params);
  }

  run(sql, params) {
    return this.#query('run', sql, params);
  }

  /** Many writes, sent together where the driver can, so that a far away database answers once. */
  async batch(statements) {
    const prepared = statements.map(({ sql, params }) => ({ sql, args: prepareArguments(sql, params) }));
    if (!prepared.length) return [];
    return this.#track(async () => {
      try {
        if (this.#connection.batch) return await this.#connection.batch(prepared);
        const results = [];
        for (const { sql, args } of prepared) results.push(await this.#connection.query('run', sql, args));
        return results;
      } catch (error) {
        throw normalizeError(error);
      }
    });
  }

  async exec(script) {
    return this.#track(async () => {
      try {
        await this.#connection.exec(script);
      } catch (error) {
        throw normalizeError(error);
      }
    });
  }

  /** Already inside a transaction, so reads here see one state anyway. */
  async read(callback) {
    return callback(this);
  }

  /** A transaction inside this one. If it fails, only its own changes are undone. */
  async transaction(callback) {
    if (!this.open) throw new DbUsageError('This transaction has already ended.');
    return this.#remember(
      this.#queue.run(async () => {
        const name = `nested_${this.#depth + 1}`;
        await this.#connection.exec(`SAVEPOINT ${name}`);
        this.#nested = true;
        const child = new Transaction(this.#connection, this.#context, this.#depth + 1);
        try {
          const result = await child.runCallback(callback);
          await this.#connection.exec(`RELEASE ${name}`);
          return result;
        } catch (error) {
          await this.#connection.exec(`ROLLBACK TO ${name}`);
          await this.#connection.exec(`RELEASE ${name}`);
          throw normalizeError(error);
        } finally {
          this.#nested = false;
        }
      }),
    );
  }

  /** Run the callback and refuse to go on if it left database work behind that it did not wait for. */
  async runCallback(callback) {
    let result;
    let unfinished = 0;
    try {
      result = await this.#context.run(this, () => callback(this));
    } finally {
      unfinished = this.#running.size;
      this.open = false;
      while (this.#running.size) await Promise.all(this.#running);
    }
    if (unfinished) throw new DbUsageError('The transaction ended while database work was still running. Add the missing await.');
    return result;
  }
}

export class Database {
  #driver;
  #queue = new Queue();
  // The transaction that the current chain of calls is inside, if any.
  #context = new AsyncLocalStorage();
  #closed = false;
  // Write transactions asked for and not yet finished. Only limited where the driver asks for it.
  #writers = 0;

  constructor(driver) {
    this.#driver = driver;
    this.kind = driver.kind;
    this.file = driver.file;
    this.writeLimit = driver.writeLimit;
  }

  /**
   * Start a write transaction in turn, or refuse it. A refusal happens before anything is sent
   * to the database, so the caller knows that nothing was saved.
   */
  #inTurn(task) {
    const limit = this.writeLimit;
    if (!limit) return this.#alone(task);
    if (this.#writers > limit.waiting) return Promise.reject(new BusyError());
    this.#writers++;
    return new Promise((resolve, reject) => {
      let late = false;
      const timer = setTimeout(() => {
        late = true;
        reject(new BusyError());
      }, limit.waitMs);
      this.#alone(async (driver) => {
        clearTimeout(timer);
        return late ? undefined : task(driver);
      })
        .then(resolve, reject)
        .finally(() => {
          clearTimeout(timer);
          this.#writers--;
        });
    });
  }

  /** Wait for a turn on the connection. */
  async #alone(task) {
    if (this.#context.getStore()?.open) {
      // Waiting here would wait for the transaction that is waiting for this call.
      throw new DbUsageError('A transaction is open. Use the handle it gave you, not the database.');
    }
    return this.#queue.run(async () => {
      if (this.#closed) throw new DbUsageError('The database is closed.');
      try {
        return await task(this.#driver);
      } catch (error) {
        throw normalizeError(error);
      }
    });
  }

  async get(sql, params) {
    const args = prepareArguments(sql, params);
    return this.#alone((driver) => driver.query('get', sql, args));
  }

  async all(sql, params) {
    const args = prepareArguments(sql, params);
    return this.#alone((driver) => driver.query('all', sql, args));
  }

  async run(sql, params) {
    const args = prepareArguments(sql, params);
    return this.#alone((driver) => driver.query('run', sql, args));
  }

  async exec(script) {
    return this.#alone((driver) => driver.exec(script));
  }

  /** Several statements that succeed or fail together. */
  async batch(statements, mode = 'write') {
    return this.transaction((tx) => tx.batch(statements), mode);
  }

  /**
   * Run `callback(tx)` as one all-or-nothing transaction. `write` takes the write lock at the
   * start, so what the callback reads cannot change before it writes. `read` sees one state.
   * A failed commit is reported and never retried, because it may already have happened.
   */
  async transaction(callback, mode = 'write') {
    if (!MODES.includes(mode)) throw new DbUsageError(`Unknown transaction mode ${mode}.`);
    const start = (task) => (mode === 'write' ? this.#inTurn(task) : this.#alone(task));
    return start(async (driver) => {
      const connection = await driver.begin(mode);
      const tx = new Transaction(connection, this.#context, 0);
      try {
        const result = await tx.runCallback(callback);
        await connection.commit();
        return result;
      } catch (error) {
        await connection.rollback().catch(nothing);
        throw error;
      } finally {
        await connection.release?.();
      }
    });
  }

  /** Several queries that must all see the same state, such as a document and its lines. */
  async read(callback) {
    return this.transaction(callback, 'read');
  }

  /** Use the driver with no one else on the connection, for work such as replacing the file. */
  async exclusive(task) {
    return this.#alone(task);
  }

  async quickCheck() {
    return (await this.get('PRAGMA quick_check')).quick_check === 'ok';
  }

  async close() {
    if (this.#closed) return;
    await this.#queue.run(async () => {
      if (this.#closed) return;
      this.#closed = true;
      await this.#driver.close();
    });
  }
}
