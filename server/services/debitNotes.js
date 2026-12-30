// A debit note raises the value of an issued invoice (section 34(3) of the CGST Act), for example
// when the price charged was too low. The invoice itself is left as it was.
import { conflict, invalid, invalidField, notFound } from '../errors.js';
import { formatRupees, mulDivRound } from '../../shared/money.js';
import { roundOffFor } from '../../shared/tax.js';
import { record } from './activity.js';
import { receiptFor, saveReceipt } from '../recovery/numbering.js';
import { requireBusiness } from './business.js';
import { getInvoice, unsupportedReason } from './invoices.js';
import { recordConfirmations } from './documentParts.js';
import { taxedOnRetailPrice } from '../../shared/support.js';
import { takeNextNumber } from './numbering.js';
import { checkMonthIsOpen } from './periodLock.js';
import { Filter, likePattern, PAGE_SIZE } from './search.js';

export async function listDebitNotes(db, filters) {
  return await db.read(async (tx) => {
    const filter = new Filter();
    if (filters.q) {
      filter.add("(d.number LIKE @q ESCAPE '\\' OR i.number LIKE @q ESCAPE '\\' OR i.customer_name LIKE @q ESCAPE '\\')", {
        q: likePattern(filters.q),
      });
    }
    if (filters.from) filter.add('d.note_date >= @from', { from: filters.from });
    if (filters.to) filter.add('d.note_date <= @to', { to: filters.to });
    const from = 'FROM debit_notes d JOIN invoices i ON i.id = d.invoice_id';
    const totals = await tx.get(
      `SELECT COUNT(*) AS count, COALESCE(SUM(CASE WHEN d.status = 'issued' THEN d.total END), 0) AS total ${from} ${filter.where}`,
      filter.params,
    );
    const rows = await tx.all(
      `SELECT d.id, d.number, d.note_date AS noteDate, d.total, d.status, d.reason,
         i.id AS invoiceId, i.number AS invoiceNumber, i.customer_name AS customerName
       ${from} ${filter.where} ORDER BY d.note_date DESC, d.id DESC LIMIT @limit OFFSET @offset`,
      { ...filter.params, limit: PAGE_SIZE, offset: (filters.page - 1) * PAGE_SIZE },
    );
    return { rows, ...totals, page: filters.page, pages: Math.max(1, Math.ceil(totals.count / PAGE_SIZE)) };
  });
}

export async function getDebitNote(db, id, today) {
  return await db.read(async (tx) => {
    const row = await tx.get('SELECT * FROM debit_notes WHERE id = ?', [id]);
    if (!row) throw notFound('This debit note');
    const invoice = await getInvoice(tx, row.invoice_id, today);
    const lines = await tx.all(
      `SELECT dl.id, l.description, l.hsn_sac AS hsnSac, l.unit, l.rate_bp AS rateBp,
         dl.taxable, dl.cgst, dl.sgst, dl.igst, dl.total
       FROM debit_note_lines dl JOIN invoice_lines l ON l.id = dl.invoice_line_id
       WHERE dl.debit_note_id = ? ORDER BY l.position`,
      [id],
    );
    return {
      id: row.id,
      number: row.number,
      noteDate: row.note_date,
      reason: row.reason,
      status: row.status,
      cancelReason: row.cancel_reason,
      invoiceId: invoice.id,
      invoiceNumber: invoice.number,
      invoiceDate: invoice.invoiceDate,
      supplier: invoice.supplier,
      customer: invoice.customer,
      placeOfSupply: invoice.placeOfSupply,
      isInterState: invoice.isInterState,
      taxable: row.taxable,
      cgst: row.cgst,
      sgst: row.sgst,
      igst: row.igst,
      roundOff: row.round_off,
      total: row.total,
      lines,
      originalTreatmentConfirmed: Boolean(
        await tx.get("SELECT 1 FROM rate_confirmations WHERE document = 'debit_note' AND kind = 'original_treatment' AND document_id = ?", [id]),
      ),
    };
  });
}

/** Tax on the extra amount, at the rate the line was invoiced at. */
export function debitLine(line, taxable, isInterState) {
  const half = isInterState ? 0 : mulDivRound(taxable, line.rateBp, 20000);
  const igst = isInterState ? mulDivRound(taxable, line.rateBp, 10000) : 0;
  return { taxable, cgst: half, sgst: half, igst, total: taxable + half * 2 + igst };
}

export async function createDebitNote(db, input, today) {
  return await db.transaction(async (tx) => {
    const done = await receiptFor(tx, 'debit_note');
    if (done) return await getDebitNote(tx, done, today);
    const business = await requireBusiness(tx);
    const invoice = await getInvoice(tx, input.invoiceId, today);
    if (invoice.state === 'cancelled') throw conflict('A cancelled invoice cannot have a debit note.');
    if (input.noteDate > today) throw invalidField('noteDate', 'The date cannot be in the future.');
    if (input.noteDate < invoice.invoiceDate) throw invalidField('noteDate', 'The date cannot be before the invoice date.');
    await checkMonthIsOpen(tx, input.noteDate, 'noteDate');

    // Section 34(3) requires a debit note when too little was charged, also on an invoice of a kind
    // this app no longer supports. It then keeps the original rate, and only if the user confirms it.
    const unsupported = await unsupportedReason(tx, invoice);
    const chosen = input.lines.map((entry) => invoice.lines.find((candidate) => candidate.id === entry.invoiceLineId)).filter(Boolean);
    if (chosen.some((line) => taxedOnRetailPrice(line, invoice.invoiceDate))) {
      throw invalid(
        'UNSUPPORTED: the tax on this item follows its retail sale price, so this app cannot work out the extra tax. Ask your accountant to prepare the debit note.',
      );
    }
    if (unsupported && !input.originalTreatmentConfirmed) {
      const message = 'Confirm with your accountant that the tax treatment on the original invoice is correct, then tick the box.';
      throw invalid(`${unsupported} ${message}`, { originalTreatmentConfirmed: message });
    }

    const lines = input.lines.map((entry) => {
      const line = invoice.lines.find((candidate) => candidate.id === entry.invoiceLineId);
      if (!line) throw invalid('One of the items is not on this invoice.');
      return { invoiceLineId: line.id, ...debitLine(line, entry.amountPaise, invoice.isInterState) };
    });
    const sum = (field) => lines.reduce((total, line) => total + line[field], 0);
    const roundOff = business.roundToRupee ? roundOffFor(sum('total')) : 0;
    const total = sum('total') + roundOff;
    if (!Number.isSafeInteger(total)) throw invalid('The debit note total is too large.');

    const { fy, seq, number } = await takeNextNumber(tx, 'debit_note', business.debitNotePrefix, input.noteDate);
    const { lastInsertRowid: id } = await tx.run(
      `INSERT INTO debit_notes (number, fy, seq, note_date, invoice_id, reason, taxable, cgst, sgst, igst, round_off, total)
       VALUES (@number, @fy, @seq, @noteDate, @invoiceId, @reason, @taxable, @cgst, @sgst, @igst, @roundOff, @total)`,
      {
        number,
        fy,
        seq,
        noteDate: input.noteDate,
        invoiceId: invoice.id,
        reason: input.reason,
        taxable: sum('taxable'),
        cgst: sum('cgst'),
        sgst: sum('sgst'),
        igst: sum('igst'),
        roundOff,
        total,
      },
    );
    const sql = `INSERT INTO debit_note_lines (debit_note_id, invoice_line_id, taxable, cgst, sgst, igst, total)
       VALUES (@id, @invoiceLineId, @taxable, @cgst, @sgst, @igst, @total)`;
    await tx.batch(lines.map((line) => ({ sql, params: { ...line, id } })));
    if (unsupported) {
      await recordConfirmations(tx, 'debit_note', id, number, chosen.map((line) => ({ ...line, confirmReason: input.reason })), 'original_treatment');
    }
    await record(
      tx,
      'Debit note created',
      number,
      `For ${invoice.number}, ${formatRupees(total)}. ${input.reason}${unsupported ? ' Original tax treatment of an unsupported supply confirmed by the user.' : ''}`,
    );
    await saveReceipt(tx, 'debit_note', id);
    return await getDebitNote(tx, id, today);
  });
}

export async function cancelDebitNote(db, id, reason, today) {
  return await db.transaction(async (tx) => {
    const note = await getDebitNote(tx, id, today);
    if (note.status === 'cancelled') throw conflict('This debit note is already cancelled.');
    await checkMonthIsOpen(tx, note.noteDate);
    const invoice = await getInvoice(tx, note.invoiceId, today);
    if (invoice.balance - note.total < Math.min(0, invoice.balance)) {
      throw conflict('The customer has already paid this amount. Remove the payment, or correct it with a credit note.');
    }
    await tx.run("UPDATE debit_notes SET status = 'cancelled', cancel_reason = ? WHERE id = ?", [reason, id]);
    await record(tx, 'Debit note cancelled', note.number, reason);
    return await getDebitNote(tx, id, today);
  });
}
