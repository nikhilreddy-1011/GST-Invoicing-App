import { conflict, invalid, invalidField, notFound } from '../errors.js';
import { B2C_ADDRESS_LIMIT_PAISE } from '../../shared/gst.js';
import { calculateInvoice } from '../../shared/tax.js';
import { formatRupees } from '../../shared/money.js';
import { record } from './activity.js';
import { receiptFor, saveReceipt } from '../recovery/numbering.js';
import { requireBusiness } from './business.js';
import { getCustomer } from './customers.js';
import { checkLines, customerSnapshot, supplierSnapshot, toLine } from './documentParts.js';
import { takeNextNumber } from './numbering.js';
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
    const row = await tx.get(`SELECT i.*, b.paid, b.credited, b.balance, ${PAYMENT_STATE} AS state ${FROM_INVOICES} WHERE i.id = @id`, { id, today });
    if (!row) throw notFound('This invoice');

    const lines = (
      await tx.all(
        `SELECT l.*, COALESCE((
         SELECT SUM(cl.qty_milli) FROM credit_note_lines cl JOIN credit_notes c ON c.id = cl.credit_note_id
         WHERE cl.invoice_line_id = l.id AND c.status = 'issued'), 0) AS credited_milli
       FROM invoice_lines l WHERE l.invoice_id = ? ORDER BY l.position`,
        [id],
      )
    ).map((line) => ({ ...toLine(line), creditedMilli: line.credited_milli }));

    return {
      ...toSummary(row),
      supplier: JSON.parse(row.supplier_json),
      customer: JSON.parse(row.customer_json),
      placeOfSupply: row.place_of_supply,
      isInterState: Boolean(row.is_inter_state),
      shipTo: row.ship_to,
      notes: row.notes,
      terms: row.terms,
      gross: row.gross,
      discount: row.discount,
      cgst: row.cgst,
      sgst: row.sgst,
      igst: row.igst,
      roundOff: row.round_off,
      paid: row.paid,
      credited: row.credited,
      cancelReason: row.cancel_reason,
      lines,
      payments: await tx.all(
        `SELECT id, payment_date AS paymentDate, amount, mode, reference
         FROM payments WHERE invoice_id = ? ORDER BY payment_date, id`,
        [id],
      ),
      creditNotes: await tx.all(
        `SELECT id, number, note_date AS noteDate, total, reason, status
         FROM credit_notes WHERE invoice_id = ? ORDER BY id`,
        [id],
      ),
    };
  });
}

/** Save an invoice. The server works out every amount itself and ignores totals sent by the browser. */
export async function createInvoice(db, input, today) {
  return await db.transaction(async (tx) => {
    const done = await receiptFor(tx, 'invoice');
    if (done) return await getInvoice(tx, done, today);
    const business = await requireBusiness(tx);
    const customer = await getCustomer(tx, input.customerId);
    if (customer.archived) throw invalidField('customerId', 'This customer is archived. Restore it or choose another.');
    if (input.invoiceDate > today) throw invalidField('invoiceDate', 'The invoice date cannot be in the future.');
    await checkMonthIsOpen(tx, input.invoiceDate, 'invoiceDate');
    if (input.dueDate < input.invoiceDate) throw invalidField('dueDate', 'The due date cannot be before the invoice date.');

    const isInterState = business.stateCode !== input.placeOfSupply;
    const invoice = calculateInvoice(input.lines, { isInterState, roundToRupee: business.roundToRupee });
    checkLines(invoice.lines, business.hsnDigits);
    if (!Number.isSafeInteger(invoice.total)) throw invalid('The invoice total is too large.');
    if (!customer.gstin && !customer.address && invoice.total >= B2C_ADDRESS_LIMIT_PAISE) {
      throw invalidField(
        'customerId',
        `GST rules need the customer's address on invoices of ${formatRupees(B2C_ADDRESS_LIMIT_PAISE)} or more. Add it to the customer first.`,
      );
    }

    const { fy, seq, number } = await takeNextNumber(tx, 'invoice', business.invoicePrefix, input.invoiceDate);
    const { lastInsertRowid: invoiceId } = await tx.run(
      `INSERT INTO invoices (
           number, fy, seq, invoice_date, due_date, customer_id, supplier_json, customer_json, customer_name,
           customer_gstin, place_of_supply, is_inter_state, ship_to, notes, terms,
           gross, discount, taxable, cgst, sgst, igst, round_off, total
         ) VALUES (
           @number, @fy, @seq, @invoiceDate, @dueDate, @customerId, @supplierJson, @customerJson, @customerName,
           @customerGstin, @placeOfSupply, @isInterState, @shipTo, @notes, @terms,
           @gross, @discount, @taxable, @cgst, @sgst, @igst, @roundOff, @total
         )`,
      {
        number,
        fy,
        seq,
        invoiceDate: input.invoiceDate,
        dueDate: input.dueDate,
        customerId: customer.id,
        supplierJson: supplierSnapshot(business),
        customerJson: customerSnapshot(customer),
        customerName: customer.name,
        customerGstin: customer.gstin,
        placeOfSupply: input.placeOfSupply,
        isInterState: Number(isInterState),
        shipTo: input.shipTo,
        notes: input.notes,
        terms: input.terms,
        gross: invoice.gross,
        discount: invoice.discount,
        taxable: invoice.taxable,
        cgst: invoice.cgst,
        sgst: invoice.sgst,
        igst: invoice.igst,
        roundOff: invoice.roundOff,
        total: invoice.total,
      },
    );

    const insertLineSql = `INSERT INTO invoice_lines (
         invoice_id, position, item_id, description, hsn_sac, unit, qty_milli, price_paise, discount_type,
         discount_value, rate_bp, gross, discount, taxable, cgst, sgst, igst, total
       ) VALUES (
         @invoiceId, @position, @itemId, @description, @hsnSac, @unit, @qtyMilli, @pricePaise, @discountType,
         @discountValue, @rateBp, @gross, @discount, @taxable, @cgst, @sgst, @igst, @total
       )`;
    await tx.batch(invoice.lines.map((line, index) => ({ sql: insertLineSql, params: { ...line, invoiceId, position: index + 1 } })));
    if (input.quotationId) await markInvoiced(tx, input.quotationId, invoiceId);
    await record(tx, 'Invoice created', number, `${customer.name}, ${formatRupees(invoice.total)}`);
    await saveReceipt(tx, 'invoice', invoiceId);
    return await getInvoice(tx, invoiceId, today);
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
    await checkMonthIsOpen(tx, invoice.invoiceDate);
    await tx.run("UPDATE invoices SET status = 'cancelled', cancel_reason = ? WHERE id = ?", [reason, id]);
    await record(tx, 'Invoice cancelled', invoice.number, reason);
    return await getInvoice(tx, id, today);
  });
}
