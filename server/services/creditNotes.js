import { conflict, invalid, invalidField, notFound } from '../errors.js';
import { formatQuantity, formatRupees, mulDivRound } from '../../shared/money.js';
import { creditNoteDeadline, formatDate } from '../../shared/dates.js';
import { record } from './activity.js';
import { requireBusiness } from './business.js';
import { getInvoice } from './invoices.js';
import { takeNextNumber } from './numbering.js';
import { checkMonthIsOpen } from './periodLock.js';
import { Filter, likePattern, PAGE_SIZE } from './search.js';

const CREDITED_AMOUNTS = ['taxable', 'cgst', 'sgst', 'igst'];

export function listCreditNotes(db, filters) {
  const filter = new Filter();
  if (filters.q) {
    filter.add("(c.number LIKE @q ESCAPE '\\' OR i.number LIKE @q ESCAPE '\\' OR i.customer_name LIKE @q ESCAPE '\\')", {
      q: likePattern(filters.q),
    });
  }
  if (filters.from) filter.add('c.note_date >= @from', { from: filters.from });
  if (filters.to) filter.add('c.note_date <= @to', { to: filters.to });
  const from = 'FROM credit_notes c JOIN invoices i ON i.id = c.invoice_id';
  const totals = db
    .prepare(`SELECT COUNT(*) AS count, COALESCE(SUM(CASE WHEN c.status = 'issued' THEN c.total END), 0) AS total ${from} ${filter.where}`)
    .get(filter.params);
  const rows = db
    .prepare(
      `SELECT c.id, c.number, c.note_date AS noteDate, c.total, c.status, c.reason,
         i.id AS invoiceId, i.number AS invoiceNumber, i.customer_name AS customerName
       ${from} ${filter.where} ORDER BY c.note_date DESC, c.id DESC LIMIT @limit OFFSET @offset`,
    )
    .all({ ...filter.params, limit: PAGE_SIZE, offset: (filters.page - 1) * PAGE_SIZE });
  return { rows, ...totals, page: filters.page, pages: Math.max(1, Math.ceil(totals.count / PAGE_SIZE)) };
}

export function getCreditNote(db, id, today) {
  const row = db.prepare('SELECT * FROM credit_notes WHERE id = ?').get(id);
  if (!row) throw notFound('This credit note');
  const invoice = getInvoice(db, row.invoice_id, today);
  const lines = db
    .prepare(
      `SELECT cl.id, l.description, l.hsn_sac AS hsnSac, l.unit, cl.qty_milli AS qtyMilli, l.rate_bp AS rateBp,
         cl.taxable, cl.cgst, cl.sgst, cl.igst, cl.total
       FROM credit_note_lines cl JOIN invoice_lines l ON l.id = cl.invoice_line_id
       WHERE cl.credit_note_id = ? ORDER BY l.position`,
    )
    .all(id);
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
}

/** What earlier credit notes already took from an invoice line. */
function alreadyCredited(db, invoiceLineId) {
  return db
    .prepare(
      `SELECT COALESCE(SUM(cl.qty_milli), 0) AS qtyMilli, COALESCE(SUM(cl.taxable), 0) AS taxable,
         COALESCE(SUM(cl.cgst), 0) AS cgst, COALESCE(SUM(cl.sgst), 0) AS sgst, COALESCE(SUM(cl.igst), 0) AS igst
       FROM credit_note_lines cl JOIN credit_notes c ON c.id = cl.credit_note_id
       WHERE cl.invoice_line_id = ? AND c.status = 'issued'`,
    )
    .get(invoiceLineId);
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

export function createCreditNote(db, input, today) {
  const business = requireBusiness(db);
  const invoice = getInvoice(db, input.invoiceId, today);
  if (invoice.state === 'cancelled') throw conflict('A cancelled invoice cannot have a credit note.');
  if (input.noteDate > today) throw invalidField('noteDate', 'The date cannot be in the future.');
  if (input.noteDate < invoice.invoiceDate) throw invalidField('noteDate', 'The date cannot be before the invoice date.');
  checkMonthIsOpen(db, input.noteDate, 'noteDate');
  const deadline = creditNoteDeadline(invoice.invoiceDate);
  if (input.noteDate > deadline) {
    throw invalidField('noteDate', `GST on this invoice could be reduced only until ${formatDate(deadline)}. Ask your CA what to do.`);
  }

  return db.transaction(() => {
    const lines = input.lines.map((entry, index) => {
      const line = invoice.lines.find((candidate) => candidate.id === entry.invoiceLineId);
      if (!line) throw invalid('One of the items is not on this invoice.');
      const credited = alreadyCredited(db, line.id);
      const available = line.qtyMilli - credited.qtyMilli;
      if (entry.qtyMilli > available) {
        throw invalidField(`lines.${index}.qtyMilli`, `Only ${formatQuantity(available)} of ${line.description} can still be credited.`);
      }
      return { invoiceLineId: line.id, qtyMilli: entry.qtyMilli, ...creditLine(line, entry.qtyMilli, credited) };
    });

    const sum = (field) => lines.reduce((total, line) => total + line[field], 0);
    const quantityLeft = invoice.lines.reduce((total, line) => total + line.qtyMilli - line.creditedMilli, 0) - sum('qtyMilli');
    // The invoice's round-off is credited together with its last item.
    const roundOff =
      quantityLeft === 0
        ? invoice.roundOff -
          db.prepare("SELECT COALESCE(SUM(round_off), 0) AS n FROM credit_notes WHERE invoice_id = ? AND status = 'issued'").get(invoice.id).n
        : 0;

    const { fy, seq, number } = takeNextNumber(db, 'credit_note', business.creditNotePrefix, input.noteDate);
    const { lastInsertRowid: creditNoteId } = db
      .prepare(
        `INSERT INTO credit_notes (number, fy, seq, note_date, invoice_id, reason, taxable, cgst, sgst, igst, round_off, total)
         VALUES (@number, @fy, @seq, @noteDate, @invoiceId, @reason, @taxable, @cgst, @sgst, @igst, @roundOff, @total)`,
      )
      .run({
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
      });
    const insertLine = db.prepare(
      `INSERT INTO credit_note_lines (credit_note_id, invoice_line_id, qty_milli, taxable, cgst, sgst, igst, total)
       VALUES (@creditNoteId, @invoiceLineId, @qtyMilli, @taxable, @cgst, @sgst, @igst, @total)`,
    );
    for (const line of lines) insertLine.run({ ...line, creditNoteId });
    record(db, 'Credit note created', number, `For ${invoice.number}, ${formatRupees(sum('total') + roundOff)}. ${input.reason}`);
    return getCreditNote(db, creditNoteId, today);
  })();
}

export function cancelCreditNote(db, id, reason, today) {
  const note = getCreditNote(db, id, today);
  if (note.status === 'cancelled') throw conflict('This credit note is already cancelled.');
  checkMonthIsOpen(db, note.noteDate);
  db.transaction(() => {
    db.prepare("UPDATE credit_notes SET status = 'cancelled', cancel_reason = ? WHERE id = ?").run(reason, id);
    record(db, 'Credit note cancelled', note.number, reason);
  })();
  return getCreditNote(db, id, today);
}
