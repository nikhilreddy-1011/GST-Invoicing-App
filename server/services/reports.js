import { addDays, formatDate } from '../../shared/dates.js';
import { getCustomer } from './customers.js';
import { date, money, text } from './tables.js';

const PARTY = [text('customerName', 'Customer'), text('gstin', 'GSTIN')];
const TAXES = [money('taxable', 'Taxable value'), money('igst', 'IGST'), money('cgst', 'CGST'), money('sgst', 'SGST/UTGST')];

const daysBetween = (from, to) => Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000);

const AGE_GROUPS = [
  ['notDue', 'Not due yet', 0],
  ['upTo30', '1 to 30 days', 30],
  ['upTo60', '31 to 60 days', 60],
  ['upTo90', '61 to 90 days', 90],
  ['over90', 'Over 90 days', Infinity],
];

/** Who owes money, and for how long it has been late. */
export async function ageingReport(db, today) {
  const unpaid = await db.all(`SELECT c.id, c.name AS customerName, c.gstin, i.due_date AS dueDate, b.balance
       FROM invoices i JOIN invoice_balances b ON b.invoice_id = i.id JOIN customers c ON c.id = i.customer_id
       WHERE b.balance <> 0`);
  const customers = new Map();
  for (const invoice of unpaid) {
    if (!customers.has(invoice.id)) {
      const zeros = Object.fromEntries([...AGE_GROUPS.map(([key]) => key), 'owedBack', 'total'].map((key) => [key, 0]));
      customers.set(invoice.id, { customerName: invoice.customerName, gstin: invoice.gstin || 'Unregistered', ...zeros });
    }
    const row = customers.get(invoice.id);
    const late = Math.max(0, daysBetween(invoice.dueDate, today));
    const group = invoice.balance < 0 ? 'owedBack' : AGE_GROUPS.find(([, , limit]) => late <= limit)[0];
    row[group] += invoice.balance;
    row.total += invoice.balance;
  }
  return {
    title: `Money owed on ${formatDate(today)}`,
    help: 'Unpaid invoices by how late they are. "You owe back" is money that customers paid for goods they returned.',
    columns: [...PARTY, ...AGE_GROUPS.map(([key, label]) => money(key, label)), money('owedBack', 'You owe back'), money('total', 'Total')],
    rows: [...customers.values()].sort((a, b) => b.total - a.total),
  };
}

/** Everything between the business and one customer, with a running balance. */
export async function customerStatement(db, customerId, from, to) {
  return await db.read(async (tx) => {
    const customer = await getCustomer(tx, customerId);
    const entries = await tx.all(
      `SELECT invoice_date AS date, 1 AS step, 'Invoice' AS kind, number, total AS charge, NULL AS credit
         FROM invoices WHERE customer_id = @customerId AND status = 'issued' AND invoice_date <= @to
       UNION ALL
       SELECT c.note_date, 2, 'Credit note', c.number, NULL, c.total
         FROM credit_notes c JOIN invoices i ON i.id = c.invoice_id
         WHERE i.customer_id = @customerId AND c.status = 'issued' AND c.note_date <= @to
       UNION ALL
       SELECT d.note_date, 2, 'Debit note', d.number, d.total, NULL
         FROM debit_notes d JOIN invoices i ON i.id = d.invoice_id
         WHERE i.customer_id = @customerId AND d.status = 'issued' AND d.note_date <= @to
       UNION ALL
       SELECT p.payment_date, 3, 'Payment', TRIM(i.number || ' ' || p.reference), NULL, p.amount
         FROM payments p JOIN invoices i ON i.id = p.invoice_id
         WHERE i.customer_id = @customerId AND p.voided_at = '' AND p.payment_date <= @to
       UNION ALL
       SELECT r.refund_date, 4, 'Refund', TRIM(i.number || ' ' || r.reference), r.amount, NULL
         FROM refunds r JOIN invoices i ON i.id = r.invoice_id
         WHERE i.customer_id = @customerId AND r.voided_at = '' AND r.refund_date <= @to
       ORDER BY 1, 2, 4`,
      { customerId, to },
    );

    let balance = 0;
    const rows = [];
    for (const { step: _step, ...entry } of entries) {
      balance += (entry.charge ?? 0) - (entry.credit ?? 0);
      if (entry.date >= from) rows.push({ ...entry, balance });
    }
    const opening = balance - rows.reduce((total, row) => total + (row.charge ?? 0) - (row.credit ?? 0), 0);
    return {
      title: `Statement for ${customer.name}`,
      help: `${formatDate(from)} to ${formatDate(to)}.${customer.gstin ? ` GSTIN ${customer.gstin}.` : ''}`,
      columns: [
        date('date', 'Date'),
        text('kind', 'Entry'),
        text('number', 'Number'),
        money('charge', 'Charged'),
        money('credit', 'Paid or credited'),
        money('balance', 'Balance'),
      ],
      rows: [
        { date: from, kind: 'Balance brought forward', number: '', charge: null, credit: null, balance: opening },
        ...rows,
        { date: to, kind: 'Balance due', number: '', charge: null, credit: null, balance },
      ],
    };
  });
}

/** Every invoice and credit note of a period, one row each. */
export async function salesRegister(db, from, to) {
  const rows = await db.all(
    `SELECT invoice_date AS date, 'Invoice' AS kind, number, customer_name AS customerName, customer_gstin AS gstin,
         taxable, igst, cgst, sgst, round_off AS roundOff, total
       FROM invoices WHERE status = 'issued' AND invoice_date BETWEEN @from AND @to
       UNION ALL
       SELECT d.note_date, 'Debit note', d.number, i.customer_name, i.customer_gstin,
         d.taxable, d.igst, d.cgst, d.sgst, d.round_off, d.total
       FROM debit_notes d JOIN invoices i ON i.id = d.invoice_id
       WHERE d.status = 'issued' AND d.note_date BETWEEN @from AND @to
       UNION ALL
       SELECT c.note_date, 'Credit note', c.number, i.customer_name, i.customer_gstin,
         -c.taxable, -c.igst, -c.cgst, -c.sgst, -c.round_off, -c.total
       FROM credit_notes c JOIN invoices i ON i.id = c.invoice_id
       WHERE c.status = 'issued' AND c.note_date BETWEEN @from AND @to
       ORDER BY 1, 3`,
    { from, to },
  );
  return {
    title: 'Sales register',
    help: `${formatDate(from)} to ${formatDate(to)}. Credit notes are shown as negative amounts.`,
    columns: [
      date('date', 'Date'),
      text('kind', 'Document'),
      text('number', 'Number'),
      ...PARTY,
      ...TAXES,
      money('roundOff', 'Round off'),
      money('total', 'Total'),
    ],
    rows: rows.map((row) => ({ ...row, gstin: row.gstin || 'Unregistered' })),
  };
}

/** What sells best, after returns. */
export async function itemSales(db, from, to) {
  const rows = await db.all(
    `SELECT description, hsn_sac AS hsnSac, unit, SUM(qty) AS qtyMilli, SUM(taxable) AS taxable, SUM(tax) AS tax, COUNT(DISTINCT invoice_id) AS invoices
       FROM (
         SELECT l.description, l.hsn_sac, l.unit, l.qty_milli AS qty, l.taxable, l.cgst + l.sgst + l.igst AS tax, l.invoice_id
         FROM invoice_lines l JOIN invoices i ON i.id = l.invoice_id
         WHERE i.status = 'issued' AND i.invoice_date BETWEEN @from AND @to
         UNION ALL
         SELECT l.description, l.hsn_sac, l.unit, 0, dl.taxable, dl.cgst + dl.sgst + dl.igst, NULL
         FROM debit_note_lines dl JOIN debit_notes d ON d.id = dl.debit_note_id JOIN invoice_lines l ON l.id = dl.invoice_line_id
         WHERE d.status = 'issued' AND d.note_date BETWEEN @from AND @to
         UNION ALL
         SELECT l.description, l.hsn_sac, l.unit, -cl.qty_milli, -cl.taxable, -(cl.cgst + cl.sgst + cl.igst), NULL
         FROM credit_note_lines cl JOIN credit_notes c ON c.id = cl.credit_note_id JOIN invoice_lines l ON l.id = cl.invoice_line_id
         WHERE c.status = 'issued' AND c.note_date BETWEEN @from AND @to
       )
       GROUP BY description, hsn_sac, unit ORDER BY taxable DESC, description`,
    { from, to },
  );
  return {
    title: 'Sales by item',
    help: `${formatDate(from)} to ${formatDate(to)}, before GST and after credit notes.`,
    columns: [
      text('description', 'Item'),
      text('hsnSac', 'HSN/SAC'),
      text('unit', 'Unit'),
      { key: 'invoices', label: 'Invoices', type: 'number' },
      { key: 'qtyMilli', label: 'Quantity', type: 'quantity' },
      money('taxable', 'Sales'),
      money('tax', 'GST'),
    ],
    rows,
  };
}

/** The first day of a report when none is chosen: 30 days back. */
export const defaultFrom = (today) => addDays(today, -30);
