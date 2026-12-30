import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { checkUpgrade, FROM_VERSION, TO_VERSION } from '../scripts/upgrade-check.js';
import { SqliteDatabase } from '../server/db/sqlite.js';
import { migrate, VERSION_TABLE } from '../server/migrate.js';
import { BOOK_STEPS, openBook } from '../server/store.js';

const script = fileURLToPath(new URL('../scripts/upgrade-check.js', import.meta.url));
const upgrade = async (file) => (await openBook(file)).close();

let work;
let temp;
let count = 0;
let version5;

const fresh = () => path.join(work, `case-${(count += 1)}.db`);

/** Change a database file directly, as damage or a faulty upgrade would. */
function change(file, work_) {
  const db = new Database(file);
  try {
    db.pragma('foreign_keys = OFF');
    work_(db);
  } finally {
    db.close();
  }
}

/** A copy of the version 5 backup, with a change made to it first. */
function backup(work_) {
  const file = fresh();
  writeFileSync(file, readFileSync(version5));
  if (work_) change(file, work_);
  return file;
}

/** Run the check and confirm what must be true whatever the outcome. */
async function check(file, options = {}) {
  const original = existsSync(file) ? readFileSync(file) : null;
  const beside = () => readdirSync(work).sort();
  const names = beside();
  // The backups made here are like the app's own, without a version table.
  const result = await checkUpgrade(file, { tempRoot: temp, downloadedBackup: true, ...options });
  assert.deepEqual(readdirSync(temp), [], 'temporary files are removed');
  if (original && !options.touchesSource) {
    assert.ok(readFileSync(file).equals(original), 'the supplied file has the same bytes');
    assert.deepEqual(beside(), names, 'nothing is created beside the supplied file');
  }
  return result;
}

const fails = async (file, pattern, options) => {
  const result = await check(file, options);
  assert.equal(result.ok, false);
  assert.match(result.failures.join('\n'), pattern);
  return result;
};

/** A faulty upgrade: the real one, followed by damage. */
const then = (work_) => async (file) => {
  await upgrade(file);
  change(file, work_);
};
const dropTriggers = (db, table) => {
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ?").all(table)) db.exec(`DROP TRIGGER ${name}`);
};

before(async () => {
  work = mkdtempSync(path.join(tmpdir(), 'gst-upgrade-test-'));
  temp = mkdtempSync(path.join(tmpdir(), 'gst-upgrade-temp-'));
  version5 = path.join(work, 'version-5.db');
  const db = new SqliteDatabase(version5, { wal: false });
  await migrate(db, BOOK_STEPS, FROM_VERSION, { copy: false });
  // A downloaded backup has no version table.
  await db.exec(`DROP TABLE ${VERSION_TABLE}`);
  await db.close();
  change(version5, (raw) => {
    raw.exec(`
      INSERT OR REPLACE INTO business (id, name, gstin, state_code, address, city, pincode, logo, logo_type)
        VALUES (1, 'Test Traders', '27AAPFU0939F1ZV', '27', '1 Main Road', 'Pune', '411001', x'89504e470d0a1a0a00ff', 'image/png');
      INSERT INTO customers (id, name, state_code) VALUES (1, 'Local Ltd', '27');
      INSERT INTO invoices (id, number, fy, seq, invoice_date, due_date, customer_id, supplier_json, customer_json, customer_name,
        customer_gstin, place_of_supply, is_inter_state, gross, discount, taxable, cgst, sgst, igst, round_off, total)
        VALUES (1, 'INV/26-27/0001', '26-27', 1, '2026-12-01', '2026-12-01', 1, '{}', '{}', 'Local Ltd', '', '27', 0,
          10000, 0, 10000, 900, 900, 0, 0, 11800);
      INSERT INTO invoice_lines (id, invoice_id, position, description, hsn_sac, unit, qty_milli, price_paise, discount_type,
        discount_value, rate_bp, gross, discount, taxable, cgst, sgst, igst, total)
        VALUES (1, 1, 1, 'Paper', '4802', 'NOS', 1000, 10000, 'percent', 0, 1800, 10000, 0, 10000, 900, 900, 0, 11800);
      INSERT INTO payments (invoice_id, payment_date, amount, mode) VALUES (1, '2026-12-02', 5000, 'upi');
    `);
  });
});

after(() => {
  rmSync(work, { recursive: true, force: true });
  rmSync(temp, { recursive: true, force: true });
});

describe('A sound version 5 backup', () => {
  it('passes, from version 5 to 7, with every row compared', async () => {
    const result = await check(backup());
    assert.deepEqual(result.failures, []);
    assert.deepEqual([result.ok, result.fromVersion, result.toVersion, result.sourceUnchanged], [true, FROM_VERSION, TO_VERSION, true]);
    assert.deepEqual([result.rows.customers, result.rows.invoices, result.rows.payments, result.rows.invoice_balances], [1, 1, 1, 1]);
  });
});

describe('Starting and ending versions', () => {
  for (const version of [0, 4, 6, 7, 99]) {
    it(`refuses a backup at version ${version} without upgrading it`, async () => {
      let upgraded = false;
      const file = backup((db) => db.pragma(`user_version = ${version}`));
      await fails(file, new RegExp(`version ${version}\\. This check needs a version 5`), { upgrade: async () => (upgraded = true) });
      assert.equal(upgraded, false);
    });
  }

  it('refuses a version table that disagrees with the file', async () => {
    const file = backup((db) => db.exec(`CREATE TABLE ${VERSION_TABLE} (id INTEGER PRIMARY KEY, version INTEGER); INSERT INTO ${VERSION_TABLE} VALUES (1, 6)`));
    await fails(file, /version table says 6/);
  });

  const versionTable = (rows = '') => (db) =>
    db.exec(`CREATE TABLE ${VERSION_TABLE} (id INTEGER PRIMARY KEY, version INTEGER); ${rows}`);
  const recorded = (version) => versionTable(`INSERT INTO ${VERSION_TABLE} VALUES (1, ${version})`);

  it('passes a file whose version table also says 5', async () => {
    assert.deepEqual((await check(backup(recorded(FROM_VERSION)))).failures, []);
  });

  for (const [label, rows] of [
    ['is empty', ''],
    ['has no record under id 1', `INSERT INTO ${VERSION_TABLE} VALUES (2, 5)`],
  ]) {
    it(`refuses a version table that ${label}, without upgrading`, async () => {
      let upgraded = false;
      await fails(backup(versionTable(rows)), /version table with no version record/, { upgrade: async () => (upgraded = true) });
      assert.equal(upgraded, false);
    });
  }

  for (const version of [4, 6, 7, 'NULL']) {
    it(`refuses user_version 5 with ${version} in the version table, without upgrading`, async () => {
      let upgraded = false;
      await fails(backup(recorded(version)), /version table says/, { upgrade: async () => (upgraded = true) });
      assert.equal(upgraded, false);
    });
  }

  for (const [label, damage, says] of [
    ['no version table', `DROP TABLE ${VERSION_TABLE}`, /SQLite says 7, the version table says no table/],
    ['no version record', `DELETE FROM ${VERSION_TABLE}`, /SQLite says 7, the version table says no record/],
    ['an older recorded version', `UPDATE ${VERSION_TABLE} SET version = 6`, /SQLite says 7, the version table says 6/],
    ['an older user_version', 'PRAGMA user_version = 6', /SQLite says 6, the version table says 7/],
  ]) {
    it(`fails an upgraded database with ${label}`, async () => {
      await fails(backup(), says, { upgrade: then((db) => db.exec(damage)) });
    });
  }

  it('fails when the upgrade stops short of version 7', async () => {
    const short = async (file) => {
      const db = new SqliteDatabase(file, { wal: false });
      await migrate(db, BOOK_STEPS, 6, { copy: false });
      await db.close();
    };
    const result = await fails(backup(), /not at version 7: SQLite says 6, the version table says 6/, { upgrade: short });
    assert.match(result.failures.join('\n'), /table is missing: rate_confirmations/);
    assert.match(result.failures.join('\n'), /column is missing: invoices\.reverse_charge/);
  });
});

describe('Comparing the original data', () => {
  const afterwards = (sql) => then((db) => db.exec(sql));
  const unguarded = (table, sql) =>
    then((db) => {
      dropTriggers(db, table);
      db.exec(sql);
    });

  it('notices one byte changed in a BLOB', async () => {
    await fails(backup(), /Rows changed: business/, { upgrade: unguarded('business', "UPDATE business SET logo = x'89504e470d0a1a0a00fe'") });
  });

  // The app's own tables are STRICT, so an added table that is not shows the comparison itself.
  for (const [label, value] of [
    ['a number', '1'],
    ['bytes', "x'31'"],
  ]) {
    it(`does not take ${label} for the text with the same characters`, async () => {
      const file = backup((db) => db.exec("CREATE TABLE loose (v); INSERT INTO loose VALUES ('1')"));
      await fails(file, /Rows changed: loose/, { upgrade: then((db) => db.exec(`UPDATE loose SET v = ${value}`)) });
    });
  }

  it('tells apart integers too large for a JavaScript number', async () => {
    const file = backup((db) => db.exec('UPDATE payments SET amount = 9007199254740993'));
    await fails(file, /Rows changed: payments/, { upgrade: unguarded('payments', 'UPDATE payments SET amount = 9007199254740992') });
  });

  it('notices a removed row and an added one', async () => {
    await fails(backup(), /Rows changed: payments/, { upgrade: unguarded('payments', 'DELETE FROM payments') });
    await fails(backup(), /Rows changed: customers/, {
      upgrade: unguarded('customers', "INSERT INTO customers (name, state_code) VALUES ('Another', '27')"),
    });
  });

  it('notices a lost table and a lost column', async () => {
    await fails(backup(), /No longer accessible: table maintenance/, { upgrade: afterwards('DROP TABLE maintenance') });
    await fails(backup(), /No longer accessible: column customers\.email/, { upgrade: afterwards('ALTER TABLE customers DROP COLUMN email') });
  });
});

describe('The version 7 structure and database health', () => {
  it('notices a missing new table and a missing protection', async () => {
    await fails(backup(), /table is missing: rate_confirmations/, { upgrade: then((db) => db.exec('DROP TABLE rate_confirmations')) });
    await fails(backup(), /Missing from the upgraded database: trigger rate_confirmations_no_delete/, {
      upgrade: then((db) => db.exec('DROP TRIGGER rate_confirmations_no_delete')),
    });
  });

  it('notices a broken reference made by the upgrade, and one already in the backup', async () => {
    const orphan = (db) => {
      dropTriggers(db, 'payments');
      db.exec('UPDATE payments SET invoice_id = 999');
    };
    await fails(backup(), /1 broken reference\(s\) after/, { upgrade: then(orphan) });
    await fails(backup(orphan), /1 broken reference\(s\) before/);
  });
});

/** Replace the text of one object by dropping it and creating it again. SQLite rewrites the opening words itself. */
function recreate(db, { type, name }, sql) {
  db.exec(`DROP ${type.toUpperCase()} ${name}`);
  db.exec(sql);
}
const multiLineTriggers = (db) =>
  db.prepare("SELECT type, name, sql FROM sqlite_master WHERE type = 'trigger' AND instr(sql, char(10)) > 0 ORDER BY name").all();

describe('Comparing the schema text', () => {
  for (const [label, ending] of [
    ['CRLF (Windows)', '\r\n'],
    ['LF (Linux)', '\n'],
  ]) {
    it(`treats ${label} line endings as the same as the other kind`, async () => {
      let rewritten = 0;
      const result = await check(backup(), {
        upgrade: then((db) => {
          for (const trigger of multiLineTriggers(db)) {
            recreate(db, trigger, trigger.sql.replace(/\r?\n/g, ending));
            rewritten += 1;
          }
        }),
      });
      assert.ok(rewritten > 0);
      assert.deepEqual(result.failures, []);
    });
  }

  for (const [label, edit] of [
    ['an additional space', (sql) => sql.replace('BEGIN', 'BEGIN ')],
    ['a space changed to a tab', (sql) => sql.replace(' ON ', '\tON ')],
    ['an added blank line', (sql) => sql.replace(/(\r?\n)/, '$1$1')],
    ['a removed line break', (sql) => sql.replace(/\r?\n/, ' ')],
    ['a carriage return on its own', (sql) => sql.replace(/\r?\n/, '\r')],
    ['a second carriage return before a line break', (sql) => sql.replace(/\r?\n/, '\r\r\n')],
    ['a changed rule', (sql) => sql.replace(/RAISE\(ABORT, '(?:[^']|'')*'\)/, '1')],
  ]) {
    it(`detects ${label}`, async () => {
      let name;
      const upgradeThenEdit = then((db) => {
        const trigger = multiLineTriggers(db).find((one) => edit(one.sql) !== one.sql);
        name = trigger.name;
        recreate(db, trigger, edit(trigger.sql));
      });
      const result = await check(backup(), { upgrade: upgradeThenEdit });
      assert.deepEqual(result.failures, [`Not as in a new version ${TO_VERSION} database: trigger ${name}`]);
    });
  }

  it('detects an added column', async () => {
    await fails(backup(), /Not as in a new version 7 database: table items/, {
      upgrade: then((db) => db.exec('ALTER TABLE items ADD COLUMN hidden TEXT')),
    });
  });

  it('still compares line endings inside the data exactly', async () => {
    const file = backup((db) => db.exec("CREATE TABLE loose (v); INSERT INTO loose VALUES ('a' || char(13) || char(10) || 'b')"));
    await fails(file, /Rows changed: loose/, { upgrade: then((db) => db.exec("UPDATE loose SET v = 'a' || char(10) || 'b'")) });
  });
});

describe('Migration failures', () => {
  it('reports a real migration that cannot run', async () => {
    const file = backup((db) => db.exec('CREATE TABLE rate_confirmations (id INTEGER)'));
    const result = await fails(file, /The upgrade failed: .*already exists/);
    assert.equal(result.toVersion, null);
    assert.equal(result.sourceUnchanged, true);
  });

  it('cleans up when the upgrade throws part way', async () => {
    const broken = async (file) => {
      change(file, (db) => db.exec('CREATE TABLE half_done (x)'));
      throw new Error('disk is full');
    };
    await fails(backup(), /The upgrade failed: disk is full/, { upgrade: broken });
  });

  it('notices if the supplied file changes while it runs', async () => {
    const file = backup();
    const meddle = async (copy) => {
      await upgrade(copy);
      appendFileSync(file, 'x');
    };
    const result = await fails(file, /not the same as when the check started/, { upgrade: meddle, touchesSource: true });
    assert.equal(result.sourceUnchanged, false);
  });
});

describe('Files that are not a usable backup', () => {
  const file = (content) => {
    const target = fresh();
    writeFileSync(target, content);
    return target;
  };

  it('refuses a missing file, an empty one and one that is not a database', async () => {
    await fails(path.join(work, 'nothing.db'), /no such file/);
    await fails(file(''), /not a SQLite database/);
    await fails(file('just some text'), /not a SQLite database/);
  });

  it('fails cleanly on a truncated file', async () => {
    const whole = readFileSync(version5);
    await fails(file(whole.subarray(0, Math.floor(whole.length / 2))), /FAIL|damaged|could not finish/i);
  });

  it('fails cleanly on damaged pages', async () => {
    const bytes = Buffer.from(readFileSync(version5));
    bytes.fill(0xab, 4096, 4096 * 4);
    await fails(file(bytes), /damaged|could not finish/);
  });

  it('refuses a database that has unfinished changes beside it', async () => {
    const target = backup();
    writeFileSync(`${target}-wal`, 'pending');
    await fails(target, /in use or unfinished/);
  });
});

describe('With and without --downloaded-backup', () => {
  const table = (rows) => (db) => db.exec(`CREATE TABLE ${VERSION_TABLE} (id INTEGER PRIMARY KEY, version INTEGER); ${rows}`);
  const recorded = (version) => table(`INSERT INTO ${VERSION_TABLE} VALUES (1, ${version})`);
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });

  it('refuses a file without a version table by default, without upgrading', async () => {
    let upgraded = false;
    await fails(backup(), /no version table.*--downloaded-backup/, { downloadedBackup: false, upgrade: async () => (upgraded = true) });
    assert.equal(upgraded, false);
  });

  it('refuses it when no option is given at all', async () => {
    const result = await checkUpgrade(backup(), { tempRoot: temp });
    assert.equal(result.ok, false);
    assert.match(result.failures.join('\n'), /no version table/);
  });

  it('accepts it for a downloaded backup', async () => {
    assert.deepEqual((await check(backup(), { downloadedBackup: true })).failures, []);
  });

  for (const downloadedBackup of [false, true]) {
    describe(downloadedBackup ? 'for a downloaded backup' : 'by default', () => {
      const mode = { downloadedBackup };

      it('passes a file that records version 5', async () => {
        assert.deepEqual((await check(backup(recorded(5)), mode)).failures, []);
      });

      it('refuses a missing record and a different one', async () => {
        await fails(backup(table('')), /no version record/, mode);
        await fails(backup(recorded(6)), /version table says 6/, mode);
        await fails(
          backup((db) => {
            recorded(5)(db);
            db.pragma('user_version = 6');
          }),
          /version 6 \(version table says 5\)/,
          mode,
        );
      });

      it('needs version 7 in both places after the upgrade', async () => {
        for (const damage of [`DROP TABLE ${VERSION_TABLE}`, `DELETE FROM ${VERSION_TABLE}`, 'PRAGMA user_version = 6']) {
          await fails(backup(recorded(5)), /not at version 7/, { ...mode, upgrade: then((db) => db.exec(damage)) });
        }
      });
    });
  }

  it('works the same from the command line', () => {
    const refused = run(backup());
    assert.equal(refused.status, 1);
    assert.match(refused.stdout, /FAIL: The file has no version table/);
    assert.equal(run(backup(recorded(5))).status, 0);
    const file = backup();
    assert.equal(run('--downloaded-backup', file).status, 0);
    assert.equal(run(file, '--downloaded-backup').status, 0);
    for (const args of [['--downloaded', file], ['--downloaded-backup'], ['--downloaded-backup', file, file]]) {
      const failed = run(...args);
      assert.equal(failed.status, 1);
      assert.match(failed.stderr, /FAIL: give one backup file/);
    }
  });
});

describe('The command', () => {
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });

  it('prints PASS and exits 0, or FAIL and exits 1, without showing row data', () => {
    const passed = run('--downloaded-backup', backup());
    assert.equal(passed.status, 0, passed.stdout + passed.stderr);
    assert.match(passed.stdout, /^PASS:/m);
    assert.doesNotMatch(passed.stdout, /Test Traders|Local Ltd/);
    for (const args of [['--downloaded-backup', backup((db) => db.pragma('user_version = 6'))], ['--downloaded-backup', path.join(work, 'none.db')], []]) {
      const failed = run(...args);
      assert.equal(failed.status, 1);
      assert.match(failed.stdout + failed.stderr, /FAIL:/);
      assert.doesNotMatch(failed.stderr, /\n\s+at /);
    }
  });
});
