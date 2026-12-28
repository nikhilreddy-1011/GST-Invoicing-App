// Is any secret of this computer written into a file that could be committed, or into the built
// screens? Only file names and setting names are printed, never a value.
//   node --env-file=.env --env-file=<settings> scripts/audit-secrets.js
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { ROOT } from '../server/config.js';

const SECRET = /(TOKEN|KEY|PASSWORD|SECRET)$|^(TURSO|BOOK|CHECK|COPY)_.*URL$/;
const secrets = Object.entries(process.env).filter(([name, value]) => SECRET.test(name) && !name.startsWith('npm_') && value.length >= 12);
const listed = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: ROOT, encoding: 'utf8' })
  .split('\0')
  .filter(Boolean);
const built = path.join(ROOT, 'client', 'dist');
if (existsSync(built)) listed.push(...readdirSync(built, { recursive: true }).map((name) => path.join('client', 'dist', name)));

let found = 0;
for (const name of listed) {
  const file = path.join(ROOT, name);
  if (!existsSync(file) || !statSync(file).isFile()) continue;
  const content = readFileSync(file);
  for (const [setting, value] of secrets) {
    if (content.includes(value)) {
      console.log(`FOUND ${setting} in ${name}`);
      found += 1;
    }
  }
}
const risky = listed.filter((name) => /(^|\/)\.env$|\.(db|sqlite3?|gstbk)$|^data\//.test(name));
for (const name of risky) console.log(`SHOULD NOT BE COMMITTED: ${name}`);
console.log(`${secrets.length} secret values looked for in ${listed.length} files: ${found} found, ${risky.length} files that should not be there.`);
process.exitCode = found || risky.length || !secrets.length ? 1 : 0;
