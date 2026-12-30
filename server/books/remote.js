// The business databases of a Turso setup: which connection belongs to which account, the
// check that a database really is that account's, and the removal of a deleted account.
import { mkdirSync, rmSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { AppError } from '../errors.js';
import { copyRows, snapshotBook, takeLease } from '../backup/snapshot.js';
import { SqliteDatabase } from '../db/sqlite.js';
import { migrate, setVersion } from '../migrate.js';
import { carryNumbers } from '../numberingGuard.js';
import { todayInIndia } from '../../shared/dates.js';
import { BOOK_STEPS, BOOK_VERSION, checkBackup, openBook } from '../store.js';
import { scrub } from './secrets.js';
import { quarantine } from './slots.js';

const nothing = () => {};
// How long the database that a restore replaced is kept.
const KEEP_REPLACED_DAYS = 7;

const OWNER_TABLE = `CREATE TABLE _owner (
  id      INTEGER PRIMARY KEY CHECK (id = 1),
  user_id INTEGER NOT NULL,
  claim   TEXT NOT NULL
) STRICT`;

/** Everything a book contains. Children before parents, so that no reference is left hanging. */
const VIEWS = ['invoice_balances'];
const TABLES = [
  'rate_confirmations',
  'request_receipts',
  'skipped_numbers',
  'recovery_series',
  'maintenance',
  'data_generation',
  'activity',
  'refunds',
  'debit_note_lines',
  'debit_notes',
  'invoice_revisions',
  'images',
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
export const BOOK_OBJECTS = new Set([...(await userObjects(reference)).map(signature), 'table _owner']);
await reference.close();

export const unknownObjects = (objects) => objects.map(signature).filter((object) => !BOOK_OBJECTS.has(object));

/** The database does not hold what the central records say it should. Nothing in it is touched. */
export class OwnershipError extends AppError {
  constructor() {
    super(503, 'Your data could not be opened safely, so nothing was changed. Ask the person who runs this app.');
  }
}

export async function requireOwner(tx, objects, slot) {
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
  /** `connectAgain` opens a second connection to the same database. */
  constructor(db, dataDir, restore, connectAgain) {
    this.connectAgain = connectAgain;
    this.db = db;
    this.dataDir = dataDir;
    this.restore = restore;
  }

  /** The same kind of file as a local backup. The caller removes it. */
  async createBackup() {
    const target = path.join(this.dataDir, `backup-${randomUUID()}.tmp`);
    let leaseDb;
    try {
      leaseDb = await this.connectAgain();
      await snapshotBook(this.db, target, { leaseDb });
    } catch (error) {
      rmSync(target, { force: true });
      throw error;
    } finally {
      await leaseDb?.close();
    }
    return target;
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
    // Business data: a write that we gave up on must never be saved afterwards.
    return this.connect({ url: slot.url, authToken: this.pool.token(slot), confirmedWrites: true });
  }

  /** The database is chosen from the signed-in user's id and the central records, nothing else. */
  open(userId) {
    return this.alone(userId, async () => {
      if (await this.db.get("SELECT 1 FROM recoveries WHERE user_id = ? AND state = 'recovering'", [userId])) {
        await this.drop(userId);
        throw new AppError(503, 'Your data is being restored from a backup. Try again later, or ask the person who runs this app.');
      }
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
      // For uploads, downloads in progress and the date of the last backup.
      const dir = path.join(tmpdir(), 'gst-invoicing', `user-${userId}`);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const store = new RemoteStore(
        db,
        dir,
        (file, options) => this.restore(userId, file, options),
        () => this.connectTo(slot),
      );
      this.cache.set(userId, { key, store });
      return store;
    });
  }

  /**
   * Replace a book with a backup file. The file is loaded into a second database and checked
   * there. Only then does the account switch over, in one step. Until that step the old data
   * is untouched, and afterwards the old database is kept for a week.
   */
  async restore(userId, file, { issued, today = todayInIndia() } = {}) {
    await checkBackup(file);
    const current = await this.open(userId);
    const lease = await takeLease(current.db, 600);
    let lost = [];
    try {
      // Before a spare database is touched: the numbers already used go into the uploaded copy.
      // The lease keeps them from changing until the account has switched over.
      ({ lost } = await carryNumbers(current.db, file, { issued, today }));
      await this.alone(userId, async () => {
        await this.discardSpares(userId);
        const old = await this.pool.activeSlot(userId);
        await this.pool.assignSpare(userId);
        const spare = await this.db.get("SELECT * FROM book_slots WHERE user_id = ? AND role = 'spare' AND state = 'assigned'", [userId]);
        await this.db.run("INSERT OR REPLACE INTO restores (user_id, new_slot, old_slot, state) VALUES (?, ?, ?, 'loading')", [userId, spare.id, old.id]);
        try {
          await this.load(spare, file, current.db, { renew: lease.renew });
          // Without the pause, changes made meanwhile would be left behind by the switch.
          await lease.renew();
          await this.db.transaction(async (tx) => {
            const demoted = await tx.run("UPDATE book_slots SET role = 'spare' WHERE id = ? AND user_id = ? AND role = 'active' AND state = 'assigned'", [
              old.id,
              userId,
            ]);
            const promoted = await tx.run("UPDATE book_slots SET role = 'active' WHERE id = ? AND user_id = ? AND state = 'assigned'", [spare.id, userId]);
            if (demoted.changes !== 1 || promoted.changes !== 1) throw new OwnershipError();
            await tx.run("UPDATE restores SET state = 'switched', changed_at = datetime('now') WHERE user_id = ?", [userId]);
          });
        } catch (error) {
          // If this fails too, the next tidy-up finishes it.
          await this.abandonRestore(userId, spare).catch(nothing);
          throw error;
        }
      });
    } finally {
      await lease.release().catch(nothing);
    }
    return { lost };
  }

  /** `currentDb` is the database being replaced, or null when it is lost. */
  async load(slot, file, currentDb, { renew = async () => {}, finish } = {}) {
    const db = await this.connectTo(slot);
    let source;
    try {
      // Opened only here, so that it is always closed: Windows cannot delete an open file.
      source = new SqliteDatabase(file, { fileMustExist: true, wal: false });
      await db.transaction((tx) => verifyOrPrepare(tx, slot));
      await this.pool.markPrepared(slot);
      const counts = await copyRows(source, db, { pageRows: 500, afterPage: renew });
      for (const [table, count] of Object.entries(counts)) {
        if ((await db.get(`SELECT COUNT(*) AS n FROM "${table}"`)).n !== count) throw new Error('The restored copy is not complete.');
      }
      if ((await db.all('PRAGMA foreign_key_check')).length) throw new Error('The restored copy is not consistent.');
      // What happened to number series since the backup still applies.
      for (const row of (await currentDb?.all('SELECT * FROM recovery_series')) ?? []) {
        await db.run('INSERT OR REPLACE INTO recovery_series (document, prefix) VALUES (?, ?)', [row.document, row.prefix]);
      }
      for (const row of (await currentDb?.all('SELECT * FROM skipped_numbers')) ?? []) {
        await db.run('INSERT OR IGNORE INTO skipped_numbers (document, fy, first, last, prefix, on_date) VALUES (?, ?, ?, ?, ?, ?)', [
          row.document,
          row.fy,
          row.first,
          row.last,
          row.prefix,
          row.on_date,
        ]);
      }
      await finish?.(db, source);
    } finally {
      await source?.close();
      await db.close();
    }
  }

  /**
   * Remove the unfinished copy of a failed restore. Not if the switch happened and only its
   * reply was lost: then the other database holds the replaced data and must be kept.
   */
  async abandonRestore(userId, spare) {
    const unfinished = await this.db.transaction(async (tx) => {
      if ((await tx.get('SELECT state FROM restores WHERE user_id = ?', [userId]))?.state !== 'loading') return false;
      // From here on the switch is impossible, because it needs the state 'assigned'.
      await tx.run("UPDATE book_slots SET state = 'wiping' WHERE id = ? AND user_id = ? AND role = 'spare'", [spare.id, userId]);
      return true;
    });
    if (unfinished) await this.discardSpares(userId);
  }

  /** Empty and free every database of this account that is not the one in use. */
  async discardSpares(userId) {
    await this.db.run(
      `UPDATE book_slots SET state = 'wiping' WHERE user_id = ? AND role = 'spare'
       AND id NOT IN (SELECT new_slot FROM recoveries WHERE state = 'recovering' AND new_slot IS NOT NULL)`,
      [userId],
    );
    for (const slot of await this.db.all("SELECT * FROM book_slots WHERE user_id = ? AND role = 'spare' AND state = 'wiping'", [userId])) {
      await this.wipe(slot);
      await this.pool.free(slot);
    }
    await this.db.run('DELETE FROM restores WHERE user_id = ?', [userId]);
  }

  /** At start and once a day: clear interrupted restores, and databases replaced more than a week ago. */
  async tidyRestores() {
    const due = (userId = null) =>
      this.db.all(`SELECT user_id FROM restores WHERE (state = 'loading' OR changed_at <= datetime('now', @age)) AND (@userId IS NULL OR user_id = @userId)`, {
        age: `-${KEEP_REPLACED_DAYS} days`,
        userId,
      });
    for (const { user_id: userId } of await due()) {
      // Asked again when it is this account's turn: a restore that was running may have finished.
      await this.alone(userId, async () => {
        if ((await due(userId)).length) await this.discardSpares(userId);
      }).catch((error) => this.logger.warn('A replaced database could not be emptied yet', { userId, reason: scrub(error.message) }));
    }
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
      await tx.run('DELETE FROM restores WHERE user_id = ?', [userId]);
      // A database that was being replaced because it is lost cannot be emptied now. Set it aside.
      const lost = await tx.get(
        `SELECT b.id, b.claim, r.account FROM recoveries r JOIN book_slots b ON b.id = r.old_slot
         WHERE r.user_id = ? AND r.state = 'recovering' AND b.user_id = r.user_id`,
        [userId],
      );
      if (lost) {
        await tx.run('INSERT OR REPLACE INTO lost_databases (slot_id, account, user_id, claim) VALUES (?, ?, ?, ?)', [
          lost.id,
          lost.account,
          userId,
          lost.claim,
        ]);
        await quarantine(tx, lost.id, `lost database of deleted account ${lost.account}`);
      }
      await tx.run('DELETE FROM recoveries WHERE user_id = ?', [userId]);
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
      await this.eraseLost(userId);
      await this.db.run('DELETE FROM users WHERE id = ? AND NOT EXISTS (SELECT 1 FROM book_slots WHERE user_id = users.id)', [userId]);
    });
  }

  /**
   * Try to erase the lost databases of an account that is being deleted. One that cannot be
   * reached does not hold up the deletion, but is reported until it is erased by hand.
   */
  async eraseLost(userId) {
    const rows = await this.db.all(
      `SELECT b.id, b.name, b.url, b.token_sealed, l.user_id, l.claim FROM lost_databases l
       JOIN book_slots b ON b.id = l.slot_id JOIN users u ON u.uid = l.account WHERE u.id = ?`,
      [userId],
    );
    for (const slot of rows) {
      try {
        await this.wipe(slot);
        await this.db.run('DELETE FROM lost_databases WHERE slot_id = ?', [slot.id]);
      } catch (error) {
        this.logger.error('A lost database may still hold data of a deleted account. Delete it in the Turso dashboard.', {
          slot: slot.name,
          reason: scrub(error.code ?? error.name),
        });
      }
    }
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
