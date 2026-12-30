// Business records must still be there after a restart, a new deploy and a server that slept. A
// hosting service forgets ordinary files, so the app refuses to start rather than keep books in them.
import { existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { hostingPlatform } from './config.js';

/** The disk a folder is on. A folder that does not exist yet will be on its parent's disk. */
function deviceOf(dir) {
  let found = dir;
  while (!existsSync(found) && path.dirname(found) !== found) found = path.dirname(found);
  return statSync(found).dev;
}

const inside = (child, parent) => {
  const way = path.relative(parent, child);
  return way !== '..' && !way.startsWith(`..${path.sep}`) && !path.isAbsolute(way);
};

/**
 * Throws when local book files would not last. Turso keeps the books elsewhere, and on a
 * computer of your own the data folder is an ordinary folder.
 */
export function assertPersistentStorage(config, env = process.env, { device = deviceOf, temp = tmpdir() } = {}) {
  if (config.turso) return;
  const platform = hostingPlatform(env);
  if (!platform && env.NODE_ENV !== 'production') return;
  const fix = 'Use DB_DRIVER=turso, or attach a permanent disk and set DATA_DIR to a folder on it. See docs/DEPLOY.md.';
  if (inside(config.dataDir, temp)) throw new Error(`Not started: DATA_DIR is a temporary folder, so records would be lost. ${fix}`);
  // On a hosting service only an attached disk lasts, and it shows as a disk of its own.
  if (platform && device(config.dataDir) === device(path.parse(config.dataDir).root)) {
    throw new Error(`Not started: ${platform} is set, and DATA_DIR is not on an attached disk, so records would be lost. ${fix}`);
  }
}
