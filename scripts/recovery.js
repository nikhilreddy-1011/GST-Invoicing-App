// Backups and recovery for the person who runs the app. See docs/RECOVERY.md.
//   node --env-file=<settings> scripts/recovery.js <command> [options]
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { Accounts, connectToTurso } from '../server/accounts.js';
import { makeSet, listSets, readBackup } from '../server/backup/sets.js';
import { loadTables } from '../server/backup/tables.js';
import { snapshotBook } from '../server/backup/snapshot.js';
import { restoreLost } from '../server/books/lost.js';
import { scrub } from '../server/books/secrets.js';
import { loadConfig, ROOT } from '../server/config.js';

import { logger } from '../server/logger.js';
import { recoverCentral } from '../server/recovery/central.js';
import { declareRecovery } from '../server/recovery/series.js';

const HELP = `Commands:
  backup --out <folder> [--keep 14]     back up everything into an encrypted set
  list --out <folder>                   show the complete sets
  check --file <file.gstbk>             open one backup file and describe it
  restore-journal --file <journal.gstbk>    into an empty journal database
  restore-central --file <central.gstbk>    into an empty central database
  restore-book --user <name> --file <book.gstbk> [--last invoice:26-27:42,...]
                                        --last: the last numbers issued, asked for when they cannot be worked out
  restore-lost --user <name> --file <book.gstbk> [--original-is-gone]
                                        when the business database is empty, damaged or gone
  restore-copy --user <name>            from a point-in-time copy, address in COPY_URL and COPY_TOKEN
  recover-central --since <time>        after the central database was put back to <time>
  verify                                check every journal chain against its checkpoint
  declare --user <name> --reason <text> [--at-least 1]   start new number series
  status                                how many empty databases are left`;

const inside = (folder, root) => {
  const relative = path.relative(root, folder);
  return !relative.startsWith('..') && !path.isAbsolute(relative);
};

// Where a failed backup is written down. A scheduled task has no window that anyone reads.
let failureLog = '';

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      out: { type: 'string' },
      keep: { type: 'string', default: '14' },
      file: { type: 'string' },
      user: { type: 'string' },
      reason: { type: 'string' },
      last: { type: 'string' },
      since: { type: 'string' },
      'at-least': { type: 'string', default: '1' },
      'original-is-gone': { type: 'boolean', default: false },
    },
  });
  const [command] = positionals;
  const commands = [
    'backup',
    'list',
    'check',
    'restore-journal',
    'restore-central',
    'restore-book',
    'restore-lost',
    'restore-copy',
    'recover-central',
    'verify',
    'declare',
    'status',
  ];
  if (!commands.includes(command)) return console.log(HELP);
  const need = (name) => {
    if (!values[name]) throw new Error(`${command} needs --${name}.`);
    return values[name];
  };
  if (command === 'backup' && values.out && !inside(path.resolve(values.out), ROOT)) failureLog = path.resolve(values.out);
  const config = loadConfig();
  const key = () => {
    if (!config.recovery) throw new Error('Set RECOVERY_KEY.');
    return config.recovery.key;
  };
  // --last invoice:26-27:42,credit_note:26-27:0
  const issued = values.last?.split(',').map((part) => {
    const match = /^(invoice|credit_note|debit_note):(\d{2}-\d{2}):(\d{1,5})$/.exec(part.trim());
    if (!match) throw new Error(`--last: "${part}" is not like invoice:26-27:42.`);
    return { document: match[1], fy: match[2], last: Number(match[3]) };
  });
  const describe = ({ scope, account, createdAt }) => `${scope}${account ? ` ${account}` : ''}, made ${createdAt}`;

  if (command === 'list') return console.log(listSets(need('out')).join('\n') || 'No complete sets.');
  if (command === 'check') {
    const { description, content } = readBackup(key(), need('file'));
    return console.log(`${describe(description)}, ${content.length} bytes. The file is intact.`);
  }

  let out;
  if (command === 'backup') {
    out = path.resolve(need('out'));
    if (inside(out, ROOT) || inside(out, config.dataDir)) {
      failureLog = '';
      throw new Error('Choose a backup folder outside the project and data folders.');
    }
    mkdirSync(out, { recursive: true, mode: 0o700 });
    key();
  }

  const accounts = await Accounts.open(config.dataDir, {
    turso: config.turso && { ...config.turso, logger },
    recovery: config.recovery && { key: config.recovery.key, logger },
  });
  const userId = async () => {
    const user = await accounts.find(need('user'));
    if (!user) throw new Error('There is no such account.');
    return user.id;
  };
  try {
    if (command === 'backup') {
      // Written line by line, so that a run that stops half way has said what it did.
      const log = (line) => {
        appendFileSync(path.join(out, 'backup.log'), `${new Date().toISOString()} ${scrub(line)}\n`);
        console.log(scrub(line));
      };
      const set = await makeSet(accounts, { key: key(), dir: out, keep: Number(values.keep) || 14, log });
      log(set.complete ? `Complete: ${set.folder}` : `INCOMPLETE, ${set.failed.length} business(es) failed: ${set.folder}`);
      if (!set.complete) process.exitCode = 1;
    } else if (command === 'restore-journal' || command === 'restore-central') {
      const scope = command.slice('restore-'.length);
      const { description, content } = readBackup(key(), need('file'));
      if (description.scope !== scope) throw new Error(`This file is a ${description.scope} backup, not a ${scope} backup.`);
      if (!accounts.journal) throw new Error('Set the journal database and RECOVERY_KEY.');
      console.log(await loadTables(scope === 'journal' ? accounts.journal.db : accounts.db, scope, content));
      if (scope === 'central') console.log(JSON.stringify(await recoverCentral(accounts, { since: description.createdAt }), null, 2));
    } else if (command === 'restore-book') {
      const id = await userId();
      const { description, content } = readBackup(key(), need('file'));
      if (description.scope !== 'book' || description.account !== (await accounts.uid(id))) throw new Error('This file is not a backup of that account.');
      const copy = path.join(tmpdir(), `gst-restore-${process.pid}.db`);
      writeFileSync(copy, content, { mode: 0o600 });
      try {
        await (await accounts.book(id)).restore(copy, { issued });
        await accounts.noteSecurity(id, 'backup restored');
      } finally {
        rmSync(copy, { force: true });
      }
      console.log('Restored.');
    } else if (command === 'restore-lost') {
      const options = { userId: await userId(), key: key(), file: need('file'), originalIsGone: values['original-is-gone'] };
      const result = await restoreLost(accounts, options);
      console.log(JSON.stringify(result, null, 2));
      console.log(result.alreadyDone ? 'This backup was already restored. Nothing was changed.' : 'Restored into a new database.');
    } else if (command === 'restore-copy') {
      const id = await userId();
      const { COPY_URL: url, COPY_TOKEN: authToken } = process.env;
      if (!url || !authToken) throw new Error('Set COPY_URL and COPY_TOKEN to the point-in-time copy.');
      const copy = path.join(tmpdir(), `gst-restore-${process.pid}.db`);
      const source = await connectToTurso({ url, authToken });
      let leaseDb;
      try {
        leaseDb = await connectToTurso({ url, authToken });
        if ((await source.get('SELECT user_id FROM _owner WHERE id = 1'))?.user_id !== id) throw new Error('That copy belongs to another account.');
        await snapshotBook(source, copy, { leaseDb });
        await (await accounts.book(id)).restore(copy);
        await accounts.noteSecurity(id, 'backup restored');
      } finally {
        await leaseDb?.close();
        await source.close();
        rmSync(copy, { force: true });
      }
      console.log('Restored.');
    } else if (command === 'recover-central') {
      const since = new Date(need('since'));
      if (Number.isNaN(since.getTime())) throw new Error('Give --since like 2026-12-28T10:00:00Z.');
      console.log(JSON.stringify(await recoverCentral(accounts, { since: since.toISOString() }), null, 2));
    } else if (command === 'verify') {
      if (!accounts.journal) throw new Error('Set RECOVERY_KEY.');
      for (const account of await accounts.journal.accounts()) {
        const result = await accounts.journal.verify(account);
        console.log(`${account}: ${result.ok ? 'ok' : result.reason}, ${result.length} entries`);
        if (!result.ok) process.exitCode = 1;
      }
    } else if (command === 'declare') {
      console.log(await declareRecovery(accounts, await userId(), need('reason'), { atLeast: Number(values['at-least']) || 1 }));
    } else {
      console.log(accounts.pool ? await accounts.pool.counts() : 'Local books have no limit.');
      const aside = 'SELECT b.name, q.reason FROM quarantined_slots q JOIN book_slots b ON b.id = q.slot_id ORDER BY b.id';
      if (accounts.pool) for (const { name, reason } of await accounts.db.all(aside)) console.log(`Set aside: ${name}, ${reason}`);
    }
  } finally {
    await accounts.close();
  }
}

main().catch((error) => {
  console.error(scrub(error.message));
  if (error.numbering) {
    console.error('Raise any number below that was passed after the backup was made, then run the command again with:');
    console.error(`  --last ${error.numbering.map((row) => `${row.document}:${row.fy}:${row.minimum}`).join(',')}`);
  }
  if (failureLog) {
    try {
      mkdirSync(failureLog, { recursive: true });
      appendFileSync(path.join(failureLog, 'backup.log'), `${new Date().toISOString()} FAILED: ${scrub(error.message)}\n`);
    } catch {
      console.error('The failure could not be written to backup.log.');
    }
  }
  process.exit(1);
});
