import { conflict, invalidField, notFound } from '../errors.js';
import { rateProblem } from '../../shared/gst.js';
import { goodsCategory, UNSUPPORTED } from '../../shared/support.js';
import { formatRate, formatRupees } from '../../shared/money.js';
import { describeChanges, record } from './activity.js';
import { Filter, likePattern } from './search.js';

const LOGGED_FIELDS = {
  name: ['Name'],
  description: ['Description'],
  supplyClass: ['0% type'],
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
  description: row.description,
  supplyClass: row.supply_class,
  archived: Boolean(row.archived),
});

export async function listItems(db, { q, archived }) {
  const filter = new Filter();
  filter.add('archived = @archived', { archived: Number(archived) });
  if (q) filter.add("(name LIKE @q ESCAPE '\\' OR hsn_sac LIKE @q ESCAPE '\\' OR description LIKE @q ESCAPE '\\')", { q: likePattern(q) });
  return (await db.all(`SELECT * FROM items ${filter.where} ORDER BY name COLLATE NOCASE`, filter.params)).map(toItem);
}

export async function getItem(db, id) {
  const row = await db.get('SELECT * FROM items WHERE id = ?', [id]);
  if (!row) throw notFound('This item');
  return toItem(row);
}

/** A rate that does not apply today cannot be saved on an item, and names stay unique so that typing one finds it. */
async function checkItem(db, input, today, ownId) {
  const category = goodsCategory(input);
  if (category) throw invalidField('hsnSac', UNSUPPORTED[category]);
  const problem = rateProblem(input.rateBp, today, input.hsnSac);
  if (problem) throw invalidField('rateBp', problem);
  const same = await db.get('SELECT 1 FROM items WHERE id <> ? AND archived = 0 AND lower(name) = lower(?) LIMIT 1', [ownId, input.name]);
  if (same) throw invalidField('name', 'Another item already has this name.');
}

const columns = (input) => ({ ...input, supplyClass: input.rateBp === 0 ? input.supplyClass : '' });

export async function createItem(db, values, today) {
  const input = { description: '', supplyClass: '', ...values };
  return await db.transaction(async (tx) => {
    await checkItem(tx, input, today, 0);
    const { lastInsertRowid } = await tx.run(
      `INSERT INTO items (name, description, kind, hsn_sac, unit, price_paise, rate_bp, supply_class)
         VALUES (@name, @description, @kind, @hsnSac, @unit, @pricePaise, @rateBp, @supplyClass)`,
      columns(input),
    );
    await record(tx, 'Item added', input.name, `${formatRupees(input.pricePaise)}, GST ${formatRate(input.rateBp)}`);
    return await getItem(tx, lastInsertRowid);
  });
}

export async function updateItem(db, id, values, today) {
  return await db.transaction(async (tx) => {
    const before = await getItem(tx, id);
    const input = { description: before.description, supplyClass: before.supplyClass, ...values };
    const changes = describeChanges(before, columns(input), LOGGED_FIELDS);
    if (!changes) return before;
    await checkItem(tx, input, today, id);
    await tx.run(
      `UPDATE items SET name = @name, description = @description, kind = @kind, hsn_sac = @hsnSac, unit = @unit,
       price_paise = @pricePaise, rate_bp = @rateBp, supply_class = @supplyClass WHERE id = @id`,
      { ...columns(input), id },
    );
    await record(tx, 'Item changed', input.name, changes);
    return await getItem(tx, id);
  });
}

/** Erase an item that was never used. One on a document can only be archived. */
export async function deleteItem(db, id) {
  await db.transaction(async (tx) => {
    const { name } = await getItem(tx, id);
    const used = await tx.get('SELECT 1 FROM invoice_lines WHERE item_id = @id UNION ALL SELECT 1 FROM quotation_lines WHERE item_id = @id LIMIT 1', { id });
    if (used) throw conflict('This item is on an invoice or a quotation, so it cannot be deleted. Archive it instead.');
    await tx.run('DELETE FROM items WHERE id = ?', [id]);
    await record(tx, 'Item deleted', name);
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
