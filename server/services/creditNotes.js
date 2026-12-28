import { conflict, invalid, invalidField, notFound } from '../errors.js';
import { formatQuantity, formatRupees, mulDivRound } from '../../shared/money.js';
import { creditNoteDeadline, formatDate } from '../../shared/dates.js';
import { record } from './activity.js';
import { receiptFor, saveReceipt } from '../recovery/numbering.js';
import { requireBusiness } from './business.js';
import { getInvoice } from './invoices.js';
import { takeNextNumber } from './numbering.js';
import { checkMonthIsOpen } from './periodLock.js';
import { Filter, likePattern, PAGE_SIZE } from './search.js';

const CREDITED_AMOUNTS = ['taxable', 'cgst', 'sgst', 'igst'];

export async function listCreditNotes(db, filters) {
  return await db.read(async (tx) => {
    const filter = new Filter();
    if (filters.q) {
      filter.add("(c.number LIKE @q ESCAPE '\\' OR i.number LIKE @q ESCAPE '\\' OR i.customer_name LIKE @q ESCAPE '\\')", {
        q: likePattern(filters.q),
      });
    }
    if (filters.from) filter.add('c.note_date >= @from', { from: filters.from });
    if (filters.to) filter.add('c.note_date <= @to', { to: filters.to });
    const from = 'FROM credit_notes c JOIN invoices i ON i.id = c.invoice_id';
    const totals = await tx.get(
      `SELECT COUNT(*) AS count, COALESCE(SUM(CASE WHEN c.status = 'issued' THEN c.total END), 0) AS total ${from} ${filter.where}`,
      filter.params,
    );
    const rows = await tx.all(
      `SELECT c.id, c.number, c.note_date AS noteDate, c.total, c.status, c.reason,
         i.id AS invoiceId, i.number AS invoiceNumber, i.customer_name AS customerName
       ${from} ${filter.where} ORDER BY c.note_date DESC, c.id DESC LIMIT @limit OFFSET @offset`,
      { ...filter.params, limit: PAGE_SIZE, offset: (filters.page - 1) * PAGE_SIZE },
    );
    return { rows, ...totals, page: filters.page, pages: Math.max(1, Math.ceil(totals.count / PAGE_SIZE)) };
  });
}

export async function getCreditNote(db, id, today) {
  return await db.read(async (tx) => {
    const row = await tx.get('SELECT * FROM credit_notes WHERE id = ?', [id]);
    if (!row) throw notFound('This credit note');
    const invoice = await getInvoice(tx, row.invoice_id, today);
    const lines = await tx.all(
      `SELECT cl.id, l.description, l.hsn_sac AS hsnSac, l.unit, cl.qty_milli AS qtyMilli, l.rate_bp AS rateBp,
         cl.taxable, cl.cgst, cl.sgst, cl.igst, cl.total
       FROM credit_note_lines cl JOIN invoice_lines l ON l.id = cl.invoice_line_id
       WHERE cl.credit_note_id = ? ORDER BY l.position`,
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
    };
  });
}

const NOTHING_CREDITED = { qtyMilli: 0, taxable: 0, cgst: 0, sgst: 0, igst: 0 };

/** What earlier credit notes already took from each line of an invoice. One query for all lines. */
async function alreadyCredited(db, invoiceId) {
  const rows = await db.all(
    `SELECT cl.invoice_line_id AS lineId, SUM(cl.qty_milli) AS qtyMilli, SUM(cl.taxable) AS taxable,
         SUM(cl.cgst) AS cgst, SUM(cl.sgst) AS sgst, SUM(cl.igst) AS igst
       FROM credit_note_lines cl JOIN credit_notes c ON c.id = cl.credit_note_id
       WHERE c.invoice_id = ? AND c.status = 'issued' GROUP BY cl.invoice_line_id`,
    [invoiceId],
  );
  return new Map(rows.map(({ lineId, ...amounts }) => [lineId, amounts]));
}

/**
 * Credit part or all of a line. The amounts follow the quantity. The last part takes
 * whatever is left, so a fully credited line comes to exactly zero with no stray paisa.
 */
export function creditLine(line, qtyMilli, credited) {
  const isLastPart = credited.qtyMilli + qtyMilli === line.qtyMilli;
  const amounts = {};
  for (const field of CREDITED_AMOUNTS) {
    const left = line[field] - credited[field];
    amounts[field] = isLastPart ? left : Math.min(left, mulDivRound(line[field], qtyMilli, line.qtyMilli));
  }
  return { ...amounts, total: amounts.taxable + amounts.cgst + amounts.sgst + amounts.igst };
}

export async function createCreditNote(db, input, today) {
  return await db.transaction(async (tx) => {
    const done = await receiptFor(tx, 'credit_note');
    if (done) return await getCreditNote(tx, done, today);
    const business = await requireBusiness(tx);
    const invoice = await getInvoice(tx, input.invoiceId, today);
    if (invoice.state === 'cancelled') throw conflict('A cancelled invoice cannot have a credit note.');
    if (input.noteDate > today) throw invalidField('noteDate', 'The date cannot be in the future.');
    if (input.noteDate < invoice.invoiceDate) throw invalidField('noteDate', 'The date cannot be before the invoice date.');
    await checkMonthIsOpen(tx, input.noteDate, 'noteDate');
    const deadline = creditNoteDeadline(invoice.invoiceDate);
    if (input.noteDate > deadline) {
      throw invalidField('noteDate', `GST on this invoice could be reduced only until ${formatDate(deadline)}. Ask your CA what to do.`);
    }

    const lines = [];
    const creditedByLine = await alreadyCredited(tx, invoice.id);
    for (const [index, entry] of input.lines.entries()) {
      const line = invoice.lines.find((candidate) => candidate.id === entry.invoiceLineId);
      if (!line) throw invalid('One of the items is not on this invoice.');
      const credited = creditedByLine.get(line.id) ?? NOTHING_CREDITED;
      const available = line.qtyMilli - credited.qtyMilli;
      if (entry.qtyMilli > available) {
        throw invalidField(`lines.${index}.qtyMilli`, `Only ${formatQuantity(available)} of ${line.description} can still be credited.`);
      }
      lines.push({ invoiceLineId: line.id, qtyMilli: entry.qtyMilli, ...creditLine(line, entry.qtyMilli, credited) });
    }

    const sum = (field) => lines.reduce((total, line) => total + line[field], 0);
    const quantityLeft = invoice.lines.reduce((total, line) => total + line.qtyMilli - line.creditedMilli, 0) - sum('qtyMilli');
    // The invoice's round-off is credited together with its last item.
    const roundOff =
      quantityLeft === 0
        ? invoice.roundOff -
          (await tx.get("SELECT COALESCE(SUM(round_off), 0) AS n FROM credit_notes WHERE invoice_id = ? AND status = 'issued'", [invoice.id])).n
        : 0;

    const { fy, seq, number } = await takeNextNumber(tx, 'credit_note', business.creditNotePrefix, input.noteDate);
    const { lastInsertRowid: creditNoteId } = await tx.run(
      `INSERT INTO credit_notes (number, fy, seq, note_date, invoice_id, reason, taxable, cgst, sgst, igst, round_off, total)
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
        total: sum('total') + roundOff,
      },
    );
    const insertLineSql = `INSERT INTO credit_note_lines (credit_note_id, invoice_line_id, qty_milli, taxable, cgst, sgst, igst, total)
       VALUES (@creditNoteId, @invoiceLineId, @qtyMilli, @taxable, @cgst, @sgst, @igst, @total)`;
    await tx.batch(lines.map((line) => ({ sql: insertLineSql, params: { ...line, creditNoteId } })));
    await record(tx, 'Credit note created', number, `For ${invoice.number}, ${formatRupees(sum('total') + roundOff)}. ${input.reason}`);
    await saveReceipt(tx, 'credit_note', creditNoteId);
    return await getCreditNote(tx, creditNoteId, today);
  });
}

export async function cancelCreditNote(db, id, reason, today) {
  return await db.transaction(async (tx) => {
    const note = await getCreditNote(tx, id, today);
    if (note.status === 'cancelled') throw conflict('This credit note is already cancelled.');
    await checkMonthIsOpen(tx, note.noteDate);
    await tx.run("UPDATE credit_notes SET status = 'cancelled', cancel_reason = ? WHERE id = ?", [reason, id]);
    await record(tx, 'Credit note cancelled', note.number, reason);
    return await getCreditNote(tx, id, today);
  });
}
