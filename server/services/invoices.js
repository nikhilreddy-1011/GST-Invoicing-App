import { conflict, invalid, invalidField, notFound } from '../errors.js';
import { B2C_ADDRESS_LIMIT_PAISE } from '../../shared/gst.js';
import { calculateInvoice } from '../../shared/tax.js';
import { formatRupees } from '../../shared/money.js';
import { financialYear, formatDate } from '../../shared/dates.js';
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
import { goodsCategory, isOverseasOrSez, UNSUPPORTED } from '../../shared/support.js';
import { nextInvoiceNumber, takeNextNumber } from './numbering.js';
import { checkMonthIsOpen } from './periodLock.js';
import { markInvoiced } from './quotations.js';
import { Filter, likePattern, PAGE_SIZE } from './search.js';

/** One word for where an invoice stands. Needs invoices as i, invoice_balances as b and @today. */
const PAYMENT_STATE = `CASE
  WHEN i.status = 'cancelled' THEN 'cancelled'
  WHEN b.balance < 0 THEN 'refund-due'
  WHEN b.balance = 0 AND b.paid = 0 AND b.credited > 0 THEN 'credited'
  WHEN b.balance = 0 THEN 'paid'
  WHEN i.due_date < @today THEN 'overdue'
  WHEN b.paid + b.credited > 0 THEN 'part-paid'
  ELSE 'unpaid'
END`;

const FROM_INVOICES = 'FROM invoices i JOIN invoice_balances b ON b.invoice_id = i.id';

const toSummary = (row) => ({
  id: row.id,
  number: row.number,
  invoiceDate: row.invoice_date,
  dueDate: row.due_date,
  customerId: row.customer_id,
  customerName: row.customer_name,
  customerGstin: row.customer_gstin,
  taxable: row.taxable,
  total: row.total,
  balance: row.balance,
  state: row.state,
});

export async function listInvoices(db, filters, today) {
  return await db.read(async (tx) => {
    const filter = new Filter();
    if (filters.q) {
      filter.add("(i.number LIKE @q ESCAPE '\\' OR i.customer_name LIKE @q ESCAPE '\\' OR i.customer_gstin LIKE @q ESCAPE '\\')", {
        q: likePattern(filters.q),
      });
    }
    if (filters.status) filter.add(`${PAYMENT_STATE} = @status`, { status: filters.status });
    if (filters.from) filter.add('i.invoice_date >= @from', { from: filters.from });
    if (filters.to) filter.add('i.invoice_date <= @to', { to: filters.to });
    if (filters.customerId) filter.add('i.customer_id = @customerId', { customerId: filters.customerId });

    const params = { ...filter.params, today };
    const totals = await tx.get(
      `SELECT COUNT(*) AS count,
         COALESCE(SUM(CASE WHEN i.status = 'issued' THEN i.total END), 0) AS total,
         COALESCE(SUM(b.balance), 0) AS balance
       ${FROM_INVOICES} ${filter.where}`,
      params,
    );
    const rows = await tx.all(
      `SELECT i.*, b.balance, ${PAYMENT_STATE} AS state ${FROM_INVOICES} ${filter.where}
       ORDER BY i.invoice_date DESC, i.id DESC LIMIT @limit OFFSET @offset`,
      { ...params, limit: PAGE_SIZE, offset: (filters.page - 1) * PAGE_SIZE },
    );
    return { rows: rows.map(toSummary), ...totals, page: filters.page, pages: Math.max(1, Math.ceil(totals.count / PAGE_SIZE)) };
  });
}

export async function getInvoice(db, id, today) {
  return await db.read(async (tx) => {
    const row = await tx.get(`SELECT i.*, b.paid, b.credited, b.debited, b.refunded, b.balance, ${PAYMENT_STATE} AS state ${FROM_INVOICES} WHERE i.id = @id`, { id, today });
    if (!row) throw notFound('This invoice');
    const lockedUntil = (await tx.get('SELECT locked_until FROM business WHERE id = 1'))?.locked_until ?? '';

    const lines = (
      await tx.all(
        `SELECT l.*, COALESCE((
         SELECT SUM(cl.qty_milli) FROM credit_note_lines cl JOIN credit_notes c ON c.id = cl.credit_note_id
         WHERE cl.invoice_line_id = l.id AND c.status = 'issued'), 0) AS credited_milli
       FROM invoice_lines l WHERE l.invoice_id = ? ORDER BY l.position`,
        [id],
      )
    ).map((line) => ({ ...toLine(line), creditedMilli: line.credited_milli }));

    const invoice = {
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
      cgst: row.cgst,
      sgst: row.sgst,
      igst: row.igst,
      roundOff: row.round_off,
      discountType: row.discount_type,
      discountValue: row.discount_value,
      revision: row.revision,
      paid: row.paid,
      credited: row.credited,
      debited: row.debited,
      refunded: row.refunded,
      cancelReason: row.cancel_reason,
      lines,
      payments: await tx.all(
        `SELECT id, payment_date AS paymentDate, amount, mode, reference
         FROM payments WHERE invoice_id = ? AND voided_at = '' ORDER BY payment_date, id`,
        [id],
      ),
      creditNotes: await tx.all(
        `SELECT id, number, note_date AS noteDate, total, reason, status, kind,
           total - COALESCE((SELECT SUM(amount) FROM refunds WHERE credit_note_id = credit_notes.id AND voided_at = ''), 0) AS unrefunded
         FROM credit_notes WHERE invoice_id = ? ORDER BY id`,
        [id],
      ),
      debitNotes: await tx.all(
        `SELECT id, number, note_date AS noteDate, total, reason, status FROM debit_notes WHERE invoice_id = ? ORDER BY id`,
        [id],
      ),
      refunds: await tx.all(
        `SELECT r.id, r.refund_date AS refundDate, r.amount, r.mode, r.reference, c.number AS creditNoteNumber
         FROM refunds r JOIN credit_notes c ON c.id = r.credit_note_id WHERE r.invoice_id = ? AND r.voided_at = '' ORDER BY r.refund_date, r.id`,
        [id],
      ),
      revisions: await tx.all('SELECT revision, at, reason FROM invoice_revisions WHERE invoice_id = ? ORDER BY revision', [id]),
    };
    return { ...invoice, unsupported: await unsupportedReason(tx, invoice), editBlock: await editBlock(tx, invoice, lockedUntil) };
  });
}

/** Check what was typed and work out every column that a new and an edited invoice share. */
async function prepare(tx, input, today, keep = {}) {
  const business = await requireBusiness(tx);
  const customer = await getCustomer(tx, input.customerId);
  if (customer.archived && customer.id !== keep.customerId) {
    throw invalidField('customerId', 'This customer is archived. Restore it or choose another.');
  }
  if (input.invoiceDate > today) throw invalidField('invoiceDate', 'The invoice date cannot be in the future.');
  await checkMonthIsOpen(tx, input.invoiceDate, 'invoiceDate');
  if (input.dueDate < input.invoiceDate) throw invalidField('dueDate', 'The due date cannot be before the invoice date.');

  const stateCode = keep.stateCode ?? business.stateCode;
  const isInterState = stateCode !== input.placeOfSupply;
  const discount = { type: input.discountType ?? 'amount', value: input.discountValue ?? 0 };
  const { lines, excessDiscount, ...amounts } = calculateInvoice(classified(input.lines), {
    isInterState,
    roundToRupee: business.roundToRupee,
    discount,
  });
  checkDiscount(discount, excessDiscount);
  checkSupported({ lines, customer, reverseCharge: input.reverseCharge });
  checkLines(lines, business.hsnDigits, input.invoiceDate);
  const assessed = assessLines(lines, input.invoiceDate, keep.lines);
  await checkItems(tx, lines, keep.itemIds);
  if (!Number.isSafeInteger(amounts.total)) throw invalid('The invoice total is too large.');
  if (!customer.gstin && !customer.address && amounts.total >= B2C_ADDRESS_LIMIT_PAISE) {
    throw invalidField(
      'customerId',
      `GST rules need the customer's address on invoices of ${formatRupees(B2C_ADDRESS_LIMIT_PAISE)} or more. Add it to the customer first.`,
    );
  }
  return {
    business,
    customer,
    lines: assessed,
    columns: {
      ...amounts,
      invoiceDate: input.invoiceDate,
      dueDate: input.dueDate,
      customerId: customer.id,
      customerJson: customerSnapshot(customer),
      customerName: customer.name,
      customerGstin: customer.gstin,
      placeOfSupply: input.placeOfSupply,
      isInterState: Number(isInterState),
      shipTo: input.shipTo,
      notes: input.notes,
      terms: input.terms,
      reverseCharge: input.reverseCharge,
      discountType: discount.type,
      discountValue: discount.value,
    },
  };
}

async function insertLines(tx, invoiceId, lines) {
  const sql = `INSERT INTO invoice_lines (
       invoice_id, position, item_id, description, hsn_sac, unit, qty_milli, price_paise, discount_type,
       discount_value, rate_bp, supply_class, rule_id, catalogue_version, rate_basis, confirm_reason,
       invoice_discount, gross, discount, taxable, cgst, sgst, igst, total
     ) VALUES (
       @invoiceId, @position, @itemId, @description, @hsnSac, @unit, @qtyMilli, @pricePaise, @discountType,
       @discountValue, @rateBp, @supplyClass, @ruleId, @catalogueVersion, @rateBasis, @confirmReason, @invoiceDiscount, @gross, @discount, @taxable, @cgst, @sgst, @igst, @total
     )`;
  await tx.batch(lines.map((line, index) => ({ sql, params: { ...line, invoiceId, position: index + 1 } })));
}

/**
 * The latest invoice of the same financial year that is dated after `date`. With one, a new invoice on
 * `date` gets a higher number than a later-dated invoice. Cancelled invoices count, they keep their number.
 */
const laterInvoice = (db, date, exceptId = 0) =>
  db.get('SELECT number, invoice_date AS date FROM invoices WHERE fy = ? AND invoice_date > ? AND id <> ? ORDER BY invoice_date DESC, seq DESC LIMIT 1', [
    financialYear(date),
    date,
    exceptId,
  ]);

/** What the owner should know about a date before saving: its series, and whether numbers follow dates. */
export async function checkInvoiceDate(db, { date, except }, prefix) {
  return await db.read(async (tx) => {
    const { fy, number } = await nextInvoiceNumber(tx, prefix, date);
    return { date, fy, nextNumber: number, laterInvoice: (await laterInvoice(tx, date, except)) ?? null };
  });
}

/** Save an invoice. The server works out every amount itself and ignores totals sent by the browser. */
export async function createInvoice(db, input, today) {
  return await db.transaction(async (tx) => {
    const done = await receiptFor(tx, 'invoice');
    if (done) return await getInvoice(tx, done, today);
    const { business, customer, lines, columns } = await prepare(tx, input, today);

    const later = await laterInvoice(tx, input.invoiceDate);
    const { fy, seq, number } = await takeNextNumber(tx, 'invoice', business.invoicePrefix, input.invoiceDate);
    const { lastInsertRowid: invoiceId } = await tx.run(
      `INSERT INTO invoices (
           number, fy, seq, invoice_date, due_date, customer_id, supplier_json, customer_json, customer_name,
           customer_gstin, place_of_supply, is_inter_state, ship_to, notes, terms,
           gross, discount, taxable, cgst, sgst, igst, round_off, total, discount_type, discount_value, reverse_charge
         ) VALUES (
           @number, @fy, @seq, @invoiceDate, @dueDate, @customerId, @supplierJson, @customerJson, @customerName,
           @customerGstin, @placeOfSupply, @isInterState, @shipTo, @notes, @terms,
           @gross, @discount, @taxable, @cgst, @sgst, @igst, @roundOff, @total, @discountType, @discountValue, @reverseCharge
         )`,
      { ...columns, number, fy, seq, supplierJson: await supplierSnapshot(tx, business) },
    );
    await insertLines(tx, invoiceId, lines);
    await recordConfirmations(tx, 'invoice', invoiceId, number, lines);
    if (input.quotationId) await markInvoiced(tx, input.quotationId, invoiceId);
    const backdated = later ? `. Dated ${formatDate(input.invoiceDate)}, before ${later.number} of ${formatDate(later.date)}` : '';
    await record(tx, 'Invoice created', number, `${customer.name}, ${formatRupees(columns.total)}${backdated}`);
    await saveReceipt(tx, 'invoice', invoiceId);
    return await getInvoice(tx, invoiceId, today);
  });
}

/** The unsupported category of a saved invoice, as a message, or ''. Judged by what the app blocks today. */
export async function unsupportedReason(tx, invoice) {
  const category = invoice.lines.map(goodsCategory).find(Boolean);
  if (category) return UNSUPPORTED[category];
  const customer = await tx.get('SELECT supply_location FROM customers WHERE id = ?', [invoice.customerId]);
  return isOverseasOrSez(customer?.supply_location) ? UNSUPPORTED.exportSez : '';
}

/**
 * Why an invoice cannot be edited, or '' when it can. Once money or a note depends on it, or its
 * month is closed, it is corrected with a credit note or a debit note instead.
 */
async function editBlock(tx, invoice, lockedUntil) {
  if (invoice.state === 'cancelled') return 'A cancelled invoice cannot be edited.';
  const unsupported = await unsupportedReason(tx, invoice);
  if (unsupported) return `${unsupported} It cannot be edited. You can cancel it or make a credit note.`;
  if (invoice.payments.length) return 'This invoice has a payment, so it cannot be edited. Use a credit note or a debit note.';
  // Cancelled notes count too: their lines still point at the lines of this invoice.
  const notes = await tx.get(
    'SELECT (SELECT COUNT(*) FROM credit_notes WHERE invoice_id = @id) + (SELECT COUNT(*) FROM debit_notes WHERE invoice_id = @id) AS n',
    { id: invoice.id },
  );
  if (notes.n) return 'This invoice has a credit note or a debit note, so it cannot be edited.';
  if (lockedUntil && invoice.invoiceDate <= lockedUntil) return 'Its month is locked. Use a credit note or a debit note.';
  return '';
}

/**
 * Change an issued invoice that nothing depends on yet. The number never changes, the reason is
 * recorded and the earlier version is kept.
 */
export async function updateInvoice(db, id, input, today) {
  return await db.transaction(async (tx) => {
    const before = await getInvoice(tx, id, today);
    if (before.editBlock) throw conflict(before.editBlock);
    if (input.revision !== before.revision) {
      throw conflict('This invoice was changed after you opened it. Reload the page and make your changes again.');
    }
    if (financialYear(input.invoiceDate) !== financialYear(before.invoiceDate)) {
      throw invalidField('invoiceDate', 'The invoice number belongs to its financial year, so the date must stay inside that year.');
    }
    const { lines, columns, customer } = await prepare(tx, input, today, {
      customerId: before.customerId,
      stateCode: before.supplier.stateCode,
      itemIds: new Set(before.lines.map((line) => line.itemId)),
      lines: before.lines,
    });
    const { editBlock: _editBlock, unsupported: _unsupported, revisions: _revisions, ...snapshot } = before;
    await tx.run('INSERT INTO invoice_revisions (invoice_id, revision, reason, snapshot_json) VALUES (?, ?, ?, ?)', [
      id,
      before.revision,
      input.reason,
      JSON.stringify(snapshot),
    ]);
    // The seller's details stay as they were on the day of issue.
    await tx.run(
      `UPDATE invoices SET invoice_date = @invoiceDate, due_date = @dueDate, customer_id = @customerId, customer_json = @customerJson,
         customer_name = @customerName, customer_gstin = @customerGstin, place_of_supply = @placeOfSupply,
         is_inter_state = @isInterState, ship_to = @shipTo, notes = @notes, terms = @terms, gross = @gross, discount = @discount,
         taxable = @taxable, cgst = @cgst, sgst = @sgst, igst = @igst, round_off = @roundOff, total = @total,
         discount_type = @discountType, discount_value = @discountValue, reverse_charge = @reverseCharge, revision = revision + 1
       WHERE id = @id`,
      { ...columns, id },
    );
    await tx.run('DELETE FROM invoice_lines WHERE invoice_id = ?', [id]);
    await insertLines(tx, id, lines);
    // Only what is newly confirmed: an unchanged confirmation is already on record.
    await recordConfirmations(
      tx,
      'invoice',
      id,
      before.number,
      lines.map((line, index) => ({ ...line, position: index + 1 })).filter((line) => !before.lines.some((old) => old.confirmReason === line.confirmReason && old.hsnSac === line.hsnSac && old.rateBp === line.rateBp && old.description === line.description)),
    );
    const change = before.total === columns.total ? '' : ` Total: ${formatRupees(before.total)} → ${formatRupees(columns.total)}.`;
    await record(tx, 'Invoice edited', before.number, `${customer.name}. ${input.reason}.${change}`);
    return await getInvoice(tx, id, today);
  });
}

/** A cancelled invoice keeps its number, so the series has no gap, but counts for nothing. */
export async function cancelInvoice(db, id, reason, today) {
  return await db.transaction(async (tx) => {
    const invoice = await getInvoice(tx, id, today);
    if (invoice.state === 'cancelled') throw conflict('This invoice is already cancelled.');
    if (invoice.payments.length) throw conflict('Remove the payments on this invoice before you cancel it.');
    if (invoice.creditNotes.some((note) => note.status === 'issued')) {
      throw conflict('This invoice has a credit note, so it cannot be cancelled.');
    }
    if (invoice.debitNotes.some((note) => note.status === 'issued')) {
      throw conflict('This invoice has a debit note, so it cannot be cancelled.');
    }
    await checkMonthIsOpen(tx, invoice.invoiceDate);
    await tx.run("UPDATE invoices SET status = 'cancelled', cancel_reason = ? WHERE id = ?", [reason, id]);
    await record(tx, 'Invoice cancelled', invoice.number, reason);
    return await getInvoice(tx, id, today);
  });
}
