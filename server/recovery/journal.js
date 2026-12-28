// The journal and its checkpoints. An append is one statement, so no lock is held between
// network requests. The central database remembers how far each account's chain has come.
// A journal that is behind that point, or differs there, was restored or changed.
import { AppError } from '../errors.js';
import { readSql } from '../migrate.js';
import { derive, sign } from './keys.js';

const SCHEMA = readSql('./recovery/journal.sql');
const APPEND_TRIES = 8;
const fields = ['account', 'n', 'kind', 'request_id', 'document', 'fy', 'seq', 'detail', 'at'];

export class JournalError extends AppError {
  constructor(reason) {
    super(503, 'The safety journal does not match its checkpoint, so nothing was changed. Ask the person who runs this app to start a recovery.');
    this.reason = reason;
  }
}

export class Journal {
  /** `db` holds the journal, `central` the checkpoints. */
  constructor({ db, central, key, now = () => new Date() }) {
    this.db = db;
    this.central = central;
    this.key = derive(key, 'journal');
    this.now = now;
  }

  async install() {
    // The checkpoint tables are part of the central database, see migrations/accounts-4.sql.
    await this.db.transaction((tx) => tx.exec(SCHEMA));
  }

  mac(event, previous) {
    return sign(this.key, [previous, ...fields.map((field) => event[field])]);
  }

  head(account) {
    return this.db.get('SELECT n, mac FROM events WHERE account = ? ORDER BY n DESC LIMIT 1', [account]);
  }

  checkpoint(account) {
    return this.central.get('SELECT n, mac FROM journal_checkpoints WHERE account = ?', [account]);
  }

  /** The head of an account's chain, after comparing it with the checkpoint. */
  async checkedHead(account) {
    // The checkpoint first: an append between the two reads can then only put the journal ahead.
    const point = await this.checkpoint(account);
    const head = await this.head(account);
    if (point) {
      if (!head || head.n < point.n) throw new JournalError('rolled back');
      const at = head.n === point.n ? head : await this.db.get('SELECT n, mac FROM events WHERE account = ? AND n = ?', [account, point.n]);
      if (at.mac !== point.mac) throw new JournalError('differs at the checkpoint');
    }
    return head;
  }

  /** The checkpoint only ever moves forward. */
  async saveCheckpoint(account, { n, mac }) {
    await this.central.run(
      `INSERT INTO journal_checkpoints (account, n, mac) VALUES (?, ?, ?)
         ON CONFLICT (account) DO UPDATE SET n = excluded.n, mac = excluded.mac WHERE excluded.n > journal_checkpoints.n`,
      [account, n, mac],
    );
  }

  /**
   * Add one event and checkpoint it. Returns only when both are saved. A lost reply is safe
   * to repeat: the event is looked up again by its place in the chain.
   */
  async append(account, { kind, requestId = '', document = '', fy = '', seq = 0, detail = '' }, known) {
    // `known` is a head that was just checked. If it is out of date, the insert fails and it is read again.
    let head = known === undefined ? await this.checkedHead(account) : known;
    for (let attempt = 1; ; attempt++) {
      const event = { account, n: (head?.n ?? 0) + 1, kind, request_id: requestId, document, fy, seq, detail, at: this.now().toISOString() };
      const mac = this.mac(event, head?.mac ?? '');
      try {
        await this.db.run(`INSERT INTO events (${fields.join(', ')}, mac) VALUES (${fields.map(() => '?').join(', ')}, ?)`, [
          ...fields.map((field) => event[field]),
          mac,
        ]);
      } catch (error) {
        const saved = await this.db.get('SELECT mac FROM events WHERE account = ? AND n = ?', [account, event.n]).catch(() => null);
        if (saved?.mac !== mac) {
          // Another writer took this place. Nothing of ours was saved, so build the event again.
          if (attempt >= APPEND_TRIES || (error.kind !== 'constraint' && error.kind !== 'busy')) throw error;
          await new Promise((resolve) => setTimeout(resolve, attempt * 25));
          head = await this.checkedHead(account);
          continue;
        }
      }
      await this.saveCheckpoint(account, { n: event.n, mac });
      return { n: event.n, mac };
    }
  }

  /** The number held for one request, the highest ever held for this document and year, and the head. */
  async numbers(account, document, fy, requestId) {
    const head = (await this.checkedHead(account)) ?? null;
    const row = await this.db.get(
      `SELECT COALESCE(MAX(seq), 0) AS highest,
         (SELECT seq FROM events WHERE account = @account AND request_id = @requestId AND kind = 'reserve' AND document = @document AND fy = @fy
          ORDER BY n DESC LIMIT 1) AS held
       FROM events WHERE account = @account AND kind = 'reserve' AND document = @document AND fy = @fy`,
      { account, document, fy, requestId },
    );
    return { held: row.held, highest: row.highest, head };
  }

  /** Every signature of one chain, and the checkpoint. */
  async verify(account) {
    let previous = '';
    let n = 0;
    for (;;) {
      const page = await this.db.all('SELECT * FROM events WHERE account = ? AND n > ? ORDER BY n LIMIT 500', [account, n]);
      for (const event of page) {
        if (event.n !== n + 1 || this.mac(event, previous) !== event.mac) return { ok: false, reason: 'chain broken', length: n };
        previous = event.mac;
        n = event.n;
      }
      if (page.length < 500) break;
    }
    try {
      await this.checkedHead(account);
    } catch (error) {
      if (error instanceof JournalError) return { ok: false, reason: error.reason, length: n };
      throw error;
    }
    return { ok: true, length: n, head: previous };
  }

  async accounts() {
    return (await this.db.all('SELECT DISTINCT account FROM events ORDER BY account')).map((row) => row.account);
  }

  async deletedAccounts() {
    return this.db.all("SELECT account, at FROM events WHERE kind = 'delete'");
  }

  async isDeleted(account) {
    if (await this.central.get('SELECT 1 FROM deleted_accounts WHERE account = ?', [account])) return true;
    return Boolean(await this.db.get("SELECT 1 FROM events WHERE kind = 'delete' AND account = ? LIMIT 1", [account]));
  }

  /**
   * The permanent record that an account was deleted: journal, then central, then a copy that
   * leaves the database provider (`notify`). The caller removes data only after this returns.
   */
  async recordDeletion(account, notify) {
    let event = await this.db.get("SELECT n, at, mac FROM events WHERE kind = 'delete' AND account = ? LIMIT 1", [account]);
    if (!event) {
      await this.append(account, { kind: 'delete' });
      event = await this.db.get("SELECT n, at, mac FROM events WHERE kind = 'delete' AND account = ? LIMIT 1", [account]);
    }
    await this.central.run('INSERT OR IGNORE INTO deleted_accounts (account, deleted_at) VALUES (?, ?)', [account, event.at]);
    await notify?.({ account, at: event.at, n: event.n, mac: event.mac });
  }

  /** Accept what the journal holds now as the truth. Only for a declared recovery. */
  async declare(account, detail) {
    const head = await this.head(account);
    await this.central.run('DELETE FROM journal_checkpoints WHERE account = ?', [account]);
    if (head) await this.saveCheckpoint(account, head);
    await this.append(account, { kind: 'recovery', detail });
  }
}
