// A backup set: one folder with the central database, the journal and every business, each
// encrypted. A set gets its final name only when it is complete.
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { openBackup, sealBackup } from './container.js';
import { dumpTables } from './tables.js';

const SET_NAME = /^\d{8}T\d{6}Z$/;
const nameFor = (date) => date.toISOString().replaceAll(/[-:]/g, '').replace(/\.\d+/, '');

/** Complete sets, oldest first. */
export const listSets = (dir) =>
  readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && SET_NAME.test(entry.name))
    .map((entry) => entry.name)
    .sort();

export const readBackup = (key, file) => openBackup(key, readFileSync(file));

/**
 * Back up everything. One business that fails does not stop the others, but then the set is
 * marked incomplete and no older set is removed.
 */
export async function makeSet(accounts, { key, dir, keep = 14, now = new Date(), log = () => {} }) {
  const name = nameFor(now);
  const work = path.join(dir, `${name}.partial`);
  mkdirSync(work, { recursive: true, mode: 0o700 });
  const manifest = { createdAt: now.toISOString(), files: [], failed: [] };
  const write = (file, description, content) => {
    const target = path.join(work, file);
    writeFileSync(target, sealBackup(key, { ...description, createdAt: manifest.createdAt }, content), { mode: 0o600, flag: 'wx' });
    // Read back and opened again, so a set is never called complete on the strength of a bad write.
    if (!readBackup(key, target).content.equals(content)) throw new Error(`${file} could not be read back.`);
    manifest.files.push(file);
    log(`Saved ${file}`);
  };

  // Businesses first and the journal after them: the journal then knows every number they hold.
  for (const user of await accounts.db.all('SELECT id, uid FROM users ORDER BY id')) {
    let copy;
    try {
      copy = await (await accounts.book(user.id)).createBackup();
      write(`book-${user.uid}.gstbk`, { scope: 'book', account: user.uid }, readFileSync(copy));
    } catch (error) {
      manifest.failed.push({ account: user.uid, reason: error.message });
      log(`FAILED for account ${user.uid}: ${error.message}`);
    } finally {
      if (copy) await rm(copy, { force: true });
    }
  }
  write('central.gstbk', { scope: 'central' }, await dumpTables(accounts.db, 'central'));
  if (accounts.journal) write('journal.gstbk', { scope: 'journal' }, await dumpTables(accounts.journal.db, 'journal'));
  writeFileSync(path.join(work, 'manifest.json'), JSON.stringify(manifest, null, 2), { mode: 0o600 });

  if (manifest.failed.length) return { ...manifest, folder: work, complete: false };
  const folder = path.join(dir, name);
  renameSync(work, folder);
  for (const old of listSets(dir).slice(0, -Math.max(1, keep))) rmSync(path.join(dir, old), { recursive: true, force: true });
  return { ...manifest, folder, complete: true };
}
