// Phase 7.0 PROTOTYPES, used only by the feasibility check. The app does not import this file.
import { createHash, createHmac } from 'node:crypto';
import { renameSync, rmSync } from 'node:fs';
import Sqlite from 'better-sqlite3';

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const errorCode = (error) => String(error?.code ?? error?.kind ?? error?.name);

/** Retry only what is known not to have been saved: the database was busy. */
export async function retryBusy(work, { forMs = 20_000, waitMs = 100 } = {}) {
  const started = Date.now();
  let attempts = 0;
  let firstError = null;
  for (;;) {
    attempts++;
    try {
      return { value: await work(), attempts, waitedMs: Date.now() - started, firstError };
    } catch (error) {
      const busy = error.kind === 'busy' || /SQLITE_(BUSY|LOCKED)/.test(errorCode(error));
      if (error.commitUnknown || !busy || Date.now() - started > forMs) throw error;
      firstError ??= errorCode(error);
      await sleep(waitMs);
    }
  }
}

// ---- Generation counter ----

export const generationSql = (tables) =>
  [
    'CREATE TABLE feas_gen (id INTEGER PRIMARY KEY CHECK (id = 1), n INTEGER NOT NULL) STRICT',
    'INSERT INTO feas_gen (id, n) VALUES (1, 0)',
    `CREATE TRIGGER feas_gen_up BEFORE UPDATE ON feas_gen WHEN NEW.n <= OLD.n BEGIN SELECT RAISE(ABORT, 'The generation only goes up'); END`,
    ...tables.flatMap((table) =>
      ['INSERT', 'UPDATE', 'DELETE'].map(
        (event) => `CREATE TRIGGER feas_g_${table}_${event.toLowerCase()} AFTER ${event} ON ${table} BEGIN UPDATE feas_gen SET n = n + 1 WHERE id = 1; END`,
      ),
    ),
  ].join(';\n');

const SCHEMA_QUERY = `SELECT type, name, tbl_name, sql FROM sqlite_master
  WHERE lower(substr(name, 1, 7)) NOT IN ('sqlite_', 'libsql_') ORDER BY type, name`;

export async function readState(db) {
  const { generation, objects } = await db.read(async (tx) => ({
    generation: (await tx.get('SELECT n FROM feas_gen WHERE id = 1')).n,
    objects: await tx.all(SCHEMA_QUERY),
  }));
  let cookie = null;
  try {
    cookie = (await db.get('PRAGMA schema_version')).schema_version;
  } catch {
    // Not every server allows this. The check reports whether this one does.
  }
  const fingerprint = createHash('sha256').update(JSON.stringify(objects)).digest('hex');
  return { generation, objects, cookie, fingerprint };
}

// ---- Snapshot ----

const quote = (name) => `"${name.replaceAll('"', '""')}"`;
const rank = (name) => (name === 'feas_canary_a' ? 0 : name === 'feas_canary_b' ? 2 : 1);

/** Rules that a copy mixing two different moments would be likely to break. */
export function inconsistencies(out) {
  const problems = [];
  const value = (sql) => out.prepare(sql).pluck().get();
  if (value('SELECT v FROM feas_canary_a') !== value('SELECT v FROM feas_canary_b')) problems.push('the paired rows differ');
  if (out.pragma('foreign_key_check').length) problems.push('a foreign key is broken');
  if (out.pragma('integrity_check', { simple: true }) !== 'ok') problems.push('the integrity check failed');
  if (value(`SELECT COUNT(*) FROM invoices i WHERE total <> round_off + COALESCE((SELECT SUM(total) FROM invoice_lines WHERE invoice_id = i.id), 0)`)) {
    problems.push('an invoice does not add up');
  }
  if (value(`SELECT COUNT(*) FROM counters c WHERE document = 'invoice' AND last_seq < (SELECT COALESCE(MAX(seq), 0) FROM invoices WHERE fy = c.fy)`)) {
    problems.push('a counter is behind its invoices');
  }
  return problems;
}

/** A digest of every row, in a fixed order. */
export function digest(file) {
  const db = new Sqlite(file, { readonly: true });
  try {
    const hash = createHash('sha256');
    for (const table of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name <> 'feas_gen' ORDER BY name").pluck().all()) {
      hash.update(table);
      for (const row of db
        .prepare(`SELECT * FROM ${quote(table)} ORDER BY rowid`)
        .raw()
        .iterate()) {
        hash.update(JSON.stringify(row, (key, item) => (item?.type === 'Buffer' ? `blob:${Buffer.from(item.data).toString('hex')}` : item)));
      }
    }
    return hash.digest('hex');
  } finally {
    db.close();
  }
}

/**
 * Page every table into a local file. The file gets its real name only if nothing changed
 * meanwhile. `guard: false` is the negative control: it shows what the guard prevents.
 */
export async function exportSnapshot(db, { file, pageSize = 500, guard = true, afterTable = async () => {}, onPage = () => {} }) {
  const partial = `${file}.partial`;
  rmSync(partial, { force: true });
  const stats = { pages: 0, rows: 0, largestPageBytes: 0, peakRssBytes: 0 };
  const started = Date.now();
  let out;
  try {
    const before = await readState(db);
    out = new Sqlite(partial);
    out.pragma('foreign_keys = OFF');
    const tables = before.objects.filter((object) => object.type === 'table').sort((a, b) => rank(a.name) - rank(b.name));
    for (const { sql } of tables) out.exec(sql);
    for (const { name } of tables) {
      let insert;
      for (let last = -Number.MAX_SAFE_INTEGER; ;) {
        const page = await db.all(`SELECT rowid AS feas_rid, * FROM ${quote(name)} WHERE rowid > ? ORDER BY rowid LIMIT ?`, [last, pageSize]);
        if (!page.length) break;
        stats.pages++;
        stats.rows += page.length;
        stats.largestPageBytes = Math.max(stats.largestPageBytes, JSON.stringify(page).length);
        stats.peakRssBytes = Math.max(stats.peakRssBytes, process.memoryUsage().rss);
        const columns = Object.keys(page[0]).filter((column) => column !== 'feas_rid');
        insert ??= out.prepare(`INSERT INTO ${quote(name)} (${columns.map(quote).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`);
        out.transaction(() => page.forEach((row) => insert.run(columns.map((column) => row[column]))))();
        last = page.at(-1).feas_rid;
        onPage(stats);
        if (page.length < pageSize) break;
      }
      await afterTable(name);
    }
    for (const type of ['index', 'view']) for (const object of before.objects) if (object.type === type && object.sql) out.exec(object.sql);
    const after = await readState(db);
    const changed = [];
    if (after.generation !== before.generation) changed.push('data');
    if (after.fingerprint !== before.fingerprint) changed.push('schema');
    if (after.cookie !== before.cookie) changed.push('schema version');
    const problems = inconsistencies(out);
    out.close();
    const accepted = guard ? !changed.length && !problems.length : true;
    if (accepted) renameSync(partial, file);
    else rmSync(partial, { force: true });
    return { accepted, changed, problems, ms: Date.now() - started, ...stats };
  } catch (error) {
    out?.close();
    rmSync(partial, { force: true });
    throw error;
  }
}

// ---- Journal and checkpoints ----

export const JOURNAL_SQL = `
CREATE TABLE feas_journal (seq INTEGER PRIMARY KEY, kind TEXT NOT NULL, detail TEXT NOT NULL, mac TEXT NOT NULL) STRICT;
CREATE TRIGGER feas_journal_no_update BEFORE UPDATE ON feas_journal BEGIN SELECT RAISE(ABORT, 'The journal cannot be changed'); END;
CREATE TRIGGER feas_journal_no_delete BEFORE DELETE ON feas_journal BEGIN SELECT RAISE(ABORT, 'The journal cannot be changed'); END;
CREATE TRIGGER feas_journal_in_order BEFORE INSERT ON feas_journal
  WHEN NEW.seq <> (SELECT COALESCE(MAX(seq), 0) + 1 FROM feas_journal) BEGIN SELECT RAISE(ABORT, 'Out of order'); END`;

const chain = (key, previous, seq, kind, detail) =>
  createHmac('sha256', key)
    .update(JSON.stringify([previous, seq, kind, detail]))
    .digest('hex');

export async function append(db, key, kind, detail) {
  const { value } = await retryBusy(() =>
    db.transaction(async (tx) => {
      const head = await tx.get('SELECT seq, mac FROM feas_journal ORDER BY seq DESC LIMIT 1');
      const seq = (head?.seq ?? 0) + 1;
      const mac = chain(key, head?.mac ?? '', seq, kind, detail);
      await tx.run('INSERT INTO feas_journal (seq, kind, detail, mac) VALUES (?, ?, ?, ?)', [seq, kind, detail, mac]);
      return { seq, mac };
    }),
  );
  return value;
}

/** `witnesses` are {seq, mac} pairs that were kept somewhere else. */
export async function verifyJournal(db, key, witnesses = []) {
  const rows = await db.all('SELECT seq, kind, detail, mac FROM feas_journal ORDER BY seq');
  let previous = '';
  for (const [index, row] of rows.entries()) {
    if (row.seq !== index + 1 || row.mac !== chain(key, previous, row.seq, row.kind, row.detail)) return { ok: false, reason: 'chain broken' };
    previous = row.mac;
  }
  for (const witness of witnesses) {
    if (rows[witness.seq - 1]?.mac !== witness.mac) return { ok: false, reason: rows.length < witness.seq ? 'rolled back' : 'forked' };
  }
  return { ok: true, length: rows.length };
}

// ---- Recovery number series ----

const SERIES = { invoice: 'R', credit_note: 'C', quotation: 'Q' };
const EPOCH = Date.UTC(2026, 0, 1);

/** `R-A1`: the kind, then the day of the recovery counted from 1 January 2026, in base 36. */
export function recoveryPrefix(document, isoDate) {
  const day = Math.round((Date.parse(`${isoDate}T00:00:00Z`) - EPOCH) / 86_400_000);
  if (!SERIES[document] || !(day >= 0 && day < 36 * 36)) throw new RangeError('No recovery series for this document and date.');
  return `${SERIES[document]}-${day.toString(36).toUpperCase().padStart(2, '0')}`;
}

// ---- Request meter and fault injection (real HTTP only) ----

/** Wraps fetch to count what Turso reports, and to lose a request or a reply on purpose. */
export function meterFetch() {
  const real = globalThis.fetch;
  const totals = { requests: 0, rowsRead: 0, rowsWritten: 0, reported: false };
  let fault = null;
  const count = (node) => {
    if (Array.isArray(node)) node.forEach(count);
    else if (node && typeof node === 'object') {
      for (const [key, value] of Object.entries(node)) {
        if (key === 'rows_read' || key === 'rows_written') {
          totals[key === 'rows_read' ? 'rowsRead' : 'rowsWritten'] += Number(value) || 0;
          totals.reported = true;
        } else count(value);
      }
    }
  };
  globalThis.fetch = async (input, init) => {
    totals.requests++;
    let lose = null;
    if (fault) {
      const body = input instanceof Request ? await input.clone().text() : String(init?.body ?? '');
      if (body.includes(fault.match)) [lose, fault] = [fault.lose, null];
    }
    if (lose === 'request') throw new TypeError('fetch failed (injected before sending)');
    const response = await real(input, init);
    try {
      count(await response.clone().json());
    } catch {
      // Not JSON: nothing to count.
    }
    if (lose === 'reply') throw new TypeError('fetch failed (injected after sending)');
    return response;
  };
  return {
    totals: () => ({ ...totals }),
    loseReply: (match) => (fault = { match, lose: 'reply' }),
    loseRequest: (match) => (fault = { match, lose: 'request' }),
    /** True while the fault is still waiting for a request that matches. */
    pending: () => Boolean(fault),
    disarm: () => (fault = null),
    restore: () => (globalThis.fetch = real),
  };
}
