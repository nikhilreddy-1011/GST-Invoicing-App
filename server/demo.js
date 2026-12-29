// The public demo (DEMO_MODE=true) keeps its data in a folder of its own, marked by one file.
// The demo never opens a folder with other data, and the real app never opens a demo folder.
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const DEMO_MARKER = 'DEMO_DATA';

export function claimDataDir(dataDir, demoMode) {
  const marker = path.join(dataDir, DEMO_MARKER);
  if (!demoMode) {
    if (existsSync(marker)) throw new Error(`${dataDir} holds demo data. Set DATA_DIR to another folder, or set DEMO_MODE=true.`);
    return;
  }
  if (existsSync(marker)) return;
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  // Nothing is written into a folder that already holds something.
  if (readdirSync(dataDir).length > 0) throw new Error(`${dataDir} is not empty and is not a demo folder. Set DEMO_DATA_DIR to a new folder.`);
  writeFileSync(marker, 'Data of the public demo. It may be deleted at any time.\n', { flag: 'wx' });
}
