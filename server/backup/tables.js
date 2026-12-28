// The central database and the journal are small, so their backup is their rows as JSON,
// read in one transaction.
const CENTRAL = [
  'users',
  'book_slots',
  'account_deletions',
  'journal_checkpoints',
  'deleted_accounts',
  'quarantined_slots',
  'restores',
  'recoveries',
  'lost_databases',
];
const JOURNAL = ['events'];
// Order matters when the rows go back: accounts before what refers to them, events in chain order.
const ORDER = { events: 'account, n' };

const encode = (key, value) => (value?.type === 'Buffer' ? { $bytes: Buffer.from(value.data).toString('base64') } : value);
const decode = (key, value) => (typeof value?.$bytes === 'string' ? Buffer.from(value.$bytes, 'base64') : value);

export const dumpTables = (db, scope) =>
  db.read(async (tx) => {
    const tables = {};
    for (const table of scope === 'journal' ? JOURNAL : CENTRAL) {
      const exists = await tx.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", [table]);
      if (exists) tables[table] = await tx.all(`SELECT * FROM ${table} ORDER BY ${ORDER[table] ?? '1'}`);
    }
    return Buffer.from(JSON.stringify(tables, encode));
  });

export const readDump = (content) => JSON.parse(content.toString(), decode);

/** Only into tables that are empty: a recovery never mixes two histories. */
export async function loadTables(db, scope, content) {
  const tables = readDump(content);
  await db.transaction(async (tx) => {
    for (const table of scope === 'journal' ? JOURNAL : CENTRAL) {
      // Local books have no pool of databases, so some tables of the Turso setup are not there.
      if (!(await tx.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", [table]))) {
        if (tables[table]?.length) throw new Error(`This database has no table ${table}. Restore with the settings the backup was made with.`);
        continue;
      }
      if ((await tx.get(`SELECT COUNT(*) AS n FROM ${table}`)).n) throw new Error(`The table ${table} is not empty. Restore into an empty database.`);
      for (const row of tables[table] ?? []) {
        const columns = Object.keys(row);
        await tx.run(
          `INSERT INTO ${table} (${columns.map((name) => `"${name}"`).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
          columns.map((name) => row[name]),
        );
      }
    }
  });
  return Object.fromEntries(Object.entries(tables).map(([table, rows]) => [table, rows.length]));
}
