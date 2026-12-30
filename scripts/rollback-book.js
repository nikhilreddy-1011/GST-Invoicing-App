// Put one business on Turso back to a backup made BEFORE an upgrade of the database.
//
// Run it from a checkout of the release you are going back to (copy this file into its scripts
// folder), with every instance of the app stopped:
//   node --env-file=<settings> scripts/rollback-book.js --user <name> --file <book.gstbk>
//
// The ordinary restore cannot do this: it opens the current database first, and an older release
// refuses a newer one. This loads the backup into a spare database with the older release's own
// code, switches the account to it, and sets the upgraded database aside. It is never emptied.
//
// If it is stopped part way, run the same command again. Everything here must also work with the
// code of the older release, so it uses only what that release already has.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { Accounts } from '../server/accounts.js';
import { readBackup } from '../server/backup/sets.js';
import { takeLease } from '../server/backup/snapshot.js';
import { OwnershipError, requireOwner, userObjects } from '../server/books/remote.js';
import { quarantine } from '../server/books/slots.js';
import { loadConfig } from '../server/config.js';
import { logger } from '../server/logger.js';
import { schemaVersion } from '../server/migrate.js';
import { DOCUMENT_TABLES } from '../server/recovery/series.js';
import { BOOK_VERSION, checkBackup } from '../server/store.js';

const LEASE_SECONDS = 600;
const SPARE_IN_USE = 'This account still has a replaced database from an earlier restore. Start the app once, or wait a week, then try again.';

// Folders holding an unencrypted copy of a business, removed also when the run is interrupted.
const temporary = new Set();
const removeFolder = (folder) => {
  // Windows can hold a closed file for a moment.
  rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  temporary.delete(folder);
};

export async function rollBackBook(accounts, { userId, key, file, tempRoot = tmpdir(), log = () => {} }) {
  const { remote } = accounts;
  if (!remote) throw new Error('This is only for Turso. With local files, put back the copy in the before-migration folder.');
  const { description, content } = readBackup(key, file);
  if (description.scope !== 'book' || description.account !== (await accounts.uid(userId))) throw new Error('This file is not a backup of that account.');

  // A new folder that only this user can read. SQLite's side files stay inside it too.
  const folder = mkdtempSync(path.join(tempRoot, 'gst-rollback-'));
  temporary.add(folder);
  try {
    const copy = path.join(folder, 'backup.db');
    writeFileSync(copy, content, { mode: 0o600, flag: 'wx' });
    // Refuses a backup made after the upgrade.
    await checkBackup(copy);
    const result = await remote.alone(userId, () => replace(accounts, { userId, uid: description.account, copy, log }));
    return { ...result, backupMade: description.createdAt };
  } finally {
    removeFolder(folder);
  }
}

async function replace(accounts, { userId, uid, copy, log }) {
  const { db, remote } = accounts;
  const old = await remote.pool.activeSlot(userId);
  if (!old) throw new Error('This account has no database.');
  const current = await remote.connectTo(old);
  let lease = null;
  // Set once the upgraded database must take no more writes: the lease then runs out by itself.
  let keepLease = false;
  try {
    await requireOwner(current, await userObjects(current), old);
    const finished = await earlierSwitch(accounts, userId, old);
    const { version } = await schemaVersion(current);
    if (version <= BOOK_VERSION) {
      if (finished) return finished;
      throw new Error(`This database is at version ${version}, which this release can open. Use "recovery restore-book" instead.`);
    }
    if (await db.get("SELECT 1 FROM recoveries WHERE user_id = ? AND state = 'recovering'", [userId])) {
      throw new Error('A recovery of this business is unfinished. Finish it with "recovery restore-lost" first.');
    }

    // Held inside the database itself, so it also stops an app that is still running elsewhere.
    try {
      lease = await takeLease(current, LEASE_SECONDS);
    } catch (error) {
      if (error.status !== 409) throw error;
      throw new Error('A backup, restore or rollback holds this business. Stop the app. After an interrupted run, wait 10 minutes and try again.');
    }
    // Only one run can hold the lease, so an unfinished copy found now belongs to nobody.
    await removeLeftover(accounts, userId, old, log);

    const spare = await reserve(accounts, userId, old);
    try {
      await remote.load(spare, copy, knownSeries(current), { renew: lease.renew });
      await lease.renew();
      await switchOver(db, { userId, uid, old, spare });
    } catch (error) {
      // The reply may have been lost after the switch was saved. Look before removing anything.
      let switched = await isActive(remote, userId, spare);
      if (switched === false) {
        await discard(accounts, userId, spare, error).catch((reason) => log(`The unfinished copy stays for now and is removed by the next run: ${reason.message}`));
        switched = await isActive(remote, userId, spare);
      }
      if (switched === null) {
        keepLease = true;
        throw new Error(`It is not known whether the switch happened, so nothing was removed. Run the same command again. (${error.message})`);
      }
      if (!switched) throw error;
    }
    keepLease = true;
    // If this fails, the next run removes the finished record.
    await db.run("DELETE FROM restores WHERE user_id = ? AND state = 'switched' AND new_slot = ?", [userId, spare.id]).catch(() => {});
    return { kept: old.name, inUse: spare.name };
  } finally {
    if (lease && !keepLease) await lease.release().catch(() => {});
    await current.close();
  }
}

/** A run that switched the account and stopped before removing its record. */
async function earlierSwitch({ db }, userId, active) {
  const record = await db.get("SELECT * FROM restores WHERE user_id = ? AND state = 'switched' AND new_slot = ?", [userId, active.id]);
  // A rollback sets the old database aside. An ordinary restore keeps it as a spare.
  const aside =
    record && (await db.get('SELECT b.name FROM book_slots b JOIN quarantined_slots q ON q.slot_id = b.id WHERE b.id = ?', [record.old_slot]));
  if (!aside) return null;
  await db.run("DELETE FROM restores WHERE user_id = ? AND state = 'switched' AND new_slot = ?", [userId, active.id]);
  return { kept: aside.name, inUse: active.name, alreadyDone: true };
}

/** Clear an interrupted attempt. Anything that does not look exactly like one is left alone. */
async function removeLeftover(accounts, userId, old, log) {
  const { db } = accounts;
  const record = await db.get('SELECT * FROM restores WHERE user_id = ?', [userId]);
  const spares = await db.all("SELECT * FROM book_slots WHERE user_id = ? AND role = 'spare'", [userId]);
  if (!record) {
    if (spares.length) throw new Error(SPARE_IN_USE);
    return;
  }
  if (record.state !== 'loading' || record.old_slot !== old.id || spares.some((slot) => slot.id !== record.new_slot)) throw new Error(SPARE_IN_USE);
  log('Removing the unfinished copy of an earlier run.');
  await discard(accounts, userId, spares[0] ?? { id: record.new_slot });
  if (await db.get('SELECT 1 FROM restores WHERE user_id = ?', [userId])) throw new Error('The unfinished copy could not be removed.');
}

/** Empty and free a spare that was never switched to. One that is not proved ours is only set aside. */
async function discard({ db, remote }, userId, spare, cause = null) {
  const setAside = () =>
    db.transaction(async (tx) => {
      const record = await tx.get('SELECT state, new_slot FROM restores WHERE user_id = ?', [userId]);
      if (record?.state !== 'loading' || record.new_slot !== spare.id) return;
      await quarantine(tx, spare.id, 'held something that a rollback did not put there');
      await tx.run('DELETE FROM restores WHERE user_id = ?', [userId]);
    });
  if (cause instanceof OwnershipError) return setAside();
  try {
    // Does nothing unless the record still says 'loading', and checks the owner before emptying.
    await remote.abandonRestore(userId, spare);
  } catch (error) {
    if (!(error instanceof OwnershipError)) throw error;
    await setAside();
  }
}

/** The spare database and the record of the attempt are saved together, or not at all. */
function reserve({ db, pool }, userId, old) {
  return db.transaction(async (tx) => {
    const id = await pool.assign(tx, userId, null, 'spare');
    await tx.run("INSERT INTO restores (user_id, new_slot, old_slot, state) VALUES (?, ?, ?, 'loading')", [userId, id, old.id]);
    return tx.get('SELECT * FROM book_slots WHERE id = ?', [id]);
  });
}

/** One transaction on the central database: the account moves to the restored database, or does not. */
function switchOver(db, { userId, uid, old, spare }) {
  const moved = () => new Error('The account changed while the backup was loading. The switch did not happen.');
  return db.transaction(async (tx) => {
    const active = await tx.get("SELECT id, claim FROM book_slots WHERE user_id = ? AND role = 'active' AND state = 'assigned'", [userId]);
    if (active?.id !== old.id || active.claim !== old.claim) throw moved();
    const marked = await tx.run(
      "UPDATE restores SET state = 'switched', changed_at = datetime('now') WHERE user_id = ? AND state = 'loading' AND new_slot = ? AND old_slot = ?",
      [userId, spare.id, old.id],
    );
    await quarantine(tx, old.id, `upgraded database of account ${uid}, kept by a rollback`);
    const promoted = await tx.run(
      "UPDATE book_slots SET role = 'active' WHERE id = ? AND user_id = ? AND claim = ? AND role = 'spare' AND state = 'assigned'",
      [spare.id, userId, spare.claim],
    );
    if (marked.changes !== 1 || promoted.changes !== 1) throw moved();
  });
}

/** true, false, or null when the central database cannot be asked. */
async function isActive(remote, userId, spare) {
  try {
    const active = await remote.pool.activeSlot(userId);
    return active?.id === spare.id && active.claim === spare.claim;
  } catch {
    return null;
  }
}

/** What the older release has no documents for cannot go into its database, such as debit note series. */
const knownSeries = (current) => ({
  all: async (sql, args) => (await current.all(sql, args)).filter((row) => Object.hasOwn(DOCUMENT_TABLES, row.document)),
});

async function main() {
  const { values } = parseArgs({ options: { user: { type: 'string' }, file: { type: 'string' } } });
  if (!values.user || !values.file) throw new Error('Give --user <name> and --file <book.gstbk>.');
  const config = loadConfig();
  if (!config.recovery) throw new Error('Set RECOVERY_KEY.');
  for (const [signal, code] of [
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ]) {
    process.once(signal, () => {
      for (const folder of temporary) {
        try {
          removeFolder(folder);
        } catch {
          console.error(`Delete this folder yourself: ${folder}`);
        }
      }
      console.error('Interrupted. Run the same command again, after 10 minutes if it says the business is held.');
      process.exit(code);
    });
  }
  const accounts = await Accounts.open(config.dataDir, {
    turso: config.turso && { ...config.turso, logger },
    recovery: { key: config.recovery.key, logger },
  });
  try {
    const user = await accounts.find(values.user);
    if (!user) throw new Error('There is no such account.');
    console.log(await rollBackBook(accounts, { userId: user.id, key: config.recovery.key, file: values.file, log: console.log }));
    console.log(`Done. Now start new number series: recovery declare --user ${values.user} --reason "rollback"`);
  } finally {
    await accounts.close();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
