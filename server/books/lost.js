// Bring back a business whose database is empty, damaged or gone, from its encrypted backup.
// The lost database is only ever read, to see whether it really is lost. Nothing from it is
// used in the restore, and it is never given to anyone else.
import { createHash, randomBytes } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { readBackup } from '../backup/sets.js';
import { compareBooks } from '../backup/snapshot.js';
import { AppError } from '../errors.js';
import { schemaVersion } from '../migrate.js';
import { nextSeries, SERIES_LETTERS, DOCUMENT_TABLES } from '../recovery/series.js';
import { SqliteDatabase } from '../db/sqlite.js';
import { BOOK_VERSION, checkBackup } from '../store.js';
import { BOOK_OBJECTS, OwnershipError, requireOwner, userObjects } from './remote.js';
import { scrub } from './secrets.js';
import { quarantine } from './slots.js';

const nothing = () => {};
const refuse = (message) => new AppError(409, message);
/** Signs of a damaged database. A timeout, a refusal or "busy" is not one of them. */
const DAMAGE = /no such table|no such column|malformed|not a database|SQLITE_CORRUPT|SQLITE_NOTADB/i;

/** 'healthy', 'empty', 'damaged', 'foreign' (not this account's) or 'unreachable'. Only reads. */
async function examineOnce(remote, slot) {
  let db;
  try {
    db = await remote.connectTo(slot);
    const objects = await userObjects(db);
    if (!objects.length) return { state: 'empty' };
    if (!objects.some(({ name }) => name === '_owner')) return { state: 'foreign' };
    try {
      await requireOwner(db, objects, slot);
    } catch (error) {
      if (error instanceof OwnershipError) return { state: 'foreign' };
      throw error;
    }
    const { version } = await schemaVersion(db);
    const present = new Set(objects.map(({ type, name }) => `${type} ${name}`));
    const tables = [...BOOK_OBJECTS].filter((object) => object.startsWith('table '));
    // A book from an earlier version of the app lacks what was added since. That is not damage.
    const wanted = version === BOOK_VERSION ? [...BOOK_OBJECTS] : tables.filter((name) => / (business|customers|items|invoices|payments)$/.test(name));
    if (wanted.some((object) => !present.has(object))) return { state: 'damaged' };
    for (const object of tables) {
      if (present.has(object)) await db.all(`SELECT * FROM "${object.slice('table '.length)}"`);
    }
    if ((await db.all('PRAGMA foreign_key_check')).length) return { state: 'damaged' };
    return { state: 'healthy' };
  } catch (error) {
    if (DAMAGE.test(`${error.code} ${error.message}`)) return { state: 'damaged' };
    return { state: 'unreachable', reason: scrub(error.code ?? error.name) };
  } finally {
    await db?.close().catch(nothing);
  }
}

async function examine(remote, slot, { tries, pauseMs }) {
  if (!slot) return { state: 'empty' };
  for (let attempt = 1; ; attempt++) {
    const found = await examineOnce(remote, slot);
    if (found.state !== 'unreachable' || attempt >= tries) return found;
    await new Promise((resolve) => setTimeout(resolve, attempt * pauseMs));
  }
}

/** Refuse an account that is, or was, deleted. */
async function requireLiving(db, userId, uid) {
  const gone =
    (await db.get('SELECT 1 FROM account_deletions WHERE user_id = ?', [userId])) ||
    (await db.get('SELECT 1 FROM deleted_accounts WHERE account = ?', [uid])) ||
    !(await db.get('SELECT 1 FROM users WHERE id = ? AND uid = ?', [userId, uid]));
  if (gone) throw refuse('This account was deleted, so its data is not restored.');
}

/**
 * Compare the backup with the numbers the journal handed out. Returns the numbers that were
 * reserved and are not in the backup, after refusing a backup that holds a number the journal
 * never heard of.
 */
async function checkHistory(journal, account, source) {
  const events = await journal.db.all("SELECT document, fy, seq, detail FROM events WHERE account = ? AND kind = 'reserve' ORDER BY n", [account]);
  const reserved = new Map(events.map((event) => [`${event.document} ${event.fy} ${event.seq}`, event]));
  const first = new Map();
  for (const { document, fy, seq } of events) {
    const key = `${document} ${fy}`;
    first.set(key, Math.min(seq, first.get(key) ?? seq));
  }
  const held = new Set();
  const numbers = [];
  for (const [document, table] of Object.entries(DOCUMENT_TABLES)) {
    for (const row of await source.all(`SELECT fy, seq, number FROM ${table}`)) {
      held.add(`${document} ${row.fy} ${row.seq}`);
      numbers.push(row.number);
      // Numbers from before the journal started, such as sample data, have no entry.
      if (row.seq >= (first.get(`${document} ${row.fy}`) ?? Infinity) && !reserved.has(`${document} ${row.fy} ${row.seq}`)) {
        throw refuse(`The backup holds ${row.number}, which the safety journal never gave out. The journal and this backup do not belong together.`);
      }
    }
  }
  const skipped = await source.all('SELECT document, fy, first, last FROM skipped_numbers');
  const missing = [...reserved.entries()]
    .filter(([key]) => !held.has(key))
    .map(([, event]) => event)
    .filter((event) => !skipped.some((gap) => gap.document === event.document && gap.fy === event.fy && event.seq >= gap.first && event.seq <= gap.last));
  return { events, numbers, missing: missing.map((event) => event.detail || `${event.document} ${event.fy} ${event.seq}`) };
}

async function totals(db) {
  const sum = (table, column) => db.get(`SELECT COUNT(*) AS count, COALESCE(SUM(${column}), 0) AS paise FROM ${table}`);
  return { invoices: await sum('invoices', 'total'), creditNotes: await sum('credit_notes', 'total'), debitNotes: await sum('debit_notes', 'total'), refunds: await sum('refunds', 'amount'), payments: await sum('payments', 'amount') };
}

/** The spare to restore into: the one of an earlier try, emptied again, or a new one. */
async function takeSpare({ accounts, userId, uid, runner }) {
  const { db, pool, remote, logger } = accounts;
  const record = await db.get('SELECT new_slot FROM recoveries WHERE account = ?', [uid]);
  const earlier =
    record?.new_slot &&
    (await db.get("SELECT * FROM book_slots WHERE id = ? AND user_id = ? AND role = 'spare' AND state = 'assigned'", [record.new_slot, userId]));
  if (earlier) {
    try {
      await remote.wipe(earlier);
      await db.run('UPDATE book_slots SET prepared = 0 WHERE id = ? AND claim = ?', [earlier.id, earlier.claim]);
      return { ...earlier, prepared: 0 };
    } catch (error) {
      logger?.error('The database of an earlier try could not be emptied', { slot: earlier.name, reason: scrub(error.code ?? error.name) });
      await db.transaction((tx) => quarantine(tx, earlier.id, `left over from a recovery of account ${uid}`));
    }
  }
  return db.transaction(async (tx) => {
    let id;
    try {
      id = await pool.assign(tx, userId, null, 'spare');
    } catch (error) {
      if (error.status !== 503) throw error;
      throw new AppError(503, 'No empty database is free. Add one with scripts/add-database-slots.js, then run this again.');
    }
    const changed = await tx.run('UPDATE recoveries SET new_slot = ? WHERE account = ? AND runner = ?', [id, uid, runner]);
    if (changed.changes !== 1) throw refuse('Another recovery of this business has started. Nothing was changed by this one.');
    return tx.get('SELECT * FROM book_slots WHERE id = ?', [id]);
  });
}

/** Leave recovery mode because the original turned out to work. The spare is emptied again. */
async function cancel(accounts, userId, uid) {
  await accounts.db.run("DELETE FROM recoveries WHERE account = ? AND state = 'recovering'", [uid]);
  // The answer about the original matters more than a spare that cannot be emptied right now.
  await accounts.remote
    .discardSpares(userId)
    .catch((error) => accounts.remote.logger.warn('A spare database could not be emptied', { userId, reason: scrub(error.message) }));
}

/**
 * `file` is a book-<account>.gstbk of a backup set. `originalIsGone` is the person who runs the
 * app saying that a database which does not answer will not come back.
 */
export async function restoreLost(accounts, { userId, key, file, originalIsGone = false, tries = 3, pauseMs = 1000 }) {
  const { db, pool, remote, journal } = accounts;
  if (!remote) throw refuse('This is for a Turso setup.');
  if (!journal) throw refuse('A lost database can only be restored with the safety journal. Set the journal database and RECOVERY_KEY.');
  const uid = await accounts.uid(userId);
  if (!uid) throw refuse('This account was deleted, so its data is not restored.');
  await requireLiving(db, userId, uid);
  if (await journal.isDeleted(uid)) throw refuse('This account was deleted, so its data is not restored.');

  // Everything about the backup is checked before anything is changed.
  const { description, content } = readBackup(key, file);
  if (description.scope !== 'book') throw refuse(`This file is a ${description.scope} backup, not the backup of a business.`);
  if (description.account !== uid) throw refuse('This file is not a backup of that account.');
  const hash = createHash('sha256').update(content).digest('hex');
  const copy = path.join(tmpdir(), `gst-lost-${randomBytes(8).toString('hex')}.db`);
  writeFileSync(copy, content, { mode: 0o600, flag: 'wx' });
  let source;
  try {
    await checkBackup(copy);
    const chain = await journal.verify(uid);
    if (!chain.ok) throw refuse(`The safety journal of this account does not check out (${chain.reason}), so nothing was changed.`);
    source = new SqliteDatabase(copy, { fileMustExist: true, wal: false });
    let history = await checkHistory(journal, uid, source);

    const record = await db.get('SELECT * FROM recoveries WHERE account = ?', [uid]);
    const active = await pool.activeSlot(userId);
    const found = await examine(remote, active, { tries, pauseMs });
    if (record?.state === 'recovered' && record.backup_hash === hash && active?.id === record.new_slot && found.state === 'healthy') {
      return { alreadyDone: true, series: record.series, backupMadeAt: description.createdAt };
    }
    if (found.state === 'healthy') {
      if (record?.state === 'recovering') await cancel(accounts, userId, uid);
      throw refuse('The database of this business works, so nothing was changed. To go back to a backup, use restore-book.');
    }
    if (found.state === 'unreachable' && !originalIsGone) {
      throw refuse(
        `The database of this business does not answer (${found.reason}). Nothing was changed. If it will not come back, run this again with --original-is-gone.`,
      );
    }

    // Recovery mode: from here on the app does not open this business.
    const runner = randomBytes(16).toString('hex');
    await db.transaction(async (tx) => {
      await requireLiving(tx, userId, uid);
      await tx.run(
        `INSERT INTO recoveries (account, user_id, state, old_slot, runner, backup_hash) VALUES (@uid, @userId, 'recovering', @old, @runner, @hash)
         ON CONFLICT (account) DO UPDATE SET state = 'recovering', old_slot = @old, runner = @runner, backup_hash = @hash, series = '',
           new_slot = CASE WHEN recoveries.state = 'recovering' THEN recoveries.new_slot END, changed_at = datetime('now')`,
        { uid, userId, old: active?.id ?? null, runner, hash },
      );
    });
    await remote.drop(userId);
    // A normal restore that was interrupted still holds a database. Give it back first.
    if ((await db.get('SELECT state FROM restores WHERE user_id = ?', [userId]))?.state === 'loading') await remote.discardSpares(userId);

    const spare = await takeSpare({ accounts, userId, uid, runner });
    let series = '';
    let restored;
    try {
      await remote.load(spare, copy, null, {
        finish: async (target, from) => {
          // Table by table, every value. This also covers every amount.
          restored = await compareBooks(from, target);
          const present = new Set((await userObjects(target)).map(({ type, name }) => `${type} ${name}`));
          if ([...BOOK_OBJECTS].some((object) => !present.has(object))) throw new Error('The restored database is not complete.');
          restored = { rows: restored, totals: await totals(target) };

          history = await checkHistory(journal, uid, from);
          const reasons = await journal.db.all("SELECT detail FROM events WHERE account = ? AND kind = 'recovery'", [uid]);
          // A new series when documents may have been given out that the restored data does not know.
          if (!history.missing.length && !reasons.length) return;
          const code = nextSeries([
            ...history.events.map((event) => event.detail),
            ...history.numbers,
            ...(await from.all('SELECT prefix FROM recovery_series')).map((row) => row.prefix),
            ...reasons.map(({ detail }) => `R-${/\(series ([0-9A-Z]{2})\)/.exec(detail)?.[1] ?? '00'}`),
          ]);
          for (const [document, letter] of Object.entries(SERIES_LETTERS)) {
            await target.run('INSERT OR REPLACE INTO recovery_series (document, prefix) VALUES (?, ?)', [document, `${letter}-${code}`]);
          }
          await journal.append(uid, { kind: 'recovery', detail: `lost database restored (series ${code})` });
          series = code;
        },
      });
    } catch (error) {
      // A spare that was not empty is not ours to use. The next try takes another one.
      if (error instanceof OwnershipError) {
        await db.transaction((tx) => quarantine(tx, spare.id, 'was not empty when a recovery tried to use it'));
      }
      throw error;
    }

    try {
      await switchOver({ accounts, userId, uid, runner, oldSlot: active, spare, series });
    } catch (error) {
      // The reply may have been lost after the change was saved. Look, and never send it again.
      const now = await db.get('SELECT state, runner, new_slot FROM recoveries WHERE account = ?', [uid]).catch(() => null);
      if (now?.state !== 'recovered' || now.runner !== runner) throw error;
    }
    await remote.drop(userId);
    await accounts.noteSecurity(userId, 'backup restored');
    return {
      alreadyDone: false,
      found: found.state,
      series,
      numbersNotInTheBackup: history.missing,
      backupMadeAt: description.createdAt,
      database: spare.name,
      keptAside: active?.name ?? null,
      ...restored,
    };
  } finally {
    await source?.close();
    rmSync(copy, { force: true });
  }
}

/** One transaction on the central database: the business moves to the new database, or does not. */
function switchOver({ accounts, userId, uid, runner, oldSlot, spare, series }) {
  return accounts.db.transaction(async (tx) => {
    await requireLiving(tx, userId, uid);
    const current = await tx.get("SELECT id FROM book_slots WHERE user_id = ? AND role = 'active' AND state = 'assigned'", [userId]);
    if ((current?.id ?? null) !== (oldSlot?.id ?? null)) throw refuse('The business moved to another database meanwhile. Nothing was changed.');
    if (oldSlot) {
      await tx.run('INSERT OR REPLACE INTO lost_databases (slot_id, account, user_id, claim) VALUES (?, ?, ?, ?)', [oldSlot.id, uid, userId, oldSlot.claim]);
      await quarantine(tx, oldSlot.id, `lost database of account ${uid}, kept as a record`);
    }
    const promoted = await tx.run("UPDATE book_slots SET role = 'active' WHERE id = ? AND user_id = ? AND role = 'spare' AND state = 'assigned'", [
      spare.id,
      userId,
    ]);
    const done = await tx.run(
      "UPDATE recoveries SET state = 'recovered', series = ?, changed_at = datetime('now') WHERE account = ? AND runner = ? AND state = 'recovering'",
      [series, uid, runner],
    );
    if (promoted.changes !== 1 || done.changes !== 1) throw refuse('This recovery was overtaken. Nothing was changed.');
  });
}
