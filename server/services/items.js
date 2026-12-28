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

export async function listItems(db, { q, archived }) {
  const filter = new Filter();
  filter.add('archived = @archived', { archived: Number(archived) });
  if (q) filter.add("(name LIKE @q ESCAPE '\\' OR hsn_sac LIKE @q ESCAPE '\\')", { q: likePattern(q) });
  return (await db.all(`SELECT * FROM items ${filter.where} ORDER BY name COLLATE NOCASE`, filter.params)).map(toItem);
}

export async function getItem(db, id) {
  const row = await db.get('SELECT * FROM items WHERE id = ?', [id]);
  if (!row) throw notFound('This item');
  return toItem(row);
}

export async function createItem(db, input) {
  return await db.transaction(async (tx) => {
    const { lastInsertRowid } = await tx.run(
      `INSERT INTO items (name, kind, hsn_sac, unit, price_paise, rate_bp)
         VALUES (@name, @kind, @hsnSac, @unit, @pricePaise, @rateBp)`,
      input,
    );
    await record(tx, 'Item added', input.name, `${formatRupees(input.pricePaise)}, GST ${formatRate(input.rateBp)}`);
    return await getItem(tx, lastInsertRowid);
  });
}

export async function updateItem(db, id, input) {
  return await db.transaction(async (tx) => {
    const before = await getItem(tx, id);
    const changes = describeChanges(before, input, LOGGED_FIELDS);
    if (!changes) return before;
    await tx.run(
      `UPDATE items SET name = @name, kind = @kind, hsn_sac = @hsnSac, unit = @unit,
       price_paise = @pricePaise, rate_bp = @rateBp WHERE id = @id`,
      { ...input, id },
    );
    await record(tx, 'Item changed', input.name, changes);
    return await getItem(tx, id);
  });
}

export async function setItemArchived(db, id, archived) {
  return await db.transaction(async (tx) => {
    const { name } = await getItem(tx, id);
    await tx.run('UPDATE items SET archived = ? WHERE id = ?', [Number(archived), id]);
    await record(tx, archived ? 'Item archived' : 'Item restored', name);
    return await getItem(tx, id);
  });
}
