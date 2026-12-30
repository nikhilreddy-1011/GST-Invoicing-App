import { conflict, invalidField, notFound } from '../errors.js';
import { stateName } from '../../shared/gst.js';
import { SUPPLY_LOCATIONS } from '../../shared/support.js';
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
  supplyLocation: ['Where they are', (code) => SUPPLY_LOCATIONS.find((entry) => entry.code === code)?.name ?? 'Not set'],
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
  supplyLocation: row.supply_location,
  archived: Boolean(row.archived),
  due: row.due ?? 0,
});

export async function listCustomers(db, { q, archived, state, registration }) {
  const filter = new Filter();
  filter.add('c.archived = @archived', { archived: Number(archived) });
  if (state) filter.add('c.state_code = @state', { state });
  if (registration) filter.add(registration === 'registered' ? "c.gstin <> ''" : "c.gstin = ''");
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

/** Refuse the business's own GSTIN and a second copy of the same customer. */
async function checkCustomer(db, input, ownId) {
  await checkGstinIsFree(db, input.gstin, ownId);
  if (input.gstin && (await db.get('SELECT 1 FROM business WHERE gstin = ?', [input.gstin]))) {
    throw invalidField('gstin', 'This is your own GSTIN. Enter the GSTIN of the customer.');
  }
  const same = await db.get(
    `SELECT name FROM customers WHERE id <> ? AND archived = 0 AND lower(name) = lower(?)
       AND gstin = ? AND lower(city) = lower(?) AND phone = ? LIMIT 1`,
    [ownId, input.name, input.gstin, input.city, input.phone],
  );
  if (same) throw invalidField('name', `${same.name} is already in your customers. To keep both, give a different city or phone number.`);
}

export async function createCustomer(db, input) {
  return await db.transaction(async (tx) => {
    await checkCustomer(tx, input, 0);
    const { lastInsertRowid } = await tx.run(
      `INSERT INTO customers (name, gstin, state_code, address, city, pincode, phone, email, supply_location)
         VALUES (@name, @gstin, @stateCode, @address, @city, @pincode, @phone, @email, @supplyLocation)`,
      { ...input, supplyLocation: input.supplyLocation ?? '' },
    );
    await record(tx, 'Customer added', input.name);
    return await getCustomer(tx, lastInsertRowid);
  });
}

export async function updateCustomer(db, id, values) {
  return await db.transaction(async (tx) => {
    const before = await getCustomer(tx, id);
    const input = { ...values, supplyLocation: values.supplyLocation ?? before.supplyLocation };
    const changes = describeChanges(before, input, LOGGED_FIELDS);
    if (!changes) return before;
    await checkCustomer(tx, input, id);
    await tx.run(
      `UPDATE customers SET name = @name, gstin = @gstin, state_code = @stateCode, address = @address,
       city = @city, pincode = @pincode, phone = @phone, email = @email, supply_location = @supplyLocation WHERE id = @id`,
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

/** Erase a customer that no document refers to. One with history can only be archived. */
export async function deleteCustomer(db, id) {
  await db.transaction(async (tx) => {
    const { name } = await getCustomer(tx, id);
    const used = await tx.get('SELECT 1 FROM invoices WHERE customer_id = @id UNION ALL SELECT 1 FROM quotations WHERE customer_id = @id LIMIT 1', {
      id,
    });
    if (used) throw conflict('This customer has invoices or quotations, so it cannot be deleted. Archive it instead.');
    await tx.run('DELETE FROM customers WHERE id = ?', [id]);
    await record(tx, 'Customer deleted', name);
  });
}
