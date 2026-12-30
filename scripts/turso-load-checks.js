// The load check itself. turso-load-check.js runs it on Turso; a test runs it on local stand-ins.
import { randomBytes, randomUUID } from 'node:crypto';
import { userObjects } from '../server/books/remote.js';
import { redact } from '../server/books/secrets.js';
import { setVersion } from '../server/migrate.js';
import { Journal } from '../server/recovery/journal.js';
import { withRequest } from '../server/recovery/numbering.js';
import { createInvoice } from '../server/services/invoices.js';
import { loadSampleData } from './fixtures/sample-book.js';
import { BOOK_STEPS, BOOK_VERSION } from '../server/store.js';
import { todayInIndia } from '../shared/dates.js';
import { errorCode, retryBusy, sleep } from './turso-feasibility-lib.js';
import { removeLoadDatabase } from './turso-load-ownership.js';

/** A check that cannot go on, because the database did not become free again. */
class Stopped extends Error {}

const ensure = (condition, message) => {
  if (!condition) throw new Error(message);
};
const describe = (error) => (error ? `${errorCode(error)}${error.commitUnknown ? ' (commit unknown)' : ''}: ${error.message}` : 'it succeeded');
/** Safe to send again with the same request key: refused as busy, or nobody knows whether it was saved. */
const canRepeat = (error) => error.kind === 'busy' || error.kind === 'network';

/** Run all the work at once and time each piece. */
async function together(net, count, work) {
  const before = net.totals();
  const times = [];
  const failures = {};
  const started = Date.now();
  await Promise.all(
    Array.from({ length: count }, async (unused, index) => {
      const from = Date.now();
      try {
        await work(index);
        times.push(Date.now() - from);
      } catch (error) {
        const code = errorCode(error);
        failures[code] = (failures[code] ?? 0) + 1;
      }
    }),
  );
  const after = net.totals();
  times.sort((a, b) => a - b);
  return {
    users: count,
    succeeded: times.length,
    failures,
    averageMs: times.length ? Math.round(times.reduce((sum, ms) => sum + ms, 0) / times.length) : null,
    p95Ms: times.length ? times[Math.max(0, Math.ceil(times.length * 0.95) - 1)] : null,
    wallMs: Date.now() - started,
    requests: after.requests - before.requests,
    rowsRead: after.rowsRead - before.rowsRead,
    rowsWritten: after.rowsWritten - before.rowsWritten,
  };
}

/**
 * `databases` holds the three {url, authToken}. `open(options)` connects. `net` counts requests
 * and, when `net.canFail`, loses them on purpose. `onResult` gets the whole report so far.
 */
export async function runLoadCheck({ databases, open: connect, net, levels, onResult = () => {}, onStart = () => {} }) {
  const all = Object.values(databases).map(({ url, authToken }) => ({ url, token: authToken }));
  const opened = [];
  const open = async (name, extra = {}) => {
    const db = await connect({ ...databases[name], ...extra });
    opened.push(db);
    return db;
  };
  const results = [];
  const measurements = { sameBusiness: [], differentBusinesses: [] };
  const run = randomBytes(16).toString('hex');
  const today = todayInIndia();
  let mine = false;
  let cleaned = false;
  let halted = false;
  let refused = null;
  const report = () => ({ run, today, levels, measurements, results, cleaned });

  const record = (status, name, note = '') => {
    results.push({ status, name, note: redact(note, all) });
    onResult(report(), results.at(-1));
  };
  const check = async (name, work) => {
    if (halted) return record('SKIPPED', name, 'an earlier check left the database busy');
    try {
      const outcome = await work();
      record(outcome?.finding ? 'FINDING' : 'PASS', name, outcome?.finding ?? (typeof outcome === 'string' ? outcome : ''));
    } catch (error) {
      if (error instanceof Stopped) halted = true;
      record('FAIL', name, describe(error));
    }
  };

  /** Wait until a write gets through again. Waiting at the server is safe with a long timeout. */
  const free = async (name = 'book') => {
    const db = await open(name, { lockTimeoutMs: 120_000 });
    for (let attempt = 1; attempt <= 3; attempt++) {
      const from = Date.now();
      try {
        await db.transaction((tx) => tx.get('SELECT 1'));
        return Date.now() - from;
      } catch (error) {
        if (!canRepeat(error) || attempt === 3) throw new Stopped(`the database did not become free: ${describe(error)}`);
        await sleep(5000);
      }
    }
  };

  try {
    const [central, book, journalDb] = [await open('central'), await open('book'), await open('journal')];
    for (const [name, db] of Object.entries({ central, book, journal: journalDb })) {
      if ((await userObjects(db)).length) {
        refused = name;
        return { ...report(), refused };
      }
    }
    mine = true;
    onStart(run);
    for (const db of [central, book, journalDb]) {
      await db.transaction(async (tx) => {
        await tx.exec('CREATE TABLE load_marker (run TEXT NOT NULL) STRICT');
        await tx.run('INSERT INTO load_marker (run) VALUES (?)', [run]);
      });
    }
    await book.transaction(async (tx) => {
      let version = 0;
      while (version !== BOOK_VERSION) version = await BOOK_STEPS[version](tx);
      await setVersion(tx, version);
    });
    await loadSampleData(book, today);
    await central.exec(`CREATE TABLE journal_checkpoints (account TEXT PRIMARY KEY, n INTEGER NOT NULL, mac TEXT NOT NULL) STRICT;
      CREATE TABLE deleted_accounts (account TEXT PRIMARY KEY, deleted_at TEXT NOT NULL) STRICT;
      CREATE TABLE load_probe (n INTEGER) STRICT`);
    const key = randomBytes(32);
    const journal = new Journal({ db: journalDb, central, key });
    await journal.install();

    const customer = await book.get("SELECT id, state_code AS stateCode FROM customers WHERE address <> '' ORDER BY id LIMIT 1");
    const input = {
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
          description: 'Load',
          hsnSac: '4802',
          unit: 'NOS',
          qtyMilli: 1000,
          pricePaise: 10000,
          discountType: 'percent',
          discountValue: 0,
          rateBp: 1800,
        },
      ],
    };
    const invoice = (db, ledgerJournal, account, requestId) =>
      withRequest({ ledger: { journal: ledgerJournal, account }, requestId, payload: input }, () => createInvoice(db, input, today));
    const account = 'load-business';
    const unique = async () => {
      const doubled = await book.all('SELECT number FROM invoices GROUP BY number HAVING COUNT(*) > 1');
      const reserved = await journalDb.all(
        "SELECT fy, seq FROM events WHERE account = ? AND kind = 'reserve' GROUP BY fy, seq HAVING COUNT(DISTINCT request_id) > 1",
        [account],
      );
      return doubled.length + reserved.length;
    };

    await check('a write request that was given up while it waited', async () => {
      const [holder, waiter, next] = [await open('central'), await open('central', { lockTimeoutMs: 1500 }), await open('central', { lockTimeoutMs: 120_000 })];
      let waited;
      await holder.transaction(async (tx) => {
        await tx.run('INSERT INTO load_probe (n) VALUES (1)');
        waited = await waiter
          .transaction((other) => other.run('INSERT INTO load_probe (n) VALUES (2)'))
          .then(
            () => 'went through',
            (error) => errorCode(error),
          );
      });
      const from = Date.now();
      await next.transaction((tx) => tx.run('INSERT INTO load_probe (n) VALUES (3)'));
      const ms = Date.now() - from;
      const note = `the waiting request ended with "${waited}"; after the holder committed, the next write took ${ms} ms`;
      return ms > 4000 ? { finding: `${note}. The abandoned request still took the lock.` } : note;
    });

    // Each server is one connection to each database. The app keeps one per business.
    const servers = [];
    for (let index = 0; index < 3; index++) {
      const [userBook, userCentral, userJournal] = [await open('book'), await open('central'), await open('journal')];
      servers.push({ book: userBook, journal: new Journal({ db: userJournal, central: userCentral, key }) });
    }
    const invoices = async () => (await book.get('SELECT COUNT(*) AS n FROM invoices')).n;

    for (const level of levels) {
      for (const [label, spread] of [
        ['one server', 1],
        ['three servers', 3],
      ]) {
        await check(`${level} users saving invoices for one business at once, ${label}`, async () => {
          const before = await invoices();
          const requests = Array.from({ length: level }, () => ({ requestId: randomUUID(), server: null, saved: null, error: null }));
          const save = async (request) => {
            const { book: userBook, journal: userJournal } = servers[request.server];
            try {
              request.saved = await invoice(userBook, userJournal, account, request.requestId);
            } catch (error) {
              request.error = error;
            }
          };
          const outcome = await together(net, level, async (index) => {
            requests[index].server = index % spread;
            await save(requests[index]);
            if (!requests[index].saved) throw requests[index].error;
          });
          const unexpected = requests.filter((request) => !request.saved && !canRepeat(request.error));
          // Like the person pressing Save again: the same form, so the same request key.
          const until = Date.now() + 60_000 + level * 8000;
          let repeats = 0;
          await Promise.all(
            requests.map(async (request) => {
              while (!request.saved && canRepeat(request.error) && Date.now() < until) {
                await sleep(2000 + Math.random() * 3000);
                repeats++;
                await save(request);
              }
            }),
          );
          await free();
          const saved = requests.filter((request) => request.saved);
          outcome.repeats = repeats;
          outcome.savedInTheEnd = saved.length;
          outcome.newInvoices = (await invoices()) - before;
          outcome.duplicates = (await unique()) + (saved.length - new Set(saved.map((request) => request.saved.number)).size);
          measurements.sameBusiness.push({ servers: spread, ...outcome });
          ensure(!unexpected.length, `${unexpected.length} saves failed in an unexpected way, first: ${describe(unexpected[0]?.error)}`);
          ensure(saved.length === level, `Only ${saved.length} of ${level} were saved after repeats.`);
          ensure(outcome.newInvoices === level, `Expected ${level} new invoices, found ${outcome.newInvoices}.`);
          ensure(!outcome.duplicates, `${outcome.duplicates} duplicate numbers.`);
          ensure((await journal.verify(account)).ok, 'The chain or its checkpoint is not right.');
          const note = JSON.stringify(outcome);
          return outcome.succeeded < level ? { finding: `some had to press Save again: ${note}` } : note;
        });
      }
      await check(`${level} businesses reserving a number at once`, async () => {
        const outcome = await together(net, level, async (index) => {
          const user = servers[index % servers.length].journal;
          const name = `business-${level}-${index}`;
          const { head } = await user.numbers(name, 'invoice', '26-27', null);
          await user.append(name, { kind: 'reserve', requestId: randomUUID(), document: 'invoice', fy: '26-27', seq: 1 }, head);
        });
        measurements.differentBusinesses.push(outcome);
        ensure(outcome.succeeded === level, `Only ${outcome.succeeded} of ${level} succeeded: ${JSON.stringify(outcome.failures)}`);
        return JSON.stringify(outcome);
      });
    }

    const fault = async (kind, match, name, expectation) => {
      if (!net.canFail) return record('SKIPPED', name, 'requests cannot be lost on purpose here');
      return check(name, async () => {
        await free();
        const requestId = randomUUID();
        const before = await invoices();
        net[kind](match);
        const first = await invoice(servers[0].book, servers[0].journal, account, requestId).then(
          (saved) => ({ saved }),
          (error) => ({ error }),
        );
        const reached = !net.pending();
        net.disarm();
        // Without this, an earlier failure would look like a wrong answer to the lost request.
        ensure(reached, `The request to be lost was never sent. The save ended earlier: ${describe(first.error)}`);
        ensure(expectation(first), `Unexpected answer to the lost request: ${describe(first.error)}`);
        await free();
        // The person presses Save again with the same form.
        const { value } = await retryBusy(() => invoice(servers[1].book, servers[1].journal, account, requestId), { forMs: 60_000 });
        ensure((await invoices()) === before + 1, `Expected one new invoice, found ${(await invoices()) - before}.`);
        ensure(!(await unique()), 'A number was used twice.');
        return `first try ${first.error ? describe(first.error) : 'succeeded'}; saved once as ${value.number}`;
      });
    };
    await fault('loseReply', 'INSERT INTO events', 'the reply to a reservation is lost', ({ saved }) => Boolean(saved));
    await fault('loseRequest', 'INSERT INTO events', 'a reservation is never sent', ({ error }) => Boolean(error));
    await fault('loseReply', 'journal_checkpoints (', 'the reply to a checkpoint is lost', ({ error }) => Boolean(error));
    await fault('loseReply', 'COMMIT', 'the reply to saving an invoice is lost', ({ error }) => Boolean(error?.commitUnknown));
    await fault('loseRequest', 'COMMIT', 'saving an invoice is never sent', ({ error }) => Boolean(error));

    await check('a rolled back journal stops new numbers', async () => {
      await journalDb.exec('DROP TRIGGER events_no_delete');
      await journalDb.run('DELETE FROM events WHERE account = ? AND n > (SELECT MAX(n) - 2 FROM events WHERE account = ?)', [account, account]);
      await invoice(servers[0].book, servers[0].journal, account, randomUUID()).then(
        () => ensure(false, 'An invoice was still made.'),
        (error) => ensure(error.reason === 'rolled back', errorCode(error)),
      );
      return 'simulated by deleting the newest entries, not by a real point-in-time restore';
    });
    await check('corrected tamper test: trigger removed, data changed, trigger put back, nothing after', async () => {
      const trigger = (await book.get("SELECT sql FROM sqlite_master WHERE name = 'guard_business_update'")).sql;
      const state = async () => ({
        generation: (await book.get('SELECT n FROM data_generation')).n,
        schema: JSON.stringify(await book.all('SELECT type, name, sql FROM sqlite_master ORDER BY name')),
        phone: (await book.get('SELECT phone FROM business')).phone,
      });
      const before = await state();
      await book.exec('DROP TRIGGER guard_business_update');
      await book.run("UPDATE business SET phone = '9999999999'");
      await book.exec(trigger);
      const after = await state();
      ensure(after.phone !== before.phone, 'The data did not change, so this proves nothing.');
      const noticed = after.generation !== before.generation || after.schema !== before.schema;
      return noticed ? 'noticed' : { finding: 'NOT noticed by the change counter or the schema text. Manual database access can bypass both.' };
    });
    await check('the backup pause blocks writes and then ends by itself', async () => {
      await book.run("INSERT INTO maintenance (id, owner, expires_at) VALUES (1, 'check', unixepoch() + 8)");
      await book.run("UPDATE business SET phone = '1'").then(
        () => ensure(false, 'A write went through.'),
        (error) => ensure(/maintenance in progress/.test(error.message), error.message),
      );
      await sleep(10_000);
      await book.run("UPDATE business SET phone = '1'");
    });
    await check('a read transaction keeps showing one state while another connection writes', async () => {
      const writer = await open('central');
      const seen = await central.transaction(async (tx) => {
        const first = (await tx.get('SELECT COUNT(*) AS n FROM journal_checkpoints')).n;
        let written = 'during';
        const write = writer
          .run("INSERT INTO journal_checkpoints (account, n, mac) VALUES ('isolation', 1, 'x')")
          .catch((error) => (written = errorCode(error)));
        await Promise.race([write, sleep(3000).then(() => (written = 'blocked'))]);
        const second = (await tx.get('SELECT COUNT(*) AS n FROM journal_checkpoints')).n;
        return { first, second, written, write };
      }, 'read');
      await seen.write;
      ensure(seen.first === seen.second, 'The read saw the write, so a backup read this way could be mixed.');
      return `stable; the other write was ${seen.written}`;
    });
  } catch (error) {
    record('FAIL', 'the check stopped', describe(error));
  } finally {
    if (mine) {
      halted = false;
      let allGone = true;
      for (const name of ['central', 'book', 'journal']) {
        for (let attempt = 1; ; attempt++) {
          try {
            await free(name);
            const db = await open(name);
            if (name === 'book') {
              const { removed, report: seen } = await removeLoadDatabase(db, { run, today });
              ensure(removed || seen.empty, `Left as it is: ${seen.reasons.join('; ') || 'the marker is not from this run'}`);
            } else if ((await userObjects(db)).length) {
              await db.transaction(async (tx) => {
                ensure((await tx.get('SELECT run FROM load_marker'))?.run === run, 'The marker is not from this run, so it was left as it is.');
                const extra =
                  name === 'central'
                    ? 'DROP TABLE IF EXISTS journal_checkpoints; DROP TABLE IF EXISTS deleted_accounts; DROP TABLE IF EXISTS load_probe'
                    : 'DROP TABLE IF EXISTS events';
                await tx.exec(`${extra};\nDROP TABLE load_marker`);
              });
            }
            const left = await userObjects(db);
            ensure(!left.length, `Still there: ${left.map((object) => object.name).join(', ')}`);
            record('PASS', `cleanup of the ${name} database`, `attempt ${attempt}`);
            break;
          } catch (error) {
            record(attempt < 3 ? 'RETRY' : 'FAIL', `cleanup of the ${name} database`, `attempt ${attempt}: ${describe(error)}`);
            if (attempt >= 3) {
              allGone = false;
              break;
            }
            await sleep(10_000);
          }
        }
      }
      cleaned = allGone;
    }
    for (const db of opened) await db.close().catch(() => {});
  }
  // Once more, now that `cleaned` is known. Without this the saved report said false.
  if (!refused) onResult(report());
  return report();
}
