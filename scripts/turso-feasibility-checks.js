// Phase 7.0: tries the assumptions of the backup plan on three empty, throwaway databases.
// Each result is PASS, FAIL (the check itself could not be met) or FINDING (something the plan
// must take into account). Only what this run made is removed again.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DROP_BOOK, userObjects } from '../server/books/remote.js';
import { sameDatabase } from '../server/books/register.js';
import { redact } from '../server/books/secrets.js';
import { setVersion } from '../server/migrate.js';
import { createInvoice } from '../server/services/invoices.js';
import { takeNextNumber } from '../server/services/numbering.js';
import { recordPayment } from '../server/services/payments.js';
import { loadSampleData } from './fixtures/sample-book.js';
import { monthlySummary } from '../server/services/summary.js';
import { BOOK_STEPS, BOOK_VERSION } from '../server/store.js';
import { businessSchema } from '../server/validation.js';
import { todayInIndia } from '../shared/dates.js';
import * as lab from './turso-feasibility-lib.js';

const CHILD = fileURLToPath(new URL('./turso-feasibility-child.js', import.meta.url));
const BOOK_TABLES = [
  'activity',
  'refunds',
  'rate_confirmations',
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
];
const EXTRA = ['feas_gen', 'feas_canary_a', 'feas_canary_b', 'feas_lock', 'feas_kill', 'feas_marker'];
const KNOWN = {
  book: [
    ...BOOK_TABLES,
    'request_receipts',
    'skipped_numbers',
    'recovery_series',
    'maintenance',
    'data_generation',
    '_schema_version',
    '_owner',
    'invoice_balances',
    ...EXTRA,
    'feas_scratch',
  ],
  central: ['feas_marker', 'feas_checkpoint', 'feas_restore'],
  journal: ['feas_marker', 'feas_journal'],
};
const NAMES = ['central', 'book', 'journal'];

const ensure = (condition, message) => {
  if (!condition) throw new Error(message);
};

export async function runFeasibility({
  connect,
  databases,
  net = null,
  childEnv,
  invoices = 5000,
  pageSizes = [200, 1000, 5000],
  holdMs = 7000,
  log = () => {},
}) {
  const all = NAMES.map((name) => databases[name]);
  ensure(
    all.every((one, index) => all.slice(index + 1).every((other) => !sameDatabase(one.url, other.url))),
    'Three different databases are needed.',
  );
  const open = (name) => connect({ url: databases[name].url, authToken: databases[name].token });

  // Nothing is changed unless all three are empty.
  for (const name of NAMES) {
    const db = await open(name);
    try {
      if ((await userObjects(db)).length) return { refused: true, which: name };
    } finally {
      await db.close();
    }
  }

  const results = [];
  const measurements = {};
  let group = '';
  const record = (status, name, note = '', ms = 0) => {
    results.push({ group, status, name, note, ms });
    log(`${status.padEnd(7)} [${group}] ${name}${ms ? ` (${ms} ms)` : ''}${note ? `: ${note}` : ''}`);
  };
  const check = async (name, work) => {
    const started = Date.now();
    try {
      const outcome = await work();
      if (outcome?.finding) record('FINDING', name, outcome.finding, Date.now() - started);
      else record('PASS', name, typeof outcome === 'string' ? outcome : '', Date.now() - started);
    } catch (error) {
      record('FAIL', name, redact(`${error.code ?? error.name}: ${error.message}`, all), Date.now() - started);
    }
  };
  const section = async (title, work) => {
    group = title;
    const before = net?.totals();
    const started = Date.now();
    try {
      await work();
    } catch (error) {
      record('FAIL', 'the section stopped early', redact(`${error.code ?? error.name}: ${error.message}`, all));
    }
    const after = net?.totals();
    measurements[`usage: ${title}`] = {
      ms: Date.now() - started,
      ...(after && {
        requests: after.requests - before.requests,
        rowsRead: after.reported ? after.rowsRead - before.rowsRead : 'not reported',
        rowsWritten: after.reported ? after.rowsWritten - before.rowsWritten : 'not reported',
      }),
    };
  };

  const dir = mkdtempSync(path.join(tmpdir(), 'gst-feasibility-'));
  const run = randomBytes(16).toString('hex');
  const key = randomBytes(32);
  const handles = {};
  const extra = [];
  const marked = [];
  const today = todayInIndia();

  try {
    for (const name of NAMES) {
      handles[name] = await open(name);
      // Fails if a second run got here first. Then that database is not marked and not cleaned.
      await handles[name].transaction(async (tx) => {
        await tx.exec('CREATE TABLE feas_marker (run TEXT NOT NULL) STRICT');
        await tx.run('INSERT INTO feas_marker (run) VALUES (?)', [run]);
      });
      marked.push(name);
    }
    const { book, central, journal } = handles;
    const second = await open('book');
    extra.push(second);

    await section('setup', async () => {
      await check('the real book schema and the sample data', async () => {
        await book.transaction(async (tx) => {
          let version = 0;
          while (version !== BOOK_VERSION) version = await BOOK_STEPS[version](tx);
          await setVersion(tx, version);
        });
        await loadSampleData(book, today);
      });
      await check('generation triggers on every table', async () => {
        await book.transaction((tx) =>
          tx.exec(`CREATE TABLE feas_canary_a (id INTEGER PRIMARY KEY, v INTEGER NOT NULL) STRICT;
            CREATE TABLE feas_canary_b (id INTEGER PRIMARY KEY, v INTEGER NOT NULL) STRICT;
            INSERT INTO feas_canary_a VALUES (1, 0); INSERT INTO feas_canary_b VALUES (1, 0);
            CREATE TABLE feas_lock (id INTEGER PRIMARY KEY, locked INTEGER NOT NULL) STRICT; INSERT INTO feas_lock VALUES (1, 0);
            CREATE TABLE feas_kill (note TEXT NOT NULL) STRICT`),
        );
        await book.transaction((tx) => tx.exec(lab.generationSql([...BOOK_TABLES, 'feas_canary_a', 'feas_canary_b'])));
      });
    });

    const customer = await book.get("SELECT id, state_code AS stateCode FROM customers WHERE address <> '' ORDER BY id LIMIT 1");
    const invoiceInput = () => ({
      customerId: customer.id,
      invoiceDate: today,
      dueDate: today,
      placeOfSupply: customer.stateCode,
      shipTo: '',
      reverseCharge: 'no',
      notes: '',
      terms: '',
      lines: [
        {
          itemId: null,
          description: 'Feasibility',
          hsnSac: '4802',
          unit: 'NOS',
          qtyMilli: 1000,
          pricePaise: 10000,
          discountType: 'percent',
          discountValue: 0,
          rateBp: 1800,
        },
      ],
    });
    let canary = 0;
    const bump = (db) =>
      db.transaction(async (tx) => {
        const next = ++canary;
        await tx.run('UPDATE feas_canary_a SET v = ?', [next]);
        await tx.run('UPDATE feas_canary_b SET v = ?', [next]);
      });
    const snapshot = (name, options = {}) => lab.exportSnapshot(book, { file: path.join(dir, `${name}.db`), ...options });

    await section('generation counter', async () => {
      const generation = async () => (await book.get('SELECT n FROM feas_gen')).n;
      await check('a real invoice keeps its own row id and raises the generation', async () => {
        const before = await generation();
        const invoice = await createInvoice(second, invoiceInput(), today);
        const stored = await book.get('SELECT id FROM invoices WHERE number = ?', [invoice.number]);
        ensure(stored.id === invoice.id, 'The triggers changed the row id the app relies on.');
        return `+${(await generation()) - before} for one invoice with one line`;
      });
      await check('a payment raises the generation', async () => {
        const before = await generation();
        const invoice = await createInvoice(second, invoiceInput(), today);
        await recordPayment(second, { invoiceId: invoice.id, paymentDate: today, amountPaise: 100, mode: 'cash', reference: '' }, today);
        ensure((await generation()) > before, 'It did not move.');
      });
      await check('a rolled back change does not raise it', async () => {
        const before = await generation();
        await book
          .transaction(async (tx) => {
            await tx.run('UPDATE feas_canary_a SET v = v');
            throw new Error('stop');
          })
          .catch((error) => ensure(error.message === 'stop', error.message));
        ensure((await generation()) === before, 'It moved.');
      });
      await check('it cannot be lowered', async () => {
        await book.run('UPDATE feas_gen SET n = 0').then(
          () => ensure(false, 'It was lowered.'),
          () => {},
        );
      });
    });

    await section('snapshot consistency', async () => {
      await check('a quiet book gives the same copy twice', async () => {
        const one = await snapshot('quiet-1');
        const two = await snapshot('quiet-2');
        ensure(one.accepted && two.accepted, [...one.changed, ...one.problems, ...two.changed, ...two.problems].join(', '));
        ensure(lab.digest(path.join(dir, 'quiet-1.db')) === lab.digest(path.join(dir, 'quiet-2.db')), 'The copies differ.');
      });
      const writeMidway = (name) => async (table) => {
        if (table === 'feas_canary_a' && name) await bump(second);
      };
      await check('negative control: without the guard, a write midway gives a mixed copy', async () => {
        const result = await snapshot('unguarded', { guard: false, afterTable: writeMidway(true) });
        ensure(result.problems.includes('the paired rows differ'), 'The test did not notice the mix, so it proves nothing.');
      });
      await check('with the guard, the same write is rejected and leaves no file', async () => {
        const result = await snapshot('guarded', { afterTable: writeMidway(true) });
        ensure(!result.accepted && result.changed.includes('data'), 'It was accepted.');
        ensure(!existsSync(path.join(dir, 'guarded.db')) && !existsSync(path.join(dir, 'guarded.db.partial')), 'A file was left behind.');
      });
      await check('with writes running all the time, no accepted copy is mixed', async () => {
        let writing = true;
        const writes = { saved: 0, failed: {} };
        const writer = (async () => {
          while (writing) {
            try {
              await bump(second);
              await createInvoice(second, invoiceInput(), today);
              writes.saved += 2;
            } catch (error) {
              writes.failed[lab.errorCode(error)] = (writes.failed[lab.errorCode(error)] ?? 0) + 1;
            }
            await lab.sleep(20);
          }
        })();
        const outcome = { accepted: 0, rejected: 0, errors: {} };
        try {
          for (let attempt = 0; attempt < 5; attempt++) {
            try {
              const result = await snapshot(`busy-${attempt}`);
              outcome[result.accepted ? 'accepted' : 'rejected']++;
              ensure(!result.accepted || !result.problems.length, 'A mixed copy was accepted.');
            } catch (error) {
              if (error.message === 'A mixed copy was accepted.') throw error;
              outcome.errors[lab.errorCode(error)] = (outcome.errors[lab.errorCode(error)] ?? 0) + 1;
            }
          }
        } finally {
          writing = false;
          await writer;
        }
        measurements.concurrent = { ...outcome, writes };
        ensure(writes.saved > 0, 'No write got through, so nothing was tested.');
        return JSON.stringify(measurements.concurrent);
      });
      await check('a pause in writing lets a copy through', async () => {
        const result = await snapshot('paused');
        ensure(result.accepted, [...result.changed, ...result.problems].join(', '));
      });
      await check('a read right after a write on another connection sees it', async () => {
        let stale = 0;
        for (let round = 0; round < 30; round++) {
          await retry(() => bump(second));
          if ((await book.get('SELECT v FROM feas_canary_b')).v !== canary) stale++;
        }
        ensure(!stale, `${stale} of 30 reads were stale.`);
        return '30 of 30 fresh';
      });
      await check('a lost connection midway leaves no file, and a new try works', async () => {
        await snapshot('dropped', {
          afterTable: async (table) => {
            if (table === 'invoices') throw Object.assign(new Error('injected'), { kind: 'network' });
          },
        }).then(
          () => ensure(false, 'It carried on.'),
          (error) => ensure(error.message === 'injected', error.message),
        );
        ensure(!existsSync(path.join(dir, 'dropped.db')) && !existsSync(path.join(dir, 'dropped.db.partial')), 'A file was left behind.');
        ensure((await snapshot('dropped')).accepted, 'The retry was rejected.');
      });
    });

    await section('schema change detection', async () => {
      await check('the server reports its schema version', async () =>
        (await lab.readState(book)).cookie === null
          ? { finding: 'PRAGMA schema_version is not available, so only the schema text can be compared.' }
          : 'available',
      );
      for (const [name, sql] of [
        ['a new table', 'CREATE TABLE feas_scratch (id INTEGER PRIMARY KEY, v TEXT) STRICT'],
        ['a new column', 'ALTER TABLE feas_scratch ADD COLUMN w TEXT'],
        ['a new index', 'CREATE INDEX feas_scratch_v ON feas_scratch (v)'],
        ['a dropped table', 'DROP TABLE feas_scratch'],
      ]) {
        await check(`${name} during a copy is rejected`, async () => {
          const result = await snapshot('schema', { afterTable: async (table) => table === 'items' && (await book.exec(sql)) });
          ensure(!result.accepted && result.changed.includes('schema'), 'It was accepted.');
        });
      }
      await check('a trigger removed, data changed and the trigger put back', async () => {
        const trigger = (await book.get("SELECT sql FROM sqlite_master WHERE name = 'feas_g_feas_canary_b_update'")).sql;
        const result = await snapshot('sneaky', {
          afterTable: async (table) => {
            if (table !== 'items') return;
            await book.exec('DROP TRIGGER feas_g_feas_canary_b_update');
            await book.run('UPDATE feas_canary_b SET v = v + 1000');
            await book.exec(trigger);
          },
        });
        // Put the pair right again, after the copy, so that later copies are consistent.
        await book.run('UPDATE feas_canary_b SET v = v - 1000');
        if (result.accepted) return { finding: 'This goes unnoticed. Changing triggers by hand must be done under the maintenance lock.' };
        return `rejected: ${result.changed.join(', ')}`;
      });
    });

    await section('write lock and interrupted work', async () => {
      const guarded = (db) =>
        db.transaction(async (tx) => {
          ensure(!(await tx.get('SELECT locked FROM feas_lock')).locked, 'locked');
          await tx.run("INSERT INTO feas_kill (note) VALUES ('guarded write')");
        });
      await check('a lock set while a write is running waits for it', async () => {
        const slow = book.transaction(async (tx) => {
          await tx.run("INSERT INTO feas_kill (note) VALUES ('in flight')");
          await lab.sleep(1500);
        });
        await lab.sleep(300);
        const lock = await lab.retryBusy(() => second.run('UPDATE feas_lock SET locked = 1'));
        await slow;
        // Judged by the time it waited: over a network, two replies can arrive in either order.
        ensure(lock.waitedMs >= 1000, `The lock did not wait: ${lock.waitedMs} ms.`);
        measurements.lockWait = { waitedMs: lock.waitedMs, attempts: lock.attempts, firstError: lock.firstError };
        return lock.firstError
          ? { finding: `The server answers ${lock.firstError} and does not queue, so the app must retry (${lock.attempts} attempts, ${lock.waitedMs} ms).` }
          : `queued for ${lock.waitedMs} ms`;
      });
      await check('a guarded write is refused while locked', async () => {
        await guarded(book).then(
          () => ensure(false, 'It was saved.'),
          (error) => ensure(error.message === 'locked', error.message),
        );
        await second.run('UPDATE feas_lock SET locked = 0');
        await guarded(book);
      });
      await check('a restore whose lease was taken over can no longer switch', async () => {
        await central.exec(
          "CREATE TABLE feas_restore (id INTEGER PRIMARY KEY, lease TEXT NOT NULL, state TEXT NOT NULL) STRICT; INSERT INTO feas_restore VALUES (1, 'first', 'verified')",
        );
        ensure(
          (await central.run("UPDATE feas_restore SET lease = 'recovery', state = 'aborted' WHERE id = 1 AND lease = 'first'")).changes === 1,
          'Takeover failed.',
        );
        ensure(
          (await central.run("UPDATE feas_restore SET state = 'switched' WHERE id = 1 AND lease = 'first' AND state = 'verified'")).changes === 0,
          'The old holder switched.',
        );
      });
      for (const [label, waitMs] of [
        ['with nobody waiting', 0],
        ['with another writer waiting', 1000],
      ]) {
        await check(`a write transaction idle for ${holdMs} ms, ${label}`, async () => {
          const holder = book
            .transaction(async (tx) => {
              await tx.run("INSERT INTO feas_kill (note) VALUES ('slow')");
              await lab.sleep(holdMs);
            })
            .then(
              () => 'saved',
              (error) => `ended with ${lab.errorCode(error)}`,
            );
          let other = 'none';
          if (waitMs) {
            await lab.sleep(waitMs);
            other = await lab
              .retryBusy(() => second.run("INSERT INTO feas_kill (note) VALUES ('waiter')"))
              .then(
                (result) => `saved after ${result.waitedMs} ms`,
                (error) => `failed with ${lab.errorCode(error)}`,
              );
          }
          return { finding: `holder ${await holder}; other writer ${other}` };
        });
      }
      await check(`a read transaction open for ${holdMs} ms`, async () => {
        const outcome = await book
          .transaction(async (tx) => {
            await tx.get('SELECT v FROM feas_canary_a');
            await lab.sleep(holdMs);
            await tx.get('SELECT v FROM feas_canary_a');
          }, 'read')
          .then(
            () => 'still usable',
            (error) => `ended with ${lab.errorCode(error)}`,
          );
        return { finding: outcome };
      });
      await check('a process killed in the middle of a write saves nothing and frees the database', async () => {
        const child = spawn(process.execPath, [CHILD], { env: { ...process.env, ...childEnv(databases.book) }, stdio: ['ignore', 'pipe', 'pipe'] });
        const exited = new Promise((resolve) => child.on('exit', resolve));
        let errors = '';
        child.stderr.on('data', (chunk) => (errors += chunk));
        const holding = new Promise((resolve, reject) => {
          child.stdout.on('data', (chunk) => String(chunk).includes('holding') && resolve());
          child.on('exit', () => reject(new Error(redact(`The process ended early. ${errors.slice(0, 300)}`, all))));
          setTimeout(() => reject(new Error('The process never reached its write.')), 30_000).unref();
        });
        try {
          await holding;
        } finally {
          child.kill('SIGKILL');
          await exited;
        }
        const after = await lab.retryBusy(() => second.run("INSERT INTO feas_kill (note) VALUES ('after the kill')"), { forMs: 60_000 });
        ensure(!(await book.get("SELECT 1 FROM feas_kill WHERE note = 'from the killed process'")), 'The unfinished write was saved.');
        measurements.freedAfterKill = { waitedMs: after.waitedMs, firstError: after.firstError };
        return `another write succeeded after ${after.waitedMs} ms`;
      });
      if (!net) {
        record('FINDING', 'lost replies on the network', 'not tried: needs a real Turso database');
        return;
      }
      await check('a lost reply to COMMIT is reported as unknown, and the row is there', async () => {
        net.loseReply('COMMIT');
        const error = await book
          .transaction((tx) => tx.run("INSERT INTO feas_kill (note) VALUES ('lost reply')"))
          .then(
            () => null,
            (problem) => problem,
          )
          .finally(net.disarm);
        ensure(error?.commitUnknown, `Expected an unknown commit, got ${error ? lab.errorCode(error) : 'success'}.`);
        ensure(await second.get("SELECT 1 FROM feas_kill WHERE note = 'lost reply'"), 'The row is missing.');
      });
      await check('a COMMIT that was never sent saves nothing', async () => {
        net.loseRequest('COMMIT');
        const error = await book
          .transaction((tx) => tx.run("INSERT INTO feas_kill (note) VALUES ('never sent')"))
          .then(
            () => null,
            (problem) => problem,
          )
          .finally(net.disarm);
        ensure(error, 'It reported success.');
        const after = await lab.retryBusy(() => second.run("INSERT INTO feas_kill (note) VALUES ('after unsent')"), { forMs: 60_000 });
        ensure(!(await second.get("SELECT 1 FROM feas_kill WHERE note = 'never sent'")), 'It was saved.');
        return `the database was free again after ${after.waitedMs} ms`;
      });
    });

    await section('journal and checkpoints', async () => {
      const witnessFile = path.join(dir, 'witness.json');
      const save = async (entry) => {
        await central.run('INSERT OR REPLACE INTO feas_checkpoint (id, seq, mac) VALUES (1, ?, ?)', [entry.seq, entry.mac]);
        writeFileSync(witnessFile, JSON.stringify(entry));
      };
      const inCentral = () => central.get('SELECT seq, mac FROM feas_checkpoint WHERE id = 1');
      const rewind = async (to) => {
        // Stands in for restoring an older copy of the journal. It is not a real point-in-time restore.
        const triggers = await journal.all("SELECT name, sql FROM sqlite_master WHERE type = 'trigger'");
        for (const { name } of triggers) await journal.exec(`DROP TRIGGER ${name}`);
        await journal.run('DELETE FROM feas_journal WHERE seq > ?', [to]);
        for (const { sql } of triggers) await journal.exec(sql);
      };
      await journal.transaction((tx) => tx.exec(lab.JOURNAL_SQL));
      await central.exec('CREATE TABLE feas_checkpoint (id INTEGER PRIMARY KEY, seq INTEGER NOT NULL, mac TEXT NOT NULL) STRICT');
      const other = await open('journal');
      extra.push(other);

      await check('twenty appends from two connections make one unbroken chain', async () => {
        const started = Date.now();
        await Promise.all(
          [journal, other].map(async (db) => {
            for (let n = 0; n < 10; n++) await lab.append(db, key, 'event', `n${n}`);
          }),
        );
        const outcome = await lab.verifyJournal(journal, key);
        ensure(outcome.ok && outcome.length === 20, JSON.stringify(outcome));
        measurements.journalAppendMs = Math.round((Date.now() - started) / 20);
        return `about ${measurements.journalAppendMs} ms per append`;
      });
      await check('entries cannot be edited or deleted', async () => {
        for (const sql of ["UPDATE feas_journal SET detail = 'x' WHERE seq = 1", 'DELETE FROM feas_journal WHERE seq = 1']) {
          await journal.run(sql).then(
            () => ensure(false, `It allowed: ${sql}`),
            () => {},
          );
        }
      });
      await check('a journal rolled back past the checkpoint is noticed, also after new entries', async () => {
        await save(await lab.append(journal, key, 'reserve', 'invoice 41'));
        await rewind(20);
        ensure((await lab.verifyJournal(journal, key, [await inCentral()])).reason === 'rolled back', 'Not noticed.');
        await lab.append(journal, key, 'event', 'written after the rollback');
        ensure((await lab.verifyJournal(journal, key, [JSON.parse(readFileSync(witnessFile, 'utf8'))])).reason === 'forked', 'The fork was not noticed.');
      });
      await check('a rollback of entries made after the last checkpoint', async () => {
        const head = await lab.append(journal, key, 'reserve', 'invoice 42');
        await save(head);
        await lab.append(journal, key, 'reserve', 'invoice 43');
        await lab.append(journal, key, 'reserve', 'invoice 44');
        await rewind(head.seq);
        const outcome = await lab.verifyJournal(journal, key, [await inCentral()]);
        ensure(outcome.ok, `Noticed: ${outcome.reason}`);
        return { finding: 'NOT noticed. A periodic checkpoint is not enough: invoices 43 and 44 would be issued again.' };
      });
      await check('with a checkpoint after every reservation, the same rollback is noticed', async () => {
        const head = await lab.append(journal, key, 'reserve', 'invoice 45');
        await save(head);
        const started = Date.now();
        await save(await lab.append(journal, key, 'reserve', 'invoice 46'));
        measurements.reserveAndCheckpointMs = Date.now() - started;
        await rewind(head.seq);
        ensure((await lab.verifyJournal(journal, key, [await inCentral()])).reason === 'rolled back', 'Not noticed.');
        return `reservation plus checkpoint took ${measurements.reserveAndCheckpointMs} ms`;
      });
      await check('the journal and every checkpoint rolled back together', async () => {
        const rows = await journal.all('SELECT seq, mac FROM feas_journal ORDER BY seq');
        await rewind(rows.length - 1);
        await save(rows.at(-2));
        ensure((await lab.verifyJournal(journal, key, [await inCentral()])).ok, 'Noticed.');
        return { finding: 'NOT noticed, as expected. A restore of these must be declared by the operator, and then a new series is required.' };
      });
    });

    await section('large database export', async () => {
      const load = async (from, to) => {
        await book.transaction(async (tx) => {
          await tx.run(
            `INSERT INTO invoices (id, number, fy, seq, invoice_date, due_date, customer_id, supplier_json, customer_json, customer_name,
                customer_gstin, place_of_supply, is_inter_state, gross, discount, taxable, cgst, sgst, igst, round_off, total)
             WITH RECURSIVE n(i) AS (SELECT ? UNION ALL SELECT i + 1 FROM n WHERE i < ?)
             SELECT 1000000 + i, printf('BLK/%d', i), '25-26', i, '2025-05-01', '2025-05-16', ?, printf('%.300c', 'x'), printf('%.200c', 'y'),
                'Bulk customer', '', '27', 0, 100000, 0, 100000, 9000, 9000, 0, 0, 118000 FROM n`,
            [from, to, customer.id],
          );
          await tx.run(
            `INSERT INTO invoice_lines (invoice_id, position, description, hsn_sac, unit, qty_milli, price_paise, discount_type, discount_value,
                rate_bp, gross, discount, taxable, cgst, sgst, igst, total)
             SELECT i.id, p.n, 'Stainless steel water bottle, one litre', '7323', 'PCS', 2000, 10000, 'percent', 0, 1800, 20000, 0, 20000, 1800, 1800, 0, 23600
             FROM invoices i, (SELECT 1 AS n UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4 UNION ALL SELECT 5) p
             WHERE i.id BETWEEN ? AND ?`,
            [1000000 + from, 1000000 + to],
          );
        });
      };
      const size = async () => (await book.get('SELECT page_count * page_size AS bytes FROM pragma_page_count(), pragma_page_size()')).bytes;
      await check(`loading ${invoices} invoices with 5 lines each`, async () => {
        const sizeBefore = await size();
        const batches = [];
        for (let from = 1; from <= invoices; from += 500) {
          const written = net?.totals().rowsWritten;
          const started = Date.now();
          await load(from, Math.min(from + 499, invoices));
          batches.push({ ms: Date.now() - started, rowsWritten: net ? net.totals().rowsWritten - written : null });
        }
        const sizeAfter = await size();
        measurements.load = {
          invoices,
          batches: batches.length,
          slowestBatchMs: Math.max(...batches.map((batch) => batch.ms)),
          rowsWrittenFirstBatch: batches[0].rowsWritten,
          sizeBefore,
          sizeAfter,
          bytesPerInvoice: Math.round((sizeAfter - sizeBefore) / invoices),
        };
        return JSON.stringify(measurements.load);
      });
      for (const pageSize of pageSizes) {
        await check(`paged export, ${pageSize} rows a page`, async () => {
          const file = path.join(dir, `large-${pageSize}.db`);
          const result = await snapshot(`large-${pageSize}`, { pageSize });
          ensure(result.accepted, [...result.changed, ...result.problems].join(', '));
          measurements[`export ${pageSize}`] = {
            ms: result.ms,
            pages: result.pages,
            rows: result.rows,
            largestPageKB: Math.round(result.largestPageBytes / 1024),
            peakRssMB: Math.round(result.peakRssBytes / 1e6),
            fileMB: +(statSync(file).size / 1e6).toFixed(1),
          };
          return JSON.stringify(measurements[`export ${pageSize}`]);
        });
      }
      await check('one single query for every invoice line', async () => {
        const started = Date.now();
        try {
          const rows = await book.all('SELECT * FROM invoice_lines');
          return `${rows.length} rows in ${Date.now() - started} ms`;
        } catch (error) {
          return { finding: `failed with ${lab.errorCode(error)} after ${Date.now() - started} ms, so paging is required` };
        }
      });
    });

    await section('recovery invoice numbers', async () => {
      const prefix = lab.recoveryPrefix('invoice', today);
      const fy = (await book.get("SELECT fy FROM counters WHERE document = 'invoice' ORDER BY fy DESC LIMIT 1")).fy;
      const attempt = async (number, seq) => {
        await book
          .transaction(async (tx) => {
            await tx.run(
              `INSERT INTO invoices (number, fy, seq, invoice_date, due_date, customer_id, supplier_json, customer_json, customer_name, customer_gstin,
               place_of_supply, is_inter_state, gross, discount, taxable, cgst, sgst, igst, round_off, total)
             SELECT ?, ?, ?, ?, ?, customer_id, supplier_json, customer_json, customer_name, customer_gstin, place_of_supply, is_inter_state,
               0, 0, 0, 0, 0, 0, 0, 0 FROM invoices WHERE fy = ? ORDER BY seq LIMIT 1`,
              [number, fy, seq, today, today, fy],
            );
            throw new Error('undo');
          })
          .catch((error) => {
            if (error.message !== 'undo') throw error;
          });
      };
      const highest = (await book.get('SELECT MAX(seq) AS n FROM invoices WHERE fy = ?', [fy])).n;
      await check('a new series cannot restart at 1', async () => {
        await attempt(`${prefix}/${fy}/0001`, 1).then(
          () => ensure(false, 'UNIQUE (fy, seq) did not stop it.'),
          (error) => ensure(error.kind === 'constraint', error.message),
        );
      });
      await check('an issued number cannot be used twice', async () => {
        const taken = (await book.get('SELECT number FROM invoices WHERE fy = ? ORDER BY seq LIMIT 1', [fy])).number;
        await attempt(taken, highest + 1).then(
          () => ensure(false, 'It was accepted.'),
          (error) => ensure(error.kind === 'constraint', error.message),
        );
      });
      await check('a new series that continues above the highest number is accepted', async () => {
        const number = `${prefix}/${fy}/${String(highest + 1).padStart(4, '0')}`;
        ensure(`${prefix}/${fy}/99999`.length <= 16, 'Five digits would not fit in 16 characters.');
        await attempt(number, highest + 1);
        await book
          .transaction(async (tx) => {
            const next = await takeNextNumber(tx, 'invoice', prefix, today);
            ensure(next.number === number, `The app's own numbering gave ${next.number}.`);
            throw new Error('undo');
          })
          .catch((error) => {
            if (error.message !== 'undo') throw error;
          });
        return number;
      });
      await check('users cannot type a reserved recovery prefix today', async () => {
        const shape = businessSchema.shape ?? businessSchema.def?.in?.shape;
        const field = shape.invoicePrefix.safeParse(prefix);
        return field.success ? { finding: `They can: "${prefix}" passes today's validation, so Phase 7.3 must refuse it.` } : 'refused';
      });
      await check('the monthly document summary with two series', async () => {
        const month = today.slice(0, 7);
        await createInvoice(book, invoiceInput(), today);
        await book.run('UPDATE business SET invoice_prefix = ?', [prefix]);
        await createInvoice(book, invoiceInput(), today);
        const summary = await monthlySummary(book, month);
        const section = Object.values(summary)
          .flat()
          .find((entry) => entry?.id === 'documents');
        const row = section.rows.find((entry) => entry.kind === 'Invoices');
        return row.first.split('/')[0] === row.last.split('/')[0]
          ? 'one series'
          : { finding: `It reports one range from ${row.first} to ${row.last}, so it must list each series.` };
      });
    });

    measurements.finalSizeBytes = {};
    for (const name of NAMES) {
      measurements.finalSizeBytes[name] = (
        await handles[name].get('SELECT page_count * page_size AS bytes FROM pragma_page_count(), pragma_page_size()').catch(() => ({ bytes: null }))
      ).bytes;
    }
  } finally {
    group = 'cleanup';
    for (const db of extra) await db.close().catch(() => {});
    for (const name of NAMES) {
      await handles[name]?.close().catch(() => {});
      if (!marked.includes(name)) continue;
      await check(`cleanup of the ${name} database`, async () => {
        const db = await open(name);
        try {
          // A killed or abandoned write can hold the database for a while, so wait for it.
          await lab.retryBusy(
            () =>
              db.transaction(async (tx) => {
                const objects = await tx.all("SELECT type, name, tbl_name FROM sqlite_master WHERE lower(substr(name, 1, 7)) NOT IN ('sqlite_', 'libsql_')");
                const unknown = objects.filter((object) => !KNOWN[name].includes(object.tbl_name));
                ensure(!unknown.length, `It holds things this run did not make, so it was left as it is: ${unknown.map((object) => object.name).join(', ')}`);
                ensure((await tx.get('SELECT run FROM feas_marker'))?.run === run, 'Its marker is not from this run, so it was left as it is.');
                const own = KNOWN[name].filter((table) => table.startsWith('feas_'));
                const drop = own.map((table) => `DROP TABLE IF EXISTS ${table}`).join(';\n');
                await tx.exec(name === 'book' ? `${DROP_BOOK};\n${drop}` : drop);
              }),
            { forMs: 60_000 },
          );
          ensure(!(await userObjects(db)).length, 'Something is still there.');
        } finally {
          await db.close();
        }
      });
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
  return { refused: false, results, measurements };

  async function retry(work) {
    return (await lab.retryBusy(work)).value;
  }
}
