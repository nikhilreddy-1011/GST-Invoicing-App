import { conflict, invalidField, notFound } from '../errors.js';
import { stateName } from '../../shared/gst.js';
import { describeChanges, record } from './activity.js';
import { Filter, likePattern } from './search.js';

const LOGGED_FIELDS = {
  name: ['Name'],
  gstin: ['GSTIN'],
  stateCode: ['State', stateName],
  address: ['Address'],
  city: ['City'],
  pincode: ['PIN code'],
  phone: ['Phone'],
  email: ['Email'],
};

const toCustomer = (row) => ({
  id: row.id,
  name: row.name,
  gstin: row.gstin,
  stateCode: row.state_code,
  address: row.address,
  city: row.city,
  pincode: row.pincode,
  phone: row.phone,
  email: row.email,
  archived: Boolean(row.archived),
  due: row.due ?? 0,
});

export async function listCustomers(db, { q, archived }) {
  const filter = new Filter();
  filter.add('c.archived = @archived', { archived: Number(archived) });
  if (q) {
    filter.add("(c.name LIKE @q ESCAPE '\\' OR c.gstin LIKE @q ESCAPE '\\' OR c.phone LIKE @q ESCAPE '\\' OR c.city LIKE @q ESCAPE '\\')", {
      q: likePattern(q),
    });
  }
  return (
    await db.all(
      `SELECT c.*, COALESCE(SUM(b.balance), 0) AS due
       FROM customers c
       LEFT JOIN invoices i ON i.customer_id = c.id
       LEFT JOIN invoice_balances b ON b.invoice_id = i.id
       ${filter.where}
       GROUP BY c.id
       ORDER BY c.name COLLATE NOCASE`,
      filter.params,
    )
  ).map(toCustomer);
}

export async function getCustomer(db, id) {
  const row = await db.get('SELECT * FROM customers WHERE id = ?', [id]);
  if (!row) throw notFound('This customer');
  return toCustomer(row);
}

async function checkGstinIsFree(db, gstin, ownId) {
  if (!gstin) return;
  const other = await db.get('SELECT name FROM customers WHERE gstin = ? AND id <> ?', [gstin, ownId]);
  if (other) throw invalidField('gstin', `${other.name} already has this GSTIN.`);
}

export async function createCustomer(db, input) {
  return await db.transaction(async (tx) => {
    await checkGstinIsFree(tx, input.gstin, 0);
    const { lastInsertRowid } = await tx.run(
      `INSERT INTO customers (name, gstin, state_code, address, city, pincode, phone, email)
         VALUES (@name, @gstin, @stateCode, @address, @city, @pincode, @phone, @email)`,
      input,
    );
    await record(tx, 'Customer added', input.name);
    return await getCustomer(tx, lastInsertRowid);
  });
}

export async function updateCustomer(db, id, input) {
  return await db.transaction(async (tx) => {
    const before = await getCustomer(tx, id);
    await checkGstinIsFree(tx, input.gstin, id);
    const changes = describeChanges(before, input, LOGGED_FIELDS);
    if (!changes) return before;
    await tx.run(
      `UPDATE customers SET name = @name, gstin = @gstin, state_code = @stateCode, address = @address,
       city = @city, pincode = @pincode, phone = @phone, email = @email WHERE id = @id`,
      { ...input, id },
    );
    await record(tx, 'Customer changed', input.name, changes);
    return await getCustomer(tx, id);
  });
}

export async function setCustomerArchived(db, id, archived) {
  return await db.transaction(async (tx) => {
    const { name } = await getCustomer(tx, id);
    if (archived) {
      const { due } = await tx.get(
        `SELECT COALESCE(SUM(ABS(b.balance)), 0) AS due
         FROM invoices i JOIN invoice_balances b ON b.invoice_id = i.id WHERE i.customer_id = ?`,
        [id],
      );
      if (due > 0) throw conflict('This customer has unsettled invoices, so it cannot be archived yet.');
    }
    await tx.run('UPDATE customers SET archived = ? WHERE id = ?', [Number(archived), id]);
    await record(tx, archived ? 'Customer archived' : 'Customer restored', name);
    return await getCustomer(tx, id);
  });
}
