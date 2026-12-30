import { AppError, conflict, invalidField, notFound } from '../errors.js';
import { formatRupees } from '../../shared/money.js';
import { formatDate } from '../../shared/dates.js';
import { record } from './activity.js';
import { receiptFor, saveReceipt } from '../recovery/numbering.js';
import { getInvoice } from './invoices.js';
import { Filter, likePattern, PAGE_SIZE } from './search.js';

export async function listPayments(db, filters) {
  return await db.read(async (tx) => {
    const filter = new Filter();
    filter.add("p.voided_at = ''");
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
    if (input.reference && !input.allowDuplicate) {
      const same = await tx.get(
        `SELECT i.number FROM payments p JOIN invoices i ON i.id = p.invoice_id
         WHERE p.voided_at = '' AND p.mode = ? AND lower(p.reference) = lower(?) LIMIT 1`,
        [input.mode, input.reference],
      );
      if (same) {
        const message = `This reference is already on a payment for ${same.number}. Check it, or confirm that it is a separate payment.`;
        throw new AppError(409, message, { reference: message });
      }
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

/** For a payment typed in by mistake. It is kept, marked as voided, and counts for nothing. */
export async function removePayment(db, id, reason = 'Removed as a mistake') {
  await db.transaction(async (tx) => {
    const payment = await tx.get(
      `SELECT p.amount, p.payment_date AS paymentDate, p.invoice_id AS invoiceId, i.number
       FROM payments p JOIN invoices i ON i.id = p.invoice_id WHERE p.id = ? AND p.voided_at = ''`,
      [id],
    );
    if (!payment) throw notFound('This payment');
    const { balance, refunded } = await tx.get('SELECT balance, refunded FROM invoice_balances WHERE invoice_id = ?', [payment.invoiceId]);
    if (refunded > 0 && balance + payment.amount > 0) {
      throw conflict('Money was refunded on this invoice. Void the refund before you remove this payment.');
    }
    await tx.run("UPDATE payments SET voided_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), void_reason = ? WHERE id = ?", [reason, id]);
    await record(tx, 'Payment removed', payment.number, `${formatRupees(payment.amount)} from ${formatDate(payment.paymentDate)}`);
  });
}

/** Everything a payment receipt shows. */
export async function getReceipt(db, id, today) {
  return await db.read(async (tx) => {
    const payment = await tx.get(
      `SELECT id, invoice_id AS invoiceId, payment_date AS paymentDate, amount, mode, reference
       FROM payments WHERE id = ? AND voided_at = ''`,
      [id],
    );
    if (!payment) throw notFound('This payment');
    const invoice = await getInvoice(tx, payment.invoiceId, today);
    return { ...payment, number: `RCPT-${String(payment.id).padStart(4, '0')}`, invoice };
  });
}

export async function listRefunds(db, filters) {
  return await db.read(async (tx) => {
    const filter = new Filter();
    filter.add("r.voided_at = ''");
    if (filters.q) {
      filter.add("(i.number LIKE @q ESCAPE '\\' OR i.customer_name LIKE @q ESCAPE '\\' OR r.reference LIKE @q ESCAPE '\\' OR c.number LIKE @q ESCAPE '\\')", {
        q: likePattern(filters.q),
      });
    }
    if (filters.from) filter.add('r.refund_date >= @from', { from: filters.from });
    if (filters.to) filter.add('r.refund_date <= @to', { to: filters.to });
    const from = 'FROM refunds r JOIN invoices i ON i.id = r.invoice_id JOIN credit_notes c ON c.id = r.credit_note_id';
    const totals = await tx.get(`SELECT COUNT(*) AS count, COALESCE(SUM(r.amount), 0) AS total ${from} ${filter.where}`, filter.params);
    const rows = await tx.all(
      `SELECT r.id, r.refund_date AS refundDate, r.amount, r.mode, r.reference, c.id AS creditNoteId, c.number AS creditNoteNumber,
         i.id AS invoiceId, i.number AS invoiceNumber, i.customer_name AS customerName
       ${from} ${filter.where} ORDER BY r.refund_date DESC, r.id DESC LIMIT @limit OFFSET @offset`,
      { ...filter.params, limit: PAGE_SIZE, offset: (filters.page - 1) * PAGE_SIZE },
    );
    return { rows, ...totals, page: filters.page, pages: Math.max(1, Math.ceil(totals.count / PAGE_SIZE)) };
  });
}

/** Record money that was really returned to the customer against a credit note. */
export async function recordRefund(db, input, today) {
  return await db.transaction(async (tx) => {
    const done = await receiptFor(tx, 'refund');
    if (done) {
      const row = await tx.get('SELECT invoice_id FROM refunds WHERE id = ?', [done]);
      return await getInvoice(tx, row.invoice_id, today);
    }
    const note = await tx.get('SELECT id, number, note_date, total, status, invoice_id FROM credit_notes WHERE id = ?', [input.creditNoteId]);
    if (!note) throw notFound('This credit note');
    if (note.status !== 'issued') throw conflict('A cancelled credit note cannot be refunded.');
    const invoice = await getInvoice(tx, note.invoice_id, today);
    if (input.refundDate > today) throw invalidField('refundDate', 'The refund date cannot be in the future.');
    if (input.refundDate < note.note_date) throw invalidField('refundDate', 'The refund date cannot be before the credit note date.');
    const { n: already } = await tx.get("SELECT COALESCE(SUM(amount), 0) AS n FROM refunds WHERE credit_note_id = ? AND voided_at = ''", [note.id]);
    // Only what the customer has really overpaid can go back, and only up to what this note credited.
    const available = Math.min(-invoice.balance, note.total - already);
    if (available <= 0) throw conflict('No refund is due. A credit note on an unpaid amount only reduces what the customer owes.');
    if (input.amountPaise > available) throw invalidField('amountPaise', `At most ${formatRupees(available)} can be refunded on this credit note.`);
    const { lastInsertRowid } = await tx.run(
      `INSERT INTO refunds (invoice_id, credit_note_id, refund_date, amount, mode, reference)
       VALUES (@invoiceId, @creditNoteId, @refundDate, @amountPaise, @mode, @reference)`,
      { ...input, invoiceId: invoice.id },
    );
    await saveReceipt(tx, 'refund', lastInsertRowid);
    await record(tx, 'Refund recorded', note.number, `${formatRupees(input.amountPaise)} on ${formatDate(input.refundDate)}, ${invoice.number}`);
    return await getInvoice(tx, invoice.id, today);
  });
}

export async function voidRefund(db, id, reason) {
  await db.transaction(async (tx) => {
    const refund = await tx.get(
      `SELECT r.amount, c.number FROM refunds r JOIN credit_notes c ON c.id = r.credit_note_id WHERE r.id = ? AND r.voided_at = ''`,
      [id],
    );
    if (!refund) throw notFound('This refund');
    await tx.run("UPDATE refunds SET voided_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), void_reason = ? WHERE id = ?", [reason, id]);
    await record(tx, 'Refund voided', refund.number, `${formatRupees(refund.amount)}. ${reason}`);
  });
}
