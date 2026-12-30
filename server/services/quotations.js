import { conflict, invalidField, notFound } from '../errors.js';
import { formatRupees } from '../../shared/money.js';
import { calculateInvoice } from '../../shared/tax.js';
import { record } from './activity.js';
import { receiptFor, saveReceipt } from '../recovery/numbering.js';
import { requireBusiness } from './business.js';
import { getCustomer } from './customers.js';
import {
  assessLines,
  checkDiscount,
  checkItems,
  checkLines,
  checkSupported,
  classified,
  customerSnapshot,
  recordConfirmations,
  supplierSnapshot,
  toLine,
} from './documentParts.js';
import { takeNextNumber } from './numbering.js';
import { Filter, likePattern, PAGE_SIZE } from './search.js';

/** An open quotation is shown as expired after its last day. Needs quotations as q and @today. */
const STATE = "CASE WHEN q.status = 'open' AND q.valid_until < @today THEN 'expired' ELSE q.status END";

const toSummary = (row) => ({
  id: row.id,
  number: row.number,
  quotationDate: row.quotation_date,
  validUntil: row.valid_until,
  customerId: row.customer_id,
  customerName: row.customer_name,
  total: row.total,
  state: row.state,
  invoiceId: row.invoice_id,
  invoiceNumber: row.invoice_number,
});

const FROM = 'FROM quotations q LEFT JOIN invoices i ON i.id = q.invoice_id';

export async function listQuotations(db, filters, today) {
  return await db.read(async (tx) => {
    const filter = new Filter();
    if (filters.q) filter.add("(q.number LIKE @q ESCAPE '\\' OR q.customer_name LIKE @q ESCAPE '\\')", { q: likePattern(filters.q) });
    if (filters.status) filter.add(`${STATE} = @status`, { status: filters.status });
    if (filters.from) filter.add('q.quotation_date >= @from', { from: filters.from });
    if (filters.to) filter.add('q.quotation_date <= @to', { to: filters.to });
    const params = { ...filter.params, today };
    const totals = await tx.get(`SELECT COUNT(*) AS count, COALESCE(SUM(q.total), 0) AS total ${FROM} ${filter.where}`, params);
    const rows = await tx.all(
      `SELECT q.*, i.number AS invoice_number, ${STATE} AS state ${FROM} ${filter.where}
       ORDER BY q.quotation_date DESC, q.id DESC LIMIT @limit OFFSET @offset`,
      { ...params, limit: PAGE_SIZE, offset: (filters.page - 1) * PAGE_SIZE },
    );
    return { rows: rows.map(toSummary), ...totals, page: filters.page, pages: Math.max(1, Math.ceil(totals.count / PAGE_SIZE)) };
  });
}

export async function getQuotation(db, id, today) {
  return await db.read(async (tx) => {
    const row = await tx.get(`SELECT q.*, i.number AS invoice_number, ${STATE} AS state ${FROM} WHERE q.id = @id`, { id, today });
    if (!row) throw notFound('This quotation');
    return {
      ...toSummary(row),
      supplier: JSON.parse(row.supplier_json),
      customer: JSON.parse(row.customer_json),
      placeOfSupply: row.place_of_supply,
      isInterState: Boolean(row.is_inter_state),
      shipTo: row.ship_to,
      notes: row.notes,
      terms: row.terms,
      reverseCharge: row.reverse_charge,
      gross: row.gross,
      discount: row.discount,
      taxable: row.taxable,
      cgst: row.cgst,
      sgst: row.sgst,
      igst: row.igst,
      roundOff: row.round_off,
      discountType: row.discount_type,
      discountValue: row.discount_value,
      lines: (await tx.all('SELECT * FROM quotation_lines WHERE quotation_id = ? ORDER BY position', [id])).map(toLine),
    };
  });
}

/** Check the input and work out every column that a new and a changed quotation share. */
async function prepare(db, input, previous) {
  const business = await requireBusiness(db);
  const customer = await getCustomer(db, input.customerId);
  if (customer.archived) throw invalidField('customerId', 'This customer is archived. Restore it or choose another.');
  if (input.validUntil < input.quotationDate) throw invalidField('validUntil', 'This day cannot be before the quotation date.');
  const isInterState = business.stateCode !== input.placeOfSupply;
  const discount = { type: input.discountType ?? 'amount', value: input.discountValue ?? 0 };
  const { lines, excessDiscount, ...amounts } = calculateInvoice(classified(input.lines), { isInterState, roundToRupee: business.roundToRupee, discount });
  checkDiscount(discount, excessDiscount);
  checkSupported({ lines, customer, reverseCharge: input.reverseCharge });
  checkLines(lines, business.hsnDigits, input.quotationDate);
  const assessed = assessLines(lines, input.quotationDate, previous);
  await checkItems(db, lines);
  return {
    business,
    lines: assessed,
    columns: {
      ...amounts,
      quotationDate: input.quotationDate,
      validUntil: input.validUntil,
      customerId: customer.id,
      supplierJson: await supplierSnapshot(db, business),
      discountType: discount.type,
      discountValue: discount.value,
      customerJson: customerSnapshot(customer),
      customerName: customer.name,
      placeOfSupply: input.placeOfSupply,
      isInterState: Number(isInterState),
      shipTo: input.shipTo,
      notes: input.notes,
      terms: input.terms,
      reverseCharge: input.reverseCharge,
    },
  };
}

async function saveLines(db, quotationId, lines) {
  await db.run('DELETE FROM quotation_lines WHERE quotation_id = ?', [quotationId]);
  const insertSql = `INSERT INTO quotation_lines (
       quotation_id, position, item_id, description, hsn_sac, unit, qty_milli, price_paise, discount_type,
       discount_value, rate_bp, supply_class, rule_id, catalogue_version, rate_basis, confirm_reason,
       invoice_discount, gross, discount, taxable, cgst, sgst, igst, total
     ) VALUES (
       @quotationId, @position, @itemId, @description, @hsnSac, @unit, @qtyMilli, @pricePaise, @discountType,
       @discountValue, @rateBp, @supplyClass, @ruleId, @catalogueVersion, @rateBasis, @confirmReason, @invoiceDiscount, @gross, @discount, @taxable, @cgst, @sgst, @igst, @total
     )`;
  await db.batch(lines.map((line, index) => ({ sql: insertSql, params: { ...line, quotationId, position: index + 1 } })));
}

export async function createQuotation(db, input, today) {
  return await db.transaction(async (tx) => {
    const done = await receiptFor(tx, 'quotation');
    if (done) return await getQuotation(tx, done, today);
    const { business, lines, columns } = await prepare(tx, input);
    const numbering = await takeNextNumber(tx, 'quotation', business.quotationPrefix, input.quotationDate);
    const { lastInsertRowid: id } = await tx.run(
      `INSERT INTO quotations (
           number, fy, seq, quotation_date, valid_until, customer_id, supplier_json, customer_json, customer_name, place_of_supply,
           is_inter_state, ship_to, notes, terms, gross, discount, taxable, cgst, sgst, igst, round_off, total, discount_type, discount_value, reverse_charge
         ) VALUES (
           @number, @fy, @seq, @quotationDate, @validUntil, @customerId, @supplierJson, @customerJson, @customerName, @placeOfSupply,
           @isInterState, @shipTo, @notes, @terms, @gross, @discount, @taxable, @cgst, @sgst, @igst, @roundOff, @total, @discountType, @discountValue, @reverseCharge
         )`,
      { ...columns, ...numbering },
    );
    await saveLines(tx, id, lines);
    await recordConfirmations(tx, 'quotation', id, numbering.number, lines);
    await record(tx, 'Quotation created', numbering.number, `${columns.customerName}, ${formatRupees(columns.total)}`);
    await saveReceipt(tx, 'quotation', id);
    return await getQuotation(tx, id, today);
  });
}

export async function updateQuotation(db, id, input, today) {
  return await db.transaction(async (tx) => {
    const before = await getQuotation(tx, id, today);
    if (before.state === 'invoiced') throw conflict('This quotation is already an invoice, so it cannot be changed.');
    const { lines, columns } = await prepare(tx, input, before.lines);
    await tx.run(
      `UPDATE quotations SET quotation_date = @quotationDate, valid_until = @validUntil, customer_id = @customerId,
         supplier_json = @supplierJson, customer_json = @customerJson, customer_name = @customerName, place_of_supply = @placeOfSupply,
         is_inter_state = @isInterState, ship_to = @shipTo, notes = @notes, terms = @terms, gross = @gross, discount = @discount,
         taxable = @taxable, cgst = @cgst, sgst = @sgst, igst = @igst, round_off = @roundOff, total = @total, discount_type = @discountType, discount_value = @discountValue, reverse_charge = @reverseCharge, status = 'open'
       WHERE id = @id`,
      { ...columns, id },
    );
    await saveLines(tx, id, lines);
    await recordConfirmations(
      tx,
      'quotation',
      id,
      before.number,
      lines.map((line, index) => ({ ...line, position: index + 1 })).filter((line) => !before.lines.some((old) => old.confirmReason === line.confirmReason && old.hsnSac === line.hsnSac && old.rateBp === line.rateBp && old.description === line.description)),
    );
    await record(tx, 'Quotation changed', before.number, `Total: ${formatRupees(before.total)} → ${formatRupees(columns.total)}`);
    return await getQuotation(tx, id, today);
  });
}

export async function setQuotationStatus(db, id, status, today) {
  return await db.transaction(async (tx) => {
    const quotation = await getQuotation(tx, id, today);
    if (quotation.state === 'invoiced') throw conflict('This quotation is already an invoice, so it cannot be changed.');
    await tx.run('UPDATE quotations SET status = ? WHERE id = ?', [status, id]);
    await record(tx, `Quotation ${status === 'open' ? 'reopened' : status}`, quotation.number);
    return await getQuotation(tx, id, today);
  });
}

/** Link a quotation to the invoice made from it. Runs inside the transaction that creates the invoice. */
export async function markInvoiced(db, id, invoiceId) {
  const linked = await db.run("UPDATE quotations SET status = 'invoiced', invoice_id = ? WHERE id = ? AND status <> 'invoiced'", [invoiceId, id]);
  if (linked.changes === 0) throw conflict('This quotation is already an invoice.');
}
