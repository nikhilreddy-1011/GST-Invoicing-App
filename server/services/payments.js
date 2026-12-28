import { conflict, invalidField, notFound } from '../errors.js';
import { formatRupees } from '../../shared/money.js';
import { formatDate } from '../../shared/dates.js';
import { record } from './activity.js';
import { receiptFor, saveReceipt } from '../recovery/numbering.js';
import { getInvoice } from './invoices.js';
import { Filter, likePattern, PAGE_SIZE } from './search.js';

export async function listPayments(db, filters) {
  return await db.read(async (tx) => {
    const filter = new Filter();
    if (filters.q) {
      filter.add("(i.number LIKE @q ESCAPE '\\' OR i.customer_name LIKE @q ESCAPE '\\' OR p.reference LIKE @q ESCAPE '\\')", {
        q: likePattern(filters.q),
      });
    }
    if (filters.from) filter.add('p.payment_date >= @from', { from: filters.from });
    if (filters.to) filter.add('p.payment_date <= @to', { to: filters.to });
    const from = 'FROM payments p JOIN invoices i ON i.id = p.invoice_id';
    const totals = await tx.get(`SELECT COUNT(*) AS count, COALESCE(SUM(p.amount), 0) AS total ${from} ${filter.where}`, filter.params);
    const rows = await tx.all(
      `SELECT p.id, p.payment_date AS paymentDate, p.amount, p.mode, p.reference,
         i.id AS invoiceId, i.number AS invoiceNumber, i.customer_name AS customerName
       ${from} ${filter.where} ORDER BY p.payment_date DESC, p.id DESC LIMIT @limit OFFSET @offset`,
      { ...filter.params, limit: PAGE_SIZE, offset: (filters.page - 1) * PAGE_SIZE },
    );
    return { rows, ...totals, page: filters.page, pages: Math.max(1, Math.ceil(totals.count / PAGE_SIZE)) };
  });
}

export async function recordPayment(db, input, today) {
  return await db.transaction(async (tx) => {
    // Sent before: answer with the invoice as it is now and record nothing. Checked under the
    // write lock, so an earlier attempt has either been saved by now or never will be.
    if (await receiptFor(tx, 'payment')) return await getInvoice(tx, input.invoiceId, today);
    const invoice = await getInvoice(tx, input.invoiceId, today);
    if (invoice.state === 'cancelled') throw conflict('A cancelled invoice cannot take a payment.');
    if (invoice.balance <= 0) throw conflict('Nothing is due on this invoice.');
    if (input.paymentDate > today) throw invalidField('paymentDate', 'The payment date cannot be in the future.');
    if (input.paymentDate < invoice.invoiceDate) {
      throw invalidField('paymentDate', 'The payment date cannot be before the invoice date.');
    }
    if (input.amountPaise > invoice.balance) {
      throw invalidField('amountPaise', `Only ${formatRupees(invoice.balance)} is due on this invoice.`);
    }
    const { lastInsertRowid } = await tx.run(
      `INSERT INTO payments (invoice_id, payment_date, amount, mode, reference)
       VALUES (@invoiceId, @paymentDate, @amountPaise, @mode, @reference)`,
      input,
    );
    await saveReceipt(tx, 'payment', lastInsertRowid);
    await record(tx, 'Payment recorded', invoice.number, `${formatRupees(input.amountPaise)} on ${formatDate(input.paymentDate)}`);
    return await getInvoice(tx, invoice.id, today);
  });
}

/** For a payment typed in by mistake. */
export async function removePayment(db, id) {
  await db.transaction(async (tx) => {
    const payment = await tx.get(
      'SELECT p.amount, p.payment_date AS paymentDate, i.number FROM payments p JOIN invoices i ON i.id = p.invoice_id WHERE p.id = ?',
      [id],
    );
    if (!payment) throw notFound('This payment');
    await tx.run('DELETE FROM payments WHERE id = ?', [id]);
    await record(tx, 'Payment removed', payment.number, `${formatRupees(payment.amount)} from ${formatDate(payment.paymentDate)}`);
  });
}
