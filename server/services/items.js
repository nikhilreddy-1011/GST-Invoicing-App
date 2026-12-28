import { notFound } from '../errors.js';
import { formatRate, formatRupees } from '../../shared/money.js';
import { describeChanges, record } from './activity.js';
import { Filter, likePattern } from './search.js';

const LOGGED_FIELDS = {
  name: ['Name'],
  kind: ['Type'],
  hsnSac: ['HSN/SAC'],
  unit: ['Unit'],
  pricePaise: ['Price', formatRupees],
  rateBp: ['GST rate', formatRate],
};

const toItem = (row) => ({
  id: row.id,
  name: row.name,
  kind: row.kind,
  hsnSac: row.hsn_sac,
  unit: row.unit,
  pricePaise: row.price_paise,
  rateBp: row.rate_bp,
  archived: Boolean(row.archived),
});

export function listItems(db, { q, archived }) {
  const filter = new Filter();
  filter.add('archived = @archived', { archived: Number(archived) });
  if (q) filter.add("(name LIKE @q ESCAPE '\\' OR hsn_sac LIKE @q ESCAPE '\\')", { q: likePattern(q) });
  return db.prepare(`SELECT * FROM items ${filter.where} ORDER BY name COLLATE NOCASE`).all(filter.params).map(toItem);
}

export function getItem(db, id) {
  const row = db.prepare('SELECT * FROM items WHERE id = ?').get(id);
  if (!row) throw notFound('This item');
  return toItem(row);
}

export function createItem(db, input) {
  return db.transaction(() => {
    const { lastInsertRowid } = db
      .prepare(
        `INSERT INTO items (name, kind, hsn_sac, unit, price_paise, rate_bp)
         VALUES (@name, @kind, @hsnSac, @unit, @pricePaise, @rateBp)`,
      )
      .run(input);
    record(db, 'Item added', input.name, `${formatRupees(input.pricePaise)}, GST ${formatRate(input.rateBp)}`);
    return getItem(db, lastInsertRowid);
  })();
}

export function updateItem(db, id, input) {
  const before = getItem(db, id);
  const changes = describeChanges(before, input, LOGGED_FIELDS);
  if (!changes) return before;
  db.transaction(() => {
    db.prepare(
      `UPDATE items SET name = @name, kind = @kind, hsn_sac = @hsnSac, unit = @unit,
       price_paise = @pricePaise, rate_bp = @rateBp WHERE id = @id`,
    ).run({ ...input, id });
    record(db, 'Item changed', input.name, changes);
  })();
  return getItem(db, id);
}

export function setItemArchived(db, id, archived) {
  const { name } = getItem(db, id);
  db.transaction(() => {
    db.prepare('UPDATE items SET archived = ? WHERE id = ?').run(Number(archived), id);
    record(db, archived ? 'Item archived' : 'Item restored', name);
  })();
  return getItem(db, id);
}
