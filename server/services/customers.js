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

export function listCustomers(db, { q, archived }) {
  const filter = new Filter();
  filter.add('c.archived = @archived', { archived: Number(archived) });
  if (q) {
    filter.add("(c.name LIKE @q ESCAPE '\\' OR c.gstin LIKE @q ESCAPE '\\' OR c.phone LIKE @q ESCAPE '\\' OR c.city LIKE @q ESCAPE '\\')", {
      q: likePattern(q),
    });
  }
  return db
    .prepare(
      `SELECT c.*, COALESCE(SUM(b.balance), 0) AS due
       FROM customers c
       LEFT JOIN invoices i ON i.customer_id = c.id
       LEFT JOIN invoice_balances b ON b.invoice_id = i.id
       ${filter.where}
       GROUP BY c.id
       ORDER BY c.name COLLATE NOCASE`,
    )
    .all(filter.params)
    .map(toCustomer);
}

export function getCustomer(db, id) {
  const row = db.prepare('SELECT * FROM customers WHERE id = ?').get(id);
  if (!row) throw notFound('This customer');
  return toCustomer(row);
}

function checkGstinIsFree(db, gstin, ownId) {
  if (!gstin) return;
  const other = db.prepare('SELECT name FROM customers WHERE gstin = ? AND id <> ?').get(gstin, ownId);
  if (other) throw invalidField('gstin', `${other.name} already has this GSTIN.`);
}

export function createCustomer(db, input) {
  checkGstinIsFree(db, input.gstin, 0);
  return db.transaction(() => {
    const { lastInsertRowid } = db
      .prepare(
        `INSERT INTO customers (name, gstin, state_code, address, city, pincode, phone, email)
         VALUES (@name, @gstin, @stateCode, @address, @city, @pincode, @phone, @email)`,
      )
      .run(input);
    record(db, 'Customer added', input.name);
    return getCustomer(db, lastInsertRowid);
  })();
}

export function updateCustomer(db, id, input) {
  const before = getCustomer(db, id);
  checkGstinIsFree(db, input.gstin, id);
  const changes = describeChanges(before, input, LOGGED_FIELDS);
  if (!changes) return before;
  db.transaction(() => {
    db.prepare(
      `UPDATE customers SET name = @name, gstin = @gstin, state_code = @stateCode, address = @address,
       city = @city, pincode = @pincode, phone = @phone, email = @email WHERE id = @id`,
    ).run({ ...input, id });
    record(db, 'Customer changed', input.name, changes);
  })();
  return getCustomer(db, id);
}

export function setCustomerArchived(db, id, archived) {
  const { name } = getCustomer(db, id);
  if (archived) {
    const { due } = db
      .prepare(
        `SELECT COALESCE(SUM(ABS(b.balance)), 0) AS due
         FROM invoices i JOIN invoice_balances b ON b.invoice_id = i.id WHERE i.customer_id = ?`,
      )
      .get(id);
    if (due > 0) throw conflict('This customer has unsettled invoices, so it cannot be archived yet.');
  }
  db.transaction(() => {
    db.prepare('UPDATE customers SET archived = ? WHERE id = ?').run(Number(archived), id);
    record(db, archived ? 'Customer archived' : 'Customer restored', name);
  })();
  return getCustomer(db, id);
}
