// Rehearse the upgrade from database version 5 to 7 on a COPY of a business backup, and prove
// that nothing already in it changed. The file you give is only read as bytes: SQLite never
// opens it. Nothing from its rows is printed.
//   node scripts/upgrade-check.js <database.db>
//   node scripts/upgrade-check.js --downloaded-backup <backup.db>
// The file must have the app's version table, and it must say 5. The app leaves that table out of
// every backup it makes, so give --downloaded-backup for a .db downloaded from Settings.
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import Database from 'better-sqlite3';
import { VERSION_TABLE } from '../server/migrate.js';
import { openBook } from '../server/store.js';

export const FROM_VERSION = 5;
export const TO_VERSION = 7;

// The counter of writes may move during an upgrade. The version table is checked on its own.
const COUNTER = 'data_generation';

/** What versions 6 and 7 add. Listed here so that a mistake in a migration file is noticed. */
export const REQUIRED = {
  business: ['debit_note_prefix', 'declaration', 'signature', 'signature_type'],
  images: ['hash', 'type', 'bytes'],
  items: ['description', 'supply_class'],
  customers: ['supply_location'],
  invoices: ['revision', 'discount_type', 'discount_value', 'reverse_charge'],
  invoice_lines: ['supply_class', 'invoice_discount', 'rule_id', 'catalogue_version', 'rate_basis', 'confirm_reason'],
  quotations: ['discount_type', 'discount_value', 'reverse_charge'],
  quotation_lines: ['supply_class', 'invoice_discount', 'rule_id', 'catalogue_version', 'rate_basis', 'confirm_reason'],
  payments: ['voided_at', 'void_reason'],
  credit_notes: ['kind'],
  invoice_revisions: ['id', 'invoice_id', 'revision', 'at', 'reason', 'snapshot_json'],
  debit_notes: ['id', 'number', 'invoice_id', 'total', 'status'],
  debit_note_lines: ['id', 'debit_note_id', 'invoice_line_id', 'total'],
  refunds: ['id', 'invoice_id', 'credit_note_id', 'amount', 'voided_at'],
  rate_confirmations: ['id', 'at', 'kind', 'document', 'document_id', 'number', 'position', 'hsn_sac', 'description', 'rate_bp', 'supply_class', 'reason'],
};

/** A problem found in the file, worded for the person who runs the check. */
class CheckFailed extends Error {}

const quoted = (name) => `"${name.replaceAll('"', '""')}"`;

function openCopy(file) {
  const db = new Database(file, { readonly: true, fileMustExist: true });
  db.pragma('trusted_schema = OFF');
  db.defaultSafeIntegers(true);
  return db;
}

const namesOf = (db, type) =>
  db
    .prepare("SELECT name FROM sqlite_master WHERE type = ? AND name NOT LIKE 'sqlite_%' AND name <> ? ORDER BY name")
    .all(type, VERSION_TABLE)
    .map((row) => row.name);
const columnsOf = (db, table) => db.pragma(`table_info(${quoted(table)})`).map((column) => column.name);

/** One stored value with its storage class, exactly: text and blobs by their bytes. */
function exact(type, value) {
  if (type === 'null') return 'null';
  if (type === 'integer') return `integer:${value}`;
  if (type === 'real') {
    const bytes = Buffer.alloc(8);
    bytes.writeDoubleBE(value);
    return `real:${bytes.toString('hex')}`;
  }
  return `${type}:${value.toString('hex')}`;
}

/** Every row, as sorted strings, so that two tables are equal only if every value is. */
function rowsOf(db, table, columns) {
  const list = columns
    .map((column, i) => {
      const name = quoted(column);
      return `typeof(${name}) AS t${i}, CASE typeof(${name}) WHEN 'text' THEN CAST(${name} AS BLOB) ELSE ${name} END AS v${i}`;
    })
    .join(', ');
  const rows = [];
  for (const row of db.prepare(`SELECT ${list} FROM ${quoted(table)}`).iterate()) {
    rows.push(columns.map((column, i) => exact(row[`t${i}`], row[`v${i}`])).join('|'));
  }
  return rows.sort();
}

/**
 * The tables and views of a database with their rows. With `wanted`, only the tables, views and
 * columns listed there are read, and anything missing is named in `missing`.
 */
export function readTables(file, wanted) {
  const db = openCopy(file);
  try {
    const present = new Set([...namesOf(db, 'table'), ...namesOf(db, 'view')]);
    const names = wanted ? Object.keys(wanted) : [...present];
    const tables = {};
    const missing = [];
    for (const name of names) {
      if (!present.has(name)) {
        missing.push(`table ${name}`);
        continue;
      }
      const has = columnsOf(db, name);
      const columns = wanted?.[name].columns ?? has;
      const lost = columns.filter((column) => !has.includes(column));
      if (lost.length) {
        missing.push(...lost.map((column) => `column ${name}.${column}`));
        continue;
      }
      tables[name] = { columns, rows: rowsOf(db, name, columns) };
    }
    return { tables, missing };
  } finally {
    db.close();
  }
}

/** Names of the tables whose earlier columns or rows are not exactly as before. */
export function changedTables(before, after) {
  return Object.keys(before.tables).filter((name) => {
    if (name === COUNTER) return false;
    const [a, b] = [before.tables[name].rows, after.tables[name]?.rows];
    return !b || a.length !== b.length || a.some((row, i) => row !== b[i]);
  });
}

/** Integrity, references and version of a copy. */
function health(file) {
  const db = openCopy(file);
  try {
    const integrity = db.pragma('integrity_check').map((row) => row.integrity_check);
    const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(VERSION_TABLE);
    const recorded = table ? db.prepare(`SELECT version FROM ${VERSION_TABLE} WHERE id = 1`).get() : undefined;
    return {
      version: Number(db.pragma('user_version', { simple: true })),
      versionTable: table !== undefined,
      recorded: recorded === undefined ? null : Number(recorded.version),
      sound: integrity.length === 1 && integrity[0] === 'ok',
      brokenReferences: db.pragma('foreign_key_check').length,
    };
  } finally {
    db.close();
  }
}

/**
 * The text of every table, view, index and trigger. A Windows checkout writes CRLF where Linux
 * writes LF, so that one difference is set aside. Spaces, tabs, blank lines and a carriage return
 * on its own must all match.
 */
const structureOf = (db) =>
  new Map(
    db
      .prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name <> ?")
      .all(VERSION_TABLE)
      .map((row) => [`${row.type} ${row.name}`, String(row.sql).replaceAll('\r\n', '\n')]),
  );

/** What the upgraded copy lacks, or has differently from a new version 7 database. */
function structureProblems(file, freshFile) {
  const db = openCopy(file);
  const fresh = openCopy(freshFile);
  try {
    const problems = [];
    const tables = new Set(namesOf(db, 'table'));
    for (const [table, columns] of Object.entries(REQUIRED)) {
      if (!tables.has(table)) problems.push(`Version ${TO_VERSION} table is missing: ${table}`);
      else {
        const has = columnsOf(db, table);
        for (const column of columns) if (!has.includes(column)) problems.push(`Required column is missing: ${table}.${column}`);
      }
    }
    const [actual, expected] = [structureOf(db), structureOf(fresh)];
    for (const [object, sql] of expected) {
      if (!actual.has(object)) problems.push(`Missing from the upgraded database: ${object}`);
      else if (actual.get(object) !== sql) problems.push(`Not as in a new version ${TO_VERSION} database: ${object}`);
    }
    for (const object of actual.keys()) if (!expected.has(object)) problems.push(`Unknown object in the database: ${object}`);
    return problems;
  } finally {
    db.close();
    fresh.close();
  }
}

const fingerprint = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

/** The bytes of the supplied file, refusing what is not a finished, self-contained backup. */
function readSource(file) {
  if (!existsSync(file) || !statSync(file).isFile()) throw new CheckFailed('There is no such file.');
  for (const suffix of ['-wal', '-journal']) {
    if (existsSync(file + suffix) && statSync(file + suffix).size > 0) {
      throw new CheckFailed(`This database has a "${suffix}" file beside it, so it is in use or unfinished. Use a backup downloaded from Settings.`);
    }
  }
  const bytes = readFileSync(file);
  if (bytes.subarray(0, 16).toString('latin1') !== 'SQLite format 3\0') throw new CheckFailed('This is not a SQLite database file.');
  return bytes;
}

const upgradeWithTheApp = async (file) => (await openBook(file)).close();

async function runChecks(bytes, folder, upgrade, downloadedBackup, result) {
  const copy = path.join(folder, 'copy.db');
  writeFileSync(copy, bytes, { mode: 0o600 });

  const start = health(copy);
  result.fromVersion = start.version;
  if (start.versionTable && start.recorded === null) throw new CheckFailed('The backup has a version table with no version record.');
  if (start.version !== FROM_VERSION || (start.versionTable && start.recorded !== FROM_VERSION)) {
    const found = start.versionTable && start.recorded !== start.version ? `${start.version} (version table says ${start.recorded})` : start.version;
    throw new CheckFailed(`The backup is at version ${found}. This check needs a version ${FROM_VERSION} backup.`);
  }
  if (!start.versionTable && !downloadedBackup) {
    throw new CheckFailed('The file has no version table. If it is a backup downloaded from Settings, run again with --downloaded-backup.');
  }
  if (!start.sound) throw new CheckFailed('The backup is damaged: the integrity check failed before the upgrade.');
  if (start.brokenReferences) throw new CheckFailed(`The backup has ${start.brokenReferences} broken reference(s) before the upgrade.`);
  const before = readTables(copy);
  result.rows = Object.fromEntries(Object.entries(before.tables).map(([name, { rows }]) => [name, rows.length]));

  try {
    await upgrade(copy);
  } catch (error) {
    throw new CheckFailed(`The upgrade failed: ${error.message}`);
  }

  const end = health(copy);
  result.toVersion = end.version;
  if (end.version !== TO_VERSION || end.recorded !== TO_VERSION) {
    const record = end.versionTable ? (end.recorded ?? 'no record') : 'no table';
    result.failures.push(`The upgraded database is not at version ${TO_VERSION}: SQLite says ${end.version}, the version table says ${record}.`);
  }
  if (!end.sound) result.failures.push('The integrity check failed after the upgrade.');
  if (end.brokenReferences) result.failures.push(`${end.brokenReferences} broken reference(s) after the upgrade.`);

  const after = readTables(copy, before.tables);
  for (const item of after.missing) result.failures.push(`No longer accessible: ${item}`);
  result.changed = changedTables(before, after);
  for (const name of result.changed) result.failures.push(`Rows changed: ${name}`);

  const freshFile = path.join(folder, 'fresh.db');
  await (await openBook(freshFile)).close();
  result.failures.push(...structureProblems(copy, freshFile));
}

/**
 * The whole check. It never throws for a bad file or a failed upgrade: `ok` is false and
 * `failures` says why. `upgrade` and `tempRoot` are replaced only by the tests.
 */
export async function checkUpgrade(file, { downloadedBackup = false, upgrade = upgradeWithTheApp, tempRoot = tmpdir() } = {}) {
  const result = { ok: false, fromVersion: null, toVersion: null, rows: {}, changed: [], sourceUnchanged: null, failures: [] };
  let folder = '';
  let original = '';
  try {
    const bytes = readSource(file);
    original = createHash('sha256').update(bytes).digest('hex');
    folder = mkdtempSync(path.join(tempRoot, 'gst-upgrade-check-'));
    await runChecks(bytes, folder, upgrade, downloadedBackup, result);
  } catch (error) {
    result.failures.push(error instanceof CheckFailed ? error.message : `The check could not finish: ${error.message}`);
  } finally {
    if (original) {
      try {
        result.sourceUnchanged = fingerprint(file) === original;
      } catch {
        result.sourceUnchanged = false;
      }
      if (!result.sourceUnchanged) result.failures.push('The supplied backup is not the same as when the check started.');
    }
    if (folder) {
      try {
        // Windows can hold a closed file for a moment.
        rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch {
        result.failures.push(`Temporary files could not be removed. Delete this folder yourself: ${folder}`);
      }
    }
  }
  result.ok = result.failures.length === 0;
  return result;
}

async function main(args) {
  let given;
  try {
    given = parseArgs({ args, options: { 'downloaded-backup': { type: 'boolean' } }, allowPositionals: true });
  } catch {
    given = null;
  }
  if (given?.positionals.length !== 1) {
    console.error('FAIL: give one backup file: node scripts/upgrade-check.js [--downloaded-backup] <backup.db>');
    return 1;
  }
  const result = await checkUpgrade(given.positionals[0], { downloadedBackup: given.values['downloaded-backup'] === true });
  if (result.fromVersion !== null) console.log(`Version before: ${result.fromVersion}. Version after: ${result.toVersion ?? 'not reached'}.`);
  const counts = Object.entries(result.rows).filter(([, count]) => count > 0);
  if (counts.length) console.log(`Rows compared: ${counts.map(([name, count]) => `${name} ${count}`).join(', ')}`);
  if (result.sourceUnchanged !== null) console.log(`Supplied file unchanged: ${result.sourceUnchanged ? 'yes' : 'NO'}`);
  for (const failure of result.failures) console.log(`FAIL: ${failure}`);
  console.log(result.ok ? 'PASS: every earlier table, column and row is as before.' : 'FAIL: do not upgrade. Keep this output.');
  return result.ok ? 0 : 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exitCode = await main(process.argv.slice(2));
}
