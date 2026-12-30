// What happens to writes we stopped waiting for, whether payments can be sent again safely, and
// whether a backup stays one moment. turso-resolve-check.js runs it on Turso; a test runs it on
// local stand-ins, which says nothing about Turso.
import { randomBytes, randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { snapshotBook } from '../server/backup/snapshot.js';
import { DROP_BOOK, unknownObjects, userObjects } from '../server/books/remote.js';
import { redact } from '../server/books/secrets.js';
import { SqliteDatabase } from '../server/db/sqlite.js';
import { setVersion } from '../server/migrate.js';
import { withRequest } from '../server/recovery/numbering.js';
import { recordPayment } from '../server/services/payments.js';
import { loadSampleData } from './fixtures/sample-book.js';
import { BOOK_STEPS, BOOK_VERSION } from '../server/store.js';
import { todayInIndia } from '../shared/dates.js';
import { errorCode, sleep } from './turso-feasibility-lib.js';

const ensure = (condition, message) => {
  if (!condition) throw new Error(message);
};
const describe = (error) => (error ? `${errorCode(error)}${error.commitUnknown ? ' (commit unknown)' : ''}: ${error.message}` : 'it succeeded');
const outcomeOf = (work) =>
  work.then(
    () => null,
    (error) => error,
  );

/** `open(options)` connects to the one database. `net` loses requests when `net.canFail`. */
export async function runResolveCheck({ database, open: connect, net, dir, settleMs = 20_000, readSeconds = 60, onResult = () => {} }) {
  const secrets = [{ url: database.url, token: database.authToken }];
  const run = randomBytes(16).toString('hex');
  const today = todayInIndia();
  const results = [];
  let opened = [];
  let mine = false;
  let cleaned = false;
  const report = () => ({ run, results, cleaned });
  const record = (status, name, note = '') => {
    results.push({ status, name, note: redact(note, secrets) });
    onResult(report(), results.at(-1));
  };
  const check = async (name, work) => {
    try {
      const outcome = await work();
      record(outcome?.finding ? 'FINDING' : 'PASS', name, outcome?.finding ?? outcome ?? '');
    } catch (error) {
      record('FAIL', name, describe(error));
    }
  };
  const open = async (extra = {}) => {
    const db = await connect({ ...database, confirmedWrites: true, ...extra });
    opened.push(db);
    return db;
  };

  try {
    let db = await open();
    if ((await userObjects(db)).length) return { ...report(), refused: true };
    mine = true;
    await db.transaction(async (tx) => {
      await tx.exec('CREATE TABLE _owner (run TEXT NOT NULL) STRICT; CREATE TABLE resolve_probe (label TEXT NOT NULL) STRICT');
      await tx.run('INSERT INTO _owner (run) VALUES (?)', [run]);
    });
    await db.transaction(async (tx) => {
      let version = 0;
      while (version !== BOOK_VERSION) version = await BOOK_STEPS[version](tx);
      await setVersion(tx, version);
    });
    await loadSampleData(db, today);

    // ---- Writes we stop waiting for ----
    const arrived = async (label) => (await db.get('SELECT COUNT(*) AS n FROM resolve_probe WHERE label = ?', [label])).n;
    const give = async (label, options, write) => {
      const [holder, waiter, next] = [await open(), await open({ lockTimeoutMs: 1500, timeoutMs: 1500, ...options }), await open({ lockTimeoutMs: 60_000 })];
      let ended;
      await holder.transaction(async (tx) => {
        await tx.run('INSERT INTO resolve_probe (label) VALUES (?)', [`holder ${label}`]);
        ended = await outcomeOf(write(waiter));
      });
      const from = Date.now();
      await next.run('INSERT INTO resolve_probe (label) VALUES (?)', [`next ${label}`]);
      const blockedMs = Date.now() - from;
      await sleep(settleMs);
      return { ended, blockedMs, count: await arrived(label) };
    };
    const insert = (label) => (target) => target.run('INSERT INTO resolve_probe (label) VALUES (?)', [label]);
    const summary = ({ ended, blockedMs }) => `the waiting write ended with "${errorCode(ended)}"; the next write waited ${blockedMs} ms`;

    await check('a transaction we gave up on is never saved', async () => {
      const seen = await give('transaction', {}, (waiter) => waiter.transaction(insert('transaction')));
      ensure(!seen.count, 'It was saved after we stopped waiting.');
      ensure(seen.blockedMs < 15_000, `It blocked the next write for ${seen.blockedMs} ms.`);
      return summary(seen);
    });
    await check('a single write of the app that we gave up on is never saved', async () => {
      const seen = await give('confirmed', {}, insert('confirmed'));
      ensure(!seen.count, 'It was saved after we stopped waiting.');
      ensure(seen.blockedMs < 15_000, `It blocked the next write for ${seen.blockedMs} ms.`);
      return summary(seen);
    });
    await check('for comparison: a self-committing statement we gave up on', async () => {
      const seen = await give('self-committing', { confirmedWrites: false }, insert('self-committing'));
      return seen.count ? { finding: `it WAS saved later, so the app must not write this way. ${summary(seen)}` } : `it was not saved. ${summary(seen)}`;
    });

    // ---- Payments ----
    const open_ = await db.all(
      `SELECT i.id, i.invoice_date AS invoiceDate, b.balance FROM invoices i JOIN invoice_balances b ON b.invoice_id = i.id
         WHERE i.status = 'issued' AND b.balance > 1000 ORDER BY i.id LIMIT 1`,
    );
    const invoice = open_[0];
    ensure(invoice, 'The sample data has no invoice with a balance.');
    const input = { invoiceId: invoice.id, amountPaise: 100, paymentDate: today, mode: 'upi', reference: 'resolve', allowDuplicate: true };
    const pay = (target, requestId) => withRequest({ requestId, payload: input }, () => recordPayment(target, input, today));
    const payments = async () => (await db.get("SELECT COUNT(*) AS n FROM payments WHERE reference = 'resolve'")).n;
    const once = async (before) => {
      const added = (await payments()) - before;
      ensure(added === 1, `Expected one new payment, found ${added}.`);
    };
    const lose = async (kind, expectation) => {
      const requestId = randomUUID();
      const before = await payments();
      const writer = await open();
      net[kind]('COMMIT');
      const first = await outcomeOf(pay(writer, requestId));
      const reached = !net.pending();
      net.disarm();
      ensure(reached, `The COMMIT was never sent. The save ended earlier: ${describe(first)}`);
      ensure(first?.commitUnknown, `Expected an unknown result: ${describe(first)}`);
      await sleep(expectation);
      await pay(await open(), requestId);
      await once(before);
      return `first try ${describe(first)}; one payment after sending again`;
    };
    for (const [kind, name] of [
      ['loseReply', 'a payment whose reply was lost is recorded once'],
      ['loseRequest', 'a payment whose COMMIT never arrived is recorded once'],
    ]) {
      if (!net.canFail) record('SKIPPED', name, 'requests cannot be lost on purpose here');
      else await check(name, () => lose(kind, settleMs));
    }
    await check('a payment sent again after a restart is recorded once', async () => {
      const requestId = randomUUID();
      const before = await payments();
      await pay(await open(), requestId);
      for (const one of opened) await one.close().catch(() => {});
      opened = [];
      db = await open();
      await pay(await open(), requestId);
      await once(before);
    });
    await check('the same payment sent ten times at once is recorded once', async () => {
      const requestId = randomUUID();
      const before = await payments();
      const writer = await open();
      const errors = (await Promise.all(Array.from({ length: 10 }, () => outcomeOf(pay(writer, requestId))))).filter(Boolean);
      ensure(!errors.length, describe(errors[0]));
      await once(before);
    });
    await check('a payment we gave up on, sent again, is recorded once', async () => {
      const requestId = randomUUID();
      const before = await payments();
      const [holder, waiter] = [await open(), await open({ lockTimeoutMs: 1500 })];
      let first;
      await holder.transaction(async (tx) => {
        await tx.run('INSERT INTO resolve_probe (label) VALUES (?)', ['holder payment']);
        first = await outcomeOf(pay(waiter, requestId));
      });
      await pay(await open(), requestId);
      await sleep(settleMs);
      await once(before);
      return `first try ${describe(first)}`;
    });

    // ---- Backups ----
    // A backup copies every table but the app's own bookkeeping, so the probe goes first. The
    // marker of this run is in `_owner`, which is never copied.
    await db.exec('DROP TABLE resolve_probe');
    await check(`a read transaction stays usable for ${readSeconds} seconds`, async () => {
      const reader = await open();
      await reader.read(async (tx) => {
        const from = Date.now();
        while (Date.now() - from < readSeconds * 1000) {
          await tx.get('SELECT COUNT(*) AS n FROM invoices');
          await sleep(Math.min(5000, readSeconds * 1000));
        }
        await tx.get('SELECT COUNT(*) AS n FROM invoices');
      });
    });
    await check('a backup stays one moment while someone with direct access changes the data', async () => {
      const trigger = (await db.get("SELECT sql FROM sqlite_master WHERE name = 'guard_business_update'")).sql;
      const phone = (await db.get('SELECT phone FROM business')).phone;
      const file = path.join(dir, `resolve-${run}.db`);
      const [source, leaseDb, intruder] = [await open(), await open(), await open({ confirmedWrites: false })];
      try {
        await snapshotBook(source, file, {
          leaseDb,
          beforeCopy: async () => {
            await intruder.exec('DROP TRIGGER guard_business_update');
            await intruder.run("UPDATE business SET phone = '9999999999'");
            await intruder.exec(trigger);
          },
        });
        const copy = new SqliteDatabase(file, { wal: false });
        const copied = (await copy.get('SELECT phone FROM business')).phone;
        await copy.close();
        ensure((await db.get('SELECT phone FROM business')).phone === '9999999999', 'The change did not happen, so this proves nothing.');
        ensure(copied === phone, 'The copy saw a change made after it began.');
        return 'the copy holds the data from when it began. The change itself was not noticed, as expected.';
      } finally {
        rmSync(file, { force: true });
      }
    });
  } catch (error) {
    record('FAIL', 'the check stopped', describe(error));
  } finally {
    if (mine) {
      await check('cleanup', async () => {
        await sleep(settleMs);
        const db = await open({ lockTimeoutMs: 120_000 });
        await db.transaction(async (tx) => {
          ensure((await tx.get('SELECT run FROM _owner'))?.run === run, 'The marker is not from this run, so nothing was removed.');
          const objects = (await userObjects(tx)).filter((one) => one.name !== 'resolve_probe');
          const unknown = unknownObjects(objects);
          ensure(!unknown.length, `Nothing was removed, because of: ${unknown.join(', ')}`);
          await tx.exec(`${DROP_BOOK};\nDROP TABLE IF EXISTS resolve_probe`);
        });
        const left = await userObjects(db);
        ensure(!left.length, `Still there: ${left.map((one) => one.name).join(', ')}`);
        cleaned = true;
      });
    }
    for (const one of opened) await one.close().catch(() => {});
  }
  return report();
}
