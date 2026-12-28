// The business databases of a Turso setup: which connection belongs to which account, the
// check that a database really is that account's, and the removal of a deleted account.
import { AppError } from '../errors.js';
import { migrate, setVersion } from '../migrate.js';
import { BOOK_STEPS, BOOK_VERSION, openBook } from '../store.js';
import { scrub } from './secrets.js';

const nothing = () => {};

const OWNER_TABLE = `CREATE TABLE _owner (
  id      INTEGER PRIMARY KEY CHECK (id = 1),
  user_id INTEGER NOT NULL,
  claim   TEXT NOT NULL
) STRICT`;

/** Everything a book contains. Children before parents, so that no reference is left hanging. */
const VIEWS = ['invoice_balances'];
const TABLES = [
  'activity',
  'payments',
  'credit_note_lines',
  'credit_notes',
  'quotation_lines',
  'quotations',
  'invoice_lines',
  'invoices',
  'counters',
  'items',
  'customers',
  'business',
  '_schema_version',
  '_owner',
];
export const DROP_BOOK = [...VIEWS.map((name) => `DROP VIEW IF EXISTS ${name}`), ...TABLES.map((name) => `DROP TABLE IF EXISTS ${name}`)].join(';\n');

export const userObjects = (db) =>
  db.all(
    `SELECT type, name FROM sqlite_master
     WHERE lower(substr(name, 1, 7)) NOT IN ('sqlite_', 'libsql_') ORDER BY name`,
  );

const signature = ({ type, name }) => `${type} ${name}`;

const reference = await openBook(':memory:');
/** Every table, view, index and trigger that the app itself puts into a business database. */
const BOOK_OBJECTS = new Set([...(await userObjects(reference)).map(signature), 'table _owner']);
await reference.close();

export const unknownObjects = (objects) => objects.map(signature).filter((object) => !BOOK_OBJECTS.has(object));

/** The database does not hold what the central records say it should. Nothing in it is touched. */
export class OwnershipError extends AppError {
  constructor() {
    super(503, 'Your data could not be opened safely, so nothing was changed. Ask the person who runs this app.');
  }
}

async function requireOwner(tx, objects, slot) {
  const owner = objects.some(({ name }) => name === '_owner') ? await tx.get('SELECT user_id, claim FROM _owner WHERE id = 1') : null;
  if (!owner || owner.user_id !== slot.user_id || owner.claim !== slot.claim) throw new OwnershipError();
}

/** One write transaction: the database ends up either untouched, or complete with its owner. */
async function verifyOrPrepare(tx, slot) {
  const objects = await userObjects(tx);
  if (objects.length) return requireOwner(tx, objects, slot);
  if (slot.prepared) throw new OwnershipError();
  let version = 0;
  while (version !== BOOK_VERSION) version = await BOOK_STEPS[version](tx);
  await setVersion(tx, version);
  await tx.exec(OWNER_TABLE);
  await tx.run('INSERT INTO _owner (id, user_id, claim) VALUES (1, ?, ?)', [slot.user_id, slot.claim]);
}

/** One account's book on Turso. The same shape as Store, without the local file. */
export class RemoteStore {
  constructor(db, dataDir) {
    this.db = db;
    this.dataDir = dataDir;
  }

  assertBackupsAvailable() {
    throw new AppError(503, 'Backup and restore are not available for cloud data yet. Nothing was changed.');
  }

  async createBackup() {
    this.assertBackupsAvailable();
  }

  async restore() {
    this.assertBackupsAvailable();
  }

  async sizeInBytes() {
    try {
      return (await this.db.get('SELECT page_count * page_size AS bytes FROM pragma_page_count(), pragma_page_size()')).bytes;
    } catch {
      return 0;
    }
  }

  close() {
    return this.db.close();
  }
}

export class RemoteBooks {
  constructor({ pool, connect, logger, dataDir }) {
    this.pool = pool;
    this.db = pool.db;
    this.connect = connect;
    this.logger = logger;
    this.dataDir = dataDir;
    // userId -> { key, store }. A store gets here only after its owner record was checked.
    this.cache = new Map();
    this.turns = new Map();
  }

  /** Opening and deleting the same account never run at the same time. */
  alone(userId, task) {
    const result = (this.turns.get(userId) ?? Promise.resolve()).then(task);
    const settled = result.then(nothing, nothing).then(() => {
      if (this.turns.get(userId) === settled) this.turns.delete(userId);
    });
    this.turns.set(userId, settled);
    return result;
  }

  connectTo(slot) {
    return this.connect({ url: slot.url, authToken: this.pool.token(slot) });
  }

  /** The database is chosen from the signed-in user's id and the central records, nothing else. */
  open(userId) {
    return this.alone(userId, async () => {
      // Asked every time, so that a database that was taken away is never used from the cache.
      const slot = await this.pool.activeSlot(userId);
      const cached = this.cache.get(userId);
      const key = slot && `${slot.id}:${slot.claim}:${slot.url}`;
      if (cached && cached.key === key) return cached.store;
      await this.drop(userId);
      if (!slot) throw new OwnershipError();

      const db = await this.connectTo(slot);
      try {
        await db.transaction((tx) => verifyOrPrepare(tx, slot));
        if (!slot.prepared) await this.pool.markPrepared(slot);
        await migrate(db, BOOK_STEPS, BOOK_VERSION, { copy: false });
      } catch (error) {
        await db.close();
        if (error instanceof OwnershipError) this.logger.error('A database was refused: wrong owner or missing data', { userId, slot: slot.name });
        throw error;
      }
      // A folder that does not exist: the app looks here for files that only a local book has.
      const store = new RemoteStore(db, `${this.dataDir}/cloud/${slot.id}`);
      this.cache.set(userId, { key, store });
      return store;
    });
  }

  /** Forget a connection, for example after the network failed. */
  async drop(userId) {
    const cached = this.cache.get(userId);
    if (!cached) return;
    this.cache.delete(userId);
    await cached.store.close().catch(nothing);
  }

  /** Step one of deleting an account: from here on it cannot be used, whatever happens next. */
  async markForDeletion(userId) {
    await this.db.transaction(async (tx) => {
      await tx.run('INSERT OR IGNORE INTO account_deletions (user_id) VALUES (?)', [userId]);
      for (const table of ['sessions', 'email_codes', 'password_resets']) await tx.run(`DELETE FROM ${table} WHERE user_id = ?`, [userId]);
      await tx.run("UPDATE book_slots SET state = 'wiping' WHERE user_id = ?", [userId]);
    });
  }

  /** Check the owner and remove the data in one transaction, then check that nothing is left. */
  async wipe(slot) {
    const db = await this.connectTo(slot);
    try {
      await db.transaction(async (tx) => {
        const objects = await userObjects(tx);
        if (!objects.length) return;
        await requireOwner(tx, objects, slot);
        // Something the app did not make is in there. Then nothing at all is removed.
        if (unknownObjects(objects).length) throw new OwnershipError();
        await tx.exec(DROP_BOOK);
        if ((await userObjects(tx)).length) throw new OwnershipError();
      });
      if ((await userObjects(db)).length) throw new OwnershipError();
    } finally {
      await db.close();
    }
  }

  /** The other steps. Safe to run again after any interruption. */
  finishDeletion(userId) {
    return this.alone(userId, async () => {
      if (!(await this.db.get('SELECT 1 FROM account_deletions WHERE user_id = ?', [userId]))) return;
      await this.drop(userId);
      await this.db.run("UPDATE book_slots SET state = 'wiping' WHERE user_id = ?", [userId]);
      let failed = false;
      for (const slot of await this.db.all("SELECT * FROM book_slots WHERE user_id = ? AND state = 'wiping' ORDER BY id", [userId])) {
        try {
          await this.wipe(slot);
          await this.pool.free(slot);
        } catch (error) {
          failed = true;
          this.logger.error('A database could not be emptied', { userId, slot: slot.name, reason: scrub(error.code ?? error.name) });
        }
      }
      if (failed) {
        throw new AppError(503, 'Your account is closed, but removing its data has not finished. It will be tried again when the server restarts.');
      }
      await this.db.run('DELETE FROM users WHERE id = ? AND NOT EXISTS (SELECT 1 FROM book_slots WHERE user_id = users.id)', [userId]);
    });
  }

  /** At start: finish every deletion that was interrupted. */
  async recover() {
    for (const { user_id: userId } of await this.db.all('SELECT user_id FROM account_deletions')) {
      await this.finishDeletion(userId).catch((error) => this.logger.warn('A deletion is still unfinished', { userId, reason: scrub(error.message) }));
    }
  }

  async close() {
    await Promise.all(this.turns.values());
    for (const userId of [...this.cache.keys()]) await this.drop(userId);
  }
}
