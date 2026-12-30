import { periodRange } from '../../shared/dates.js';
import { toDecimal } from '../../shared/money.js';
import { largeB2cLimitPaise } from '../../shared/gst.js';
import { csvFile, csvLine, date, money, tableToCsv, text } from './tables.js';

const TAX_FIELDS = ['taxable', 'igst', 'cgst', 'sgst'];

const TAX_COLUMNS = [money('taxable', 'Taxable value'), money('igst', 'IGST'), money('cgst', 'CGST'), money('sgst', 'SGST/UTGST')];
const RATE = { key: 'rateBp', label: 'Rate', type: 'rate' };
const PLACE = { key: 'placeOfSupply', label: 'Place of supply', type: 'state' };

/**
 * Every line of the period's issued invoices, debit notes and credit notes in one shape.
 * Credit notes have sign -1; invoices and debit notes add.
 */
async function loadEntries(db, range) {
  const supply = `i.customer_name AS customerName, i.customer_gstin AS gstin, i.place_of_supply AS placeOfSupply,
    i.is_inter_state AS isInterState, i.total AS invoiceTotal, i.invoice_date AS invoiceDate,
    l.hsn_sac AS hsnSac, l.description, l.unit, l.rate_bp AS rateBp, l.supply_class AS supplyClass`;
  const sales = await db.all(
    `SELECT 1 AS sign, 'invoice' AS source, i.number, i.invoice_date AS date, i.total AS documentTotal, ${supply},
         l.qty_milli AS qtyMilli, l.taxable, l.igst, l.cgst, l.sgst
       FROM invoice_lines l JOIN invoices i ON i.id = l.invoice_id
       WHERE i.status = 'issued' AND i.invoice_date BETWEEN @from AND @to
       ORDER BY i.invoice_date, i.id, l.position`,
    range,
  );
  const debits = await db.all(
    `SELECT 1 AS sign, 'debit' AS source, d.number, d.note_date AS date, d.total AS documentTotal, i.number AS invoiceNumber, ${supply},
         0 AS qtyMilli, dl.taxable, dl.igst, dl.cgst, dl.sgst
       FROM debit_note_lines dl
       JOIN debit_notes d ON d.id = dl.debit_note_id
       JOIN invoice_lines l ON l.id = dl.invoice_line_id
       JOIN invoices i ON i.id = d.invoice_id
       WHERE d.status = 'issued' AND d.note_date BETWEEN @from AND @to
       ORDER BY d.note_date, d.id, l.position`,
    range,
  );
  const credits = await db.all(
    `SELECT -1 AS sign, 'credit' AS source, c.number, c.note_date AS date, c.total AS documentTotal, i.number AS invoiceNumber, ${supply},
         cl.qty_milli AS qtyMilli, cl.taxable, cl.igst, cl.cgst, cl.sgst
       FROM credit_note_lines cl
       JOIN credit_notes c ON c.id = cl.credit_note_id
       JOIN invoice_lines l ON l.id = cl.invoice_line_id
       JOIN invoices i ON i.id = c.invoice_id
       WHERE c.status = 'issued' AND c.note_date BETWEEN @from AND @to
       ORDER BY c.note_date, c.id, l.position`,
    range,
  );
  return [...sales, ...debits, ...credits];
}

/** Add up entries that share a key. With `signed`, credit notes are taken off the total. */
function group(entries, keyFields, { signed = true, keep = [], sum = TAX_FIELDS } = {}) {
  const groups = new Map();
  for (const entry of entries) {
    const key = keyFields.map((field) => entry[field]).join('|');
    if (!groups.has(key)) {
      const row = {};
      for (const field of [...keyFields, ...keep]) row[field] = entry[field];
      for (const field of sum) row[field] = 0;
      groups.set(key, row);
    }
    const row = groups.get(key);
    for (const field of sum) row[field] += entry[field] * (signed ? entry.sign : 1);
  }
  return [...groups.values()];
}

const by =
  (...fields) =>
  (a, b) => {
    for (const field of fields) {
      if (a[field] !== b[field]) return a[field] < b[field] ? -1 : 1;
    }
    return 0;
  };

const isLargeB2c = (entry) => !entry.gstin && Boolean(entry.isInterState) && entry.invoiceTotal > largeB2cLimitPaise(entry.invoiceDate);

function hsnRows(entries) {
  return group(entries, ['hsnSac', 'unit', 'rateBp'], { keep: ['description'], sum: ['qtyMilli', ...TAX_FIELDS] })
    .map((row) => ({ ...row, value: row.taxable + row.igst + row.cgst + row.sgst }))
    .sort(by('hsnSac', 'rateBp', 'unit'));
}

/** A 0% line made before 0% sales were classified counts as nil rated. */
const classOf = (entry) => entry.supplyClass || 'nil';

function nilRatedRows(entries) {
  const kinds = [
    ['Inter-state sales to registered customers', true, true],
    ['Sales within the state to registered customers', false, true],
    ['Inter-state sales to unregistered customers', true, false],
    ['Sales within the state to unregistered customers', false, false],
  ];
  return kinds
    .map(([kind, interState, registered]) => {
      const matching = entries.filter((entry) => Boolean(entry.isInterState) === interState && Boolean(entry.gstin) === registered);
      const value = (wanted) =>
        matching.filter((entry) => !wanted || classOf(entry) === wanted).reduce((total, entry) => total + entry.sign * entry.taxable, 0);
      return { kind, count: matching.length, nil: value('nil'), exempt: value('exempt'), nonGst: value('non_gst'), taxable: value() };
    })
    .filter((row) => row.count > 0)
    .map(({ count: _count, ...row }) => row);
}

/** One row per number series. A recovery or a changed prefix starts another series in the same month. */
async function documentRows(db, { from, to }) {
  const range = [from, to];
  const rows = [];
  for (const [table, dateColumn, kind, document] of [
    ['invoices', 'invoice_date', 'Invoices', 'invoice'],
    ['debit_notes', 'note_date', 'Debit notes', 'debit_note'],
    ['credit_notes', 'note_date', 'Credit notes', 'credit_note'],
  ]) {
    const series = new Map();
    for (const row of await db.all(`SELECT number, status FROM ${table} WHERE ${dateColumn} BETWEEN ? AND ? ORDER BY fy, seq`, range)) {
      const name = row.number.slice(0, row.number.lastIndexOf('/'));
      const entry = series.get(name) ?? { kind, first: row.number, count: 0, cancelled: 0, skipped: 0 };
      entry.last = row.number;
      entry.count++;
      if (row.status === 'cancelled') entry.cancelled++;
      series.set(name, entry);
    }
    for (const gap of await db.all('SELECT first, last, prefix, fy FROM skipped_numbers WHERE document = ? AND on_date BETWEEN ? AND ?', [
      document,
      ...range,
    ])) {
      const entry = series.get(`${gap.prefix}/${gap.fy}`);
      if (entry) entry.skipped += gap.last - gap.first + 1;
    }
    for (const entry of series.values()) rows.push({ ...entry, net: entry.count - entry.cancelled });
  }
  return rows;
}

/** Totals straight from the document headers, used to prove that the line-by-line tables add up. */
async function headerTotals(db, { from, to }) {
  const total = async (table, dateColumn) =>
    await db.get(
      `SELECT COUNT(*) AS count, COALESCE(SUM(taxable), 0) AS taxable, COALESCE(SUM(igst), 0) AS igst,
           COALESCE(SUM(cgst), 0) AS cgst, COALESCE(SUM(sgst), 0) AS sgst,
           COALESCE(SUM(round_off), 0) AS roundOff, COALESCE(SUM(total), 0) AS total
         FROM ${table} WHERE status = 'issued' AND ${dateColumn} BETWEEN ? AND ?`,
      [from, to],
    );
  const invoices = await total('invoices', 'invoice_date');
  const debitNotes = await total('debit_notes', 'note_date');
  const creditNotes = await total('credit_notes', 'note_date');
  const net = {};
  for (const field of [...TAX_FIELDS, 'roundOff', 'total']) net[field] = invoices[field] + debitNotes[field] - creditNotes[field];
  return { invoices, debitNotes, creditNotes, net };
}

/**
 * The monthly summary. Each table carries its own column definitions, so the
 * screen, the CSV file and the JSON file all show the same thing.
 */
export async function monthlySummary(db, period) {
  const range = periodRange(period);
  return await db.read(async (tx) => {
    const entries = await loadEntries(tx, { from: range.from, to: range.to });
    const taxed = entries.filter((entry) => entry.rateBp > 0);
    const nilRated = entries.filter((entry) => entry.rateBp === 0);
    const untyped = nilRated.filter((entry) => !entry.supplyClass).length;
    const sales = taxed.filter((entry) => entry.source === 'invoice');
    const debits = taxed.filter((entry) => entry.source === 'debit');
    const credits = taxed.filter((entry) => entry.source === 'credit');
    const registered = (entry) => Boolean(entry.gstin);

    const invoiceKey = ['number', 'rateBp'];
    const invoiceDetails = ['date', 'gstin', 'customerName', 'placeOfSupply', 'documentTotal'];
    const creditDetails = [...invoiceDetails, 'invoiceNumber'];
    const smallB2c = taxed.filter((entry) => !registered(entry) && !isLargeB2c(entry));

    const tables = [
      {
        id: 'b2b',
        title: 'B2B invoices',
        form: 'GSTR-1 table 4',
        help: 'Sales to customers who have a GSTIN, one row for each tax rate.',
        columns: [
          text('gstin', 'GSTIN'),
          text('customerName', 'Customer'),
          text('number', 'Invoice'),
          date('date', 'Date'),
          money('documentTotal', 'Invoice value'),
          PLACE,
          RATE,
          ...TAX_COLUMNS,
        ],
        rows: group(sales.filter(registered), invoiceKey, { keep: invoiceDetails }),
      },
      {
        id: 'b2cl',
        title: 'Large B2C invoices',
        form: 'GSTR-1 table 5',
        help: 'Inter-state sales above ₹1 lakh to customers without a GSTIN.',
        columns: [
          text('number', 'Invoice'),
          date('date', 'Date'),
          text('customerName', 'Customer'),
          money('documentTotal', 'Invoice value'),
          PLACE,
          RATE,
          money('taxable', 'Taxable value'),
          money('igst', 'IGST'),
        ],
        rows: group(sales.filter(isLargeB2c), invoiceKey, { keep: invoiceDetails }),
      },
      {
        id: 'b2cs',
        title: 'Other B2C sales',
        form: 'GSTR-1 table 7',
        help: 'All other sales to customers without a GSTIN, by state and rate. Credit notes are already taken off.',
        columns: [PLACE, RATE, ...TAX_COLUMNS],
        rows: group(smallB2c, ['placeOfSupply', 'rateBp']).sort(by('placeOfSupply', 'rateBp')),
      },
      {
        id: 'nil',
        title: 'Nil-rated sales',
        form: 'GSTR-1 table 8',
        help: `Items sold at 0% GST, after notes. ${untyped ? `${untyped} of these lines have no 0% type, because they were entered before one was required. They are counted as nil rated: check them with your accountant.` : 'Items with no 0% type chosen count as nil rated.'}`,
        columns: [text('kind', 'Kind of sale'), money('nil', 'Nil rated'), money('exempt', 'Exempt'), money('nonGst', 'Non-GST'), money('taxable', 'Value')],
        rows: nilRatedRows(nilRated),
      },
      {
        id: 'credit-notes-registered',
        title: 'Credit notes to registered customers',
        form: 'GSTR-1 table 9B',
        help: 'Shown as positive amounts, the way the return asks for them.',
        columns: [
          text('gstin', 'GSTIN'),
          text('customerName', 'Customer'),
          text('number', 'Credit note'),
          date('date', 'Date'),
          text('invoiceNumber', 'Against invoice'),
          money('documentTotal', 'Note value'),
          PLACE,
          RATE,
          ...TAX_COLUMNS,
        ],
        rows: group(credits.filter(registered), invoiceKey, { signed: false, keep: creditDetails }),
      },
      {
        id: 'credit-notes-unregistered',
        title: 'Credit notes for large B2C invoices',
        form: 'GSTR-1 table 9B',
        help: 'Only for invoices that were listed in table 5.',
        columns: [
          text('number', 'Credit note'),
          date('date', 'Date'),
          text('customerName', 'Customer'),
          text('invoiceNumber', 'Against invoice'),
          money('documentTotal', 'Note value'),
          PLACE,
          RATE,
          money('taxable', 'Taxable value'),
          money('igst', 'IGST'),
        ],
        rows: group(credits.filter(isLargeB2c), invoiceKey, { signed: false, keep: creditDetails }),
      },
      {
        id: 'debit-notes-registered',
        title: 'Debit notes to registered customers',
        form: 'GSTR-1 table 9B',
        help: 'Extra amounts charged on earlier invoices.',
        columns: [
          text('gstin', 'GSTIN'),
          text('customerName', 'Customer'),
          text('number', 'Debit note'),
          date('date', 'Date'),
          text('invoiceNumber', 'Against invoice'),
          money('documentTotal', 'Note value'),
          PLACE,
          RATE,
          ...TAX_COLUMNS,
        ],
        rows: group(debits.filter(registered), invoiceKey, { keep: creditDetails }),
      },
      {
        id: 'debit-notes-unregistered',
        title: 'Debit notes for large B2C invoices',
        form: 'GSTR-1 table 9B',
        help: 'Only for invoices that were listed in table 5.',
        columns: [
          text('number', 'Debit note'),
          date('date', 'Date'),
          text('customerName', 'Customer'),
          text('invoiceNumber', 'Against invoice'),
          money('documentTotal', 'Note value'),
          PLACE,
          RATE,
          money('taxable', 'Taxable value'),
          money('igst', 'IGST'),
        ],
        rows: group(debits.filter(isLargeB2c), invoiceKey, { keep: creditDetails }),
      },
      ...[
        ['hsn-b2b', 'HSN summary, B2B', entries.filter(registered)],
        ['hsn-b2c', 'HSN summary, B2C', entries.filter((entry) => !registered(entry))],
      ].map(([id, title, rows]) => ({
        id,
        title,
        form: 'GSTR-1 table 12',
        help: 'Quantities and amounts for each HSN or SAC code, after credit notes.',
        columns: [
          text('hsnSac', 'HSN/SAC'),
          text('description', 'Description'),
          text('unit', 'Unit'),
          { key: 'qtyMilli', label: 'Quantity', type: 'quantity' },
          RATE,
          money('value', 'Total value'),
          ...TAX_COLUMNS,
        ],
        rows: hsnRows(rows),
      })),
      {
        id: 'documents',
        title: 'Documents issued',
        form: 'GSTR-1 table 13',
        help: 'The number series used in the month, including cancelled documents.',
        columns: [
          text('kind', 'Document'),
          text('first', 'From'),
          text('last', 'To'),
          { key: 'count', label: 'Total', type: 'number' },
          { key: 'cancelled', label: 'Cancelled', type: 'number' },
          { key: 'net', label: 'Net issued', type: 'number' },
        ],
        rows: await documentRows(tx, range),
      },
      {
        id: 'rates',
        title: 'Tax by rate',
        form: 'For your CA',
        help: 'Tax charged on sales at each rate, after credit notes.',
        columns: [RATE, ...TAX_COLUMNS, money('tax', 'Total tax')],
        rows: group(entries, ['rateBp'])
          .map((row) => ({ ...row, tax: row.igst + row.cgst + row.sgst }))
          .sort(by('rateBp')),
      },
      {
        id: '3b-outward',
        title: 'Outward supplies',
        form: 'GSTR-3B table 3.1',
        help: 'Zero-rated exports and reverse charge are not recorded by this app, and neither is input tax credit.',
        columns: [text('kind', 'Nature of supplies'), ...TAX_COLUMNS],
        rows: [
          ['(a) Taxable sales, other than zero-rated and nil-rated', taxed],
          ['(c) Nil-rated and exempt sales', nilRated.filter((entry) => classOf(entry) !== 'non_gst')],
          ['(e) Non-GST outward supplies', nilRated.filter((entry) => classOf(entry) === 'non_gst')],
        ].map(([kind, rows]) => ({ kind, ...(group(rows, [])[0] ?? { taxable: 0, igst: 0, cgst: 0, sgst: 0 }) })),
      },
      {
        id: 'supply-split',
        title: 'Sales within the state and to other states',
        form: 'For your CA',
        help: 'All sales of the period after notes, including 0% sales.',
        columns: [text('kind', 'Kind of sale'), ...TAX_COLUMNS],
        rows: [
          ['Within the state', entries.filter((entry) => !entry.isInterState)],
          ['To other states', entries.filter((entry) => entry.isInterState)],
        ].map(([kind, rows]) => ({ kind, ...(group(rows, [])[0] ?? { taxable: 0, igst: 0, cgst: 0, sgst: 0 }) })),
      },
      {
        id: '3b-inter-state',
        title: 'Inter-state sales to unregistered customers',
        form: 'GSTR-3B table 3.2',
        help: 'By place of supply. These amounts are already part of 3.1(a).',
        columns: [PLACE, money('taxable', 'Taxable value'), money('igst', 'IGST')],
        rows: group(
          taxed.filter((entry) => !registered(entry) && entry.isInterState),
          ['placeOfSupply'],
        ).sort(by('placeOfSupply')),
      },
    ];

    // Numbers that were held but never used are rare, so their column appears only when there are some.
    const documents = tables.find((table) => table.id === 'documents');
    if (documents.rows.some((row) => row.skipped)) documents.columns.push({ key: 'skipped', label: 'Numbers not used', type: 'number' });

    // Debit note tables appear only when there are debit notes, which are rare.
    const shown = tables.filter((table) => !table.id.startsWith('debit-notes') || table.rows.length);
    const totals = await headerTotals(tx, range);
    const lineTotals = group(entries, [])[0] ?? { taxable: 0, igst: 0, cgst: 0, sgst: 0 };
    const split = (rows) => {
      const sum = group(rows, [])[0] ?? { taxable: 0, igst: 0, cgst: 0, sgst: 0 };
      return { ...sum, tax: sum.igst + sum.cgst + sum.sgst, total: TAX_FIELDS.reduce((total, field) => total + sum[field], 0) };
    };

    return {
      month: period,
      label: range.label,
      totals,
      b2b: split(entries.filter(registered)),
      b2c: split(entries.filter((entry) => !registered(entry))),
      reconciled:
        TAX_FIELDS.every((field) => lineTotals[field] === totals.net[field]) &&
        TAX_FIELDS.reduce((total, field) => total + lineTotals[field], totals.net.roundOff) === totals.net.total,
      tables: shown,
    };
  });
}

/** One table, or every table one after another when no table is named. */
export function summaryToCsv(summary, tableId) {
  const lines = [];
  if (tableId) {
    lines.push(...tableToCsv(summary.tables.find((table) => table.id === tableId)));
  } else {
    lines.push(csvLine([`GST summary for ${summary.label}`]), '');
    lines.push(csvLine(['', 'Count', 'Taxable value', 'IGST', 'CGST', 'SGST/UTGST', 'Round off', 'Total']));
    const { invoices, debitNotes, creditNotes, net } = summary.totals;
    const totalsLine = (label, row, count) => csvLine([label, count, ...[...TAX_FIELDS, 'roundOff', 'total'].map((field) => toDecimal(row[field]))]);
    lines.push(totalsLine('Invoices', invoices, invoices.count));
    if (debitNotes.count) lines.push(totalsLine('Debit notes', debitNotes, debitNotes.count));
    lines.push(totalsLine('Credit notes', creditNotes, creditNotes.count));
    lines.push(totalsLine('Net', net, ''));
    for (const table of summary.tables) lines.push('', csvLine([`${table.title} (${table.form})`]), ...tableToCsv(table));
  }
  return csvFile(lines);
}

/** Amounts in rupees with two decimals, rates in percent, dates as YYYY-MM-DD. */
export function summaryToJson(summary, business) {
  const amounts = (row) => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, key === 'count' ? value : Number(toDecimal(value))]));
  const cell = (type, value) => {
    if (type === 'money') return Number(toDecimal(value));
    if (type === 'rate') return value / 100;
    if (type === 'quantity') return value / 1000;
    return value;
  };
  const nameFor = { rateBp: 'ratePercent', qtyMilli: 'quantity' };
  return {
    gstin: business?.gstin ?? '',
    businessName: business?.name ?? '',
    month: summary.month,
    totals: {
      invoices: amounts(summary.totals.invoices),
      debitNotes: amounts(summary.totals.debitNotes),
      creditNotes: amounts(summary.totals.creditNotes),
      net: amounts(summary.totals.net),
      b2b: amounts(summary.b2b),
      b2c: amounts(summary.b2c),
    },
    tables: Object.fromEntries(
      summary.tables.map((table) => [
        table.id,
        {
          title: table.title,
          form: table.form,
          rows: table.rows.map((row) =>
            Object.fromEntries(table.columns.map((column) => [nameFor[column.key] ?? column.key, cell(column.type, row[column.key])])),
          ),
        },
      ]),
    ),
  };
}
