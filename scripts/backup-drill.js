// Try the whole backup routine with made-up data in a temporary folder: create, encrypt, check,
// keep, report failures and restore. Your data folder, settings files and databases are not used,
// and no scheduled task is created. On Windows the exact command of the scheduled task is run once.
//   node scripts/backup-drill.js
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Accounts } from '../server/accounts.js';
import { ROOT } from '../server/config.js';
import { readBackup } from '../server/backup/sets.js';
import { loadSampleData } from './fixtures/sample-book.js';
import { todayInIndia } from '../shared/dates.js';

const windows = process.platform === 'win32';
const base = mkdtempSync(path.join(tmpdir(), 'gst-drill-'));
const at = (...parts) => path.join(base, ...parts);
const key = randomBytes(32).toString('base64');
const results = [];

// No setting of this computer reaches the commands below.
const clean = Object.fromEntries(
  Object.entries(process.env).filter(
    ([name]) =>
      !/^(TURSO_|SMTP_|ADMIN_|CHECK_|COPY_|BOOK_|RECOVERY_|DB_DRIVER$|DATA_DIR$|RENDER$|VERCEL$|TRUST_PROXY$|APP_URL$|NODE_ENV$|PORT$|RESEND_)/.test(name),
  ),
);
// Stands for TURSO_TOKEN_KEY, so that the drill can show that no key reaches a backup.
const tokenKey = randomBytes(32).toString('hex');
const recovery = (args, { data = at('data'), recoveryKey = key } = {}) => {
  const run = spawnSync(process.execPath, ['scripts/recovery.js', ...args], {
    cwd: ROOT,
    env: { ...clean, DATA_DIR: data, RECOVERY_KEY: recoveryKey, TURSO_TOKEN_KEY: tokenKey },
    encoding: 'utf8',
  });
  return { code: run.status, text: `${run.stdout}${run.stderr}` };
};
const ensure = (condition, message) => {
  if (!condition) throw new Error(message);
};
const check = async (name, work) => {
  try {
    const note = (await work()) ?? '';
    results.push({ status: 'PASS', name, note });
  } catch (error) {
    results.push({ status: 'FAIL', name, note: error.message });
  }
  const last = results.at(-1);
  console.log(`${last.status.padEnd(7)} ${name}${last.note ? `: ${last.note}` : ''}`);
};
const out = at('backups');
const sets = () =>
  readdirSync(out)
    .filter((name) => /^\d{8}T\d{6}Z$/.test(name))
    .sort();
const filesOf = (set) => readdirSync(path.join(out, set)).filter((name) => name.endsWith('.gstbk'));
const log = () => readFileSync(path.join(out, 'backup.log'), 'utf8');
// Sets are named to the second.
const nextSecond = () => new Promise((resolve) => setTimeout(resolve, 1100));
const counts = async (dataDir, username) => {
  const accounts = await Accounts.open(dataDir);
  try {
    const book = await accounts.book((await accounts.find(username)).id);
    const one = async (table) => (await book.db.get(`SELECT COUNT(*) AS n FROM ${table}`)).n;
    return `${await one('invoices')} invoices, ${await one('payments')} payments, ${await one('customers')} customers`;
  } finally {
    await accounts.close();
  }
};

try {
  const ids = {};
  const accounts = await Accounts.open(at('data'), { recovery: { key: Buffer.from(key, 'base64') } });
  for (const username of ['drill-one', 'drill-two']) {
    await accounts.create({ username, email: `${username}@example.com`, passwordHash: 'not-a-real-password-hash' });
    ids[username] = (await accounts.find(username)).id;
    await loadSampleData((await accounts.book(ids[username])).db, todayInIndia());
  }
  await accounts.close();
  const before = await counts(at('data'), 'drill-one');

  await check('a backup is made and logged', async () => {
    const run = recovery(['backup', '--out', out]);
    ensure(run.code === 0, run.text);
    ensure(sets().length === 1, 'There is no complete set.');
    ensure(filesOf(sets()[0]).length === 4, `Expected 4 files: ${filesOf(sets()[0])}`);
    ensure(/Complete:/.test(log()), 'backup.log does not say it was complete.');
    return `${filesOf(sets()[0]).length} encrypted files`;
  });
  await check('every file is encrypted and opens with the key', async () => {
    for (const name of filesOf(sets()[0])) {
      const file = path.join(out, sets()[0], name);
      const bytes = readFileSync(file);
      ensure(bytes.subarray(0, 7).toString() === 'GSTBK1\n', `${name} is not in the backup format.`);
      for (const plain of ['SQLite format 3', 'drill-one@example.com']) ensure(!bytes.includes(plain), `${name} can be read without the key.`);
      const run = recovery(['check', '--file', file]);
      ensure(run.code === 0 && run.text.includes('intact'), run.text);
    }
  });
  await check('neither key is anywhere in the backup folder', async () => {
    const secrets = [key, Buffer.from(key, 'base64').toString('hex'), tokenKey];
    const files = readdirSync(out, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
    for (const entry of files) {
      const file = path.join(entry.parentPath, entry.name);
      // Encrypted files are looked into as well: a key must not be inside them either.
      const content = entry.name.endsWith('.gstbk') ? readBackup(Buffer.from(key, 'base64'), file).content : readFileSync(file);
      ensure(!secrets.some((secret) => content.includes(secret) || readFileSync(file).includes(secret)), `${entry.name} holds a key.`);
    }
    return `${files.length} files looked through`;
  });
  await check('an edited file and a wrong key are refused', async () => {
    const file = path.join(out, sets()[0], 'central.gstbk');
    const bytes = readFileSync(file);
    bytes[bytes.length - 1] ^= 1;
    writeFileSync(at('edited.gstbk'), bytes);
    ensure(recovery(['check', '--file', at('edited.gstbk')]).code !== 0, 'The edited file was accepted.');
    ensure(recovery(['check', '--file', file], { recoveryKey: randomBytes(32).toString('base64') }).code !== 0, 'A wrong key was accepted.');
  });
  await check('only the newest sets are kept', async () => {
    const first = sets()[0];
    for (let i = 0; i < 2; i++) {
      await nextSecond();
      const run = recovery(['backup', '--out', out, '--keep', '2']);
      ensure(run.code === 0, run.text);
    }
    ensure(sets().length === 2 && !sets().includes(first), `Sets now: ${sets().join(', ')}`);
  });
  await check('everything restores into an empty folder', async () => {
    const set = path.join(out, sets().at(-1));
    const fresh = at('restored');
    const files = filesOf(sets().at(-1)).filter((name) => name.startsWith('book-'));
    for (const args of [
      ['restore-journal', '--file', path.join(set, 'journal.gstbk')],
      ['restore-central', '--file', path.join(set, 'central.gstbk')],
    ]) {
      const run = recovery(args, { data: fresh });
      ensure(run.code === 0, run.text);
    }
    // Each file names its account, so the other account's file is refused.
    // An empty folder cannot know which numbers were used after the backup, so the tool asks first.
    const restored = files.map((name) => {
      const args = ['restore-book', '--user', 'drill-one', '--file', path.join(set, name)];
      const asked = recovery(args, { data: fresh });
      const last = /--last (\S+)/.exec(asked.text)?.[1];
      if (!last) return asked;
      ensure(asked.code !== 0, 'A restore without the last numbers was accepted.');
      return recovery([...args, '--last', last], { data: fresh });
    });
    ensure(restored.filter((run) => run.code === 0).length === 1, restored.map((run) => run.text).join(' '));
    const after = await counts(fresh, 'drill-one');
    ensure(after === before, `Before: ${before}. After: ${after}.`);
    return after;
  });
  await check('one damaged business is reported and no older set is removed', async () => {
    const dir = at('data', 'books', String(ids['drill-two']));
    for (const name of readdirSync(dir)) if (/\.db(-wal|-shm)?$/.test(name)) writeFileSync(path.join(dir, name), 'not a database');
    const kept = sets();
    await nextSecond();
    const run = recovery(['backup', '--out', out, '--keep', '1']);
    ensure(run.code === 1, `The exit code was ${run.code}.`);
    ensure(/FAILED for account/.test(log()) && /INCOMPLETE/.test(log()), 'backup.log does not say what failed.');
    ensure(
      readdirSync(out).some((name) => name.endsWith('.partial')),
      'There is no .partial folder.',
    );
    ensure(String(sets()) === String(kept), 'An older set was removed.');
  });
  await check('a run that cannot start is written to the log', async () => {
    const run = recovery(['backup', '--out', out], { recoveryKey: 'wrong' });
    ensure(run.code === 1, `The exit code was ${run.code}.`);
    ensure(/FAILED: RECOVERY_KEY/.test(log()), 'backup.log does not say why.');
  });

  if (!windows) {
    results.push({ status: 'SKIPPED', name: 'the scheduled command', note: 'not Windows' });
  } else {
    await check('the command of the scheduled task works, without creating the task', async () => {
      const target = at('scheduled backups');
      const data = at('scheduled data');
      mkdirSync(data);
      writeFileSync(at('backup.env'), `DATA_DIR=${data}\nRECOVERY_KEY=${key}\n`);
      const quote = (value) => `'${value.replaceAll("'", "''")}'`;
      const script = path.join(ROOT, 'scripts', 'windows', 'schedule-backup.ps1');
      const command = `$ErrorActionPreference='Stop'; & ${quote(script)} -EnvFile ${quote(at('backup.env'))} -Out ${quote(target)} -DryRun | ConvertTo-Json -Compress; @(Get-ScheduledTask -TaskName 'GST Invoicing backup' -ErrorAction SilentlyContinue).Count`;
      const tasks = () => spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', command], { env: clean, encoding: 'utf8' });
      const shell = tasks();
      ensure(shell.status === 0, shell.stderr || shell.stdout);
      const [json, count] = shell.stdout.trim().split(/\r?\n/);
      const action = JSON.parse(json);
      // The same program, arguments and starting folder that Task Scheduler would be given.
      const run = spawnSync(action.Execute, [action.Arguments], {
        cwd: action.WorkingDirectory,
        env: clean,
        encoding: 'utf8',
        windowsVerbatimArguments: true,
        argv0: `"${action.Execute}"`,
      });
      ensure(run.status === 0, `${run.stdout}${run.stderr}`);
      ensure(existsSync(path.join(target, 'backup.log')), 'No backup.log was written.');
      return `ran once by hand. Tasks with that name on this computer: ${count}`;
    });
  }
} catch (error) {
  results.push({ status: 'FAIL', name: 'the drill stopped', note: error.message });
  console.log(`FAIL    the drill stopped: ${error.message}`);
} finally {
  rmSync(base, { recursive: true, force: true, maxRetries: 5 });
}
const number = (status) => results.filter((result) => result.status === status).length;
// The test suite runs the drill too, and must not replace the report of a run by hand.
if (!process.argv.includes('--no-report'))
  writeFileSync(
    path.join(ROOT, 'phase7-backup-drill.json'),
    JSON.stringify({ ranAt: new Date().toISOString(), node: process.version, platform: process.platform, results }, null, 2),
  );
console.log(`\n${number('PASS')} passed, ${number('FAIL')} failed, ${number('SKIPPED')} skipped. Report: phase7-backup-drill.json`);
process.exitCode = number('FAIL') ? 1 : 0;
