// Made-up records for a new account that asks for them, `npm run sample`, automated tests and
// database checks. They go only into an empty book, see server/services/sample.js.
import { openBook } from '../../server/store.js';
import { addDays, addMonths } from '../../shared/dates.js';
import { gstinCheckCharacter } from '../../shared/gst.js';
import { saveBusiness } from '../../server/services/business.js';
import { createCustomer } from '../../server/services/customers.js';
import { createItem } from '../../server/services/items.js';
import { createInvoice, cancelInvoice, getInvoice } from '../../server/services/invoices.js';
import { createQuotation, setQuotationStatus } from '../../server/services/quotations.js';
import { createCreditNote } from '../../server/services/creditNotes.js';
import { recordPayment } from '../../server/services/payments.js';
import { SAMPLE_GSTIN, SAMPLE_REASON } from '../../shared/sample.js';

/** Made-up GSTINs: the format and checksum are valid, but the PAN inside is invented. */
const fakeGstin = (stateCode, pan) => {
  const start = `${stateCode}${pan}1Z`;
  return start + gstinCheckCharacter(start);
};

const BUSINESS = {
  name: 'Sahyadri Office Supplies',
  gstin: SAMPLE_GSTIN,
  address: 'Shop 4, Laxmi Market, Tilak Road',
  city: 'Pune',
  pincode: '411030',
  phone: '020 5550 0142',
  email: 'accounts@sahyadri.example',
  bankName: 'Example Bank, Tilak Road',
  bankAccountName: 'Sahyadri Office Supplies',
  bankAccount: '000012345678',
  bankIfsc: 'EXMP0000123',
  upiId: 'sahyadri@example',
  invoicePrefix: 'INV',
  creditNotePrefix: 'CRN',
  quotationPrefix: 'QTN',
  hsnDigits: 4,
  roundToRupee: true,
  paymentDays: 15,
  terms: 'Goods once sold are taken back only if damaged. Interest at 18% a year is charged on late payments.',
};

const customer = (name, gstin, stateCode, address, city, pincode, phone) => ({
  name,
  gstin,
  stateCode,
  address,
  city,
  pincode,
  phone,
  email: '',
  supplyLocation: 'india',
});
const CUSTOMERS = [
  customer('Deccan Coaching Classes', fakeGstin('27', 'ZZDCC0002A'), '27', '2nd Floor, Karve Road', 'Pune', '411004', '98220 00102'),
  customer('Konkan Freight Lines', fakeGstin('27', 'ZZKFL0003B'), '27', 'Plot 18, MIDC Taloja', 'Navi Mumbai', '410208', '98220 00103'),
  customer('Mandovi Hotels', fakeGstin('30', 'ZZMHO0004C'), '30', '18 June Road, Panaji', 'Panaji', '403001', '98220 00104'),
  customer('Cauvery Softworks', fakeGstin('29', 'ZZCSW0005D'), '29', '4th Block, Jayanagar', 'Bengaluru', '560011', '98220 00105'),
  customer('Sabarmati Textiles', fakeGstin('24', 'ZZSTX0006E'), '24', 'Ashram Road', 'Ahmedabad', '380009', '98220 00106'),
  customer('Charminar Diagnostics', fakeGstin('36', 'ZZCDG0007F'), '36', 'Banjara Hills, Road 12', 'Hyderabad', '500034', '98220 00107'),
  customer('Asha Deshpande', '', '27', 'Sadashiv Peth', 'Pune', '411030', '98220 00108'),
  customer('Imran Shaikh', '', '27', '', 'Pune', '', '98220 00109'),
  customer('Meera Nair', '', '32', 'Panampilly Nagar', 'Kochi', '682036', '98220 00110'),
  customer('Walk-in customer', '', '27', '', '', '', ''),
];

// Sample tax rates only. A real business should confirm its own rates with its CA.
const item = (name, kind, hsnSac, unit, rupees, ratePercent) => ({
  name,
  kind,
  hsnSac,
  unit,
  pricePaise: Math.round(rupees * 100),
  rateBp: ratePercent * 100,
});
const ITEMS = [
  item('A4 copier paper, 500 sheets', 'goods', '4802', 'PAC', 285, 18),
  item('Exercise book, 200 pages', 'goods', '4820', 'NOS', 58, 0),
  item('Lever arch file', 'goods', '4820', 'NOS', 142.5, 18),
  item('Laser printer toner', 'goods', '8443', 'NOS', 2849, 18),
  item('Office chair, mesh back', 'goods', '9403', 'NOS', 5490, 18),
  item('Desktop calculator', 'goods', '8470', 'NOS', 465, 18),
  item('Jute conference bag', 'goods', '4202', 'NOS', 219, 5),
  item('LED desk lamp', 'goods', '9405', 'NOS', 1249.99, 18),
  item('Printer servicing', 'service', '998713', 'NA', 1200, 18),
];

const percent = (value) => ({ discountType: 'percent', discountValue: value * 100 });
const rupeesOff = (value) => ({ discountType: 'amount', discountValue: value * 100 });

/** [day of month, customer index, [[item index, quantity, discount], ...]] */
const LAST_MONTH = [
  [
    1,
    0,
    [
      [0, 40, percent(5)],
      [1, 200],
      [2, 24],
    ],
  ],
  [
    2,
    9,
    [
      [1, 12],
      [5, 1],
    ],
  ],
  [
    3,
    3,
    [
      [4, 12, percent(8)],
      [7, 12],
    ],
  ],
  [
    4,
    1,
    [
      [0, 25],
      [3, 4],
    ],
  ],
  [
    5,
    6,
    [
      [4, 1],
      [7, 1, rupeesOff(100)],
    ],
  ],
  [
    6,
    2,
    [
      [6, 150, percent(10)],
      [0, 30],
    ],
  ],
  [
    8,
    4,
    [
      [2, 120, percent(6)],
      [0, 60, percent(5)],
    ],
  ],
  [9, 7, [[8, 1]]],
  [
    10,
    5,
    [
      [3, 10, percent(5)],
      [8, 2],
    ],
  ],
  [
    11,
    8,
    [
      [7, 2],
      [1, 20],
    ],
  ],
  [
    12,
    0,
    [
      [5, 15],
      [6, 60],
    ],
  ],
  [
    13,
    9,
    [
      [0, 2],
      [2, 3],
    ],
  ],
  [
    15,
    1,
    [
      [4, 6, percent(5)],
      [2, 40],
    ],
  ],
  [16, 8, [[4, 18, percent(4)]]],
  [
    17,
    3,
    [
      [0, 100, percent(7.5)],
      [3, 6],
    ],
  ],
  [
    18,
    6,
    [
      [1, 30],
      [5, 2],
    ],
  ],
  [
    19,
    2,
    [
      [7, 24, percent(6)],
      [8, 1],
    ],
  ],
  [22, 4, [[6, 300, percent(12)]]],
  [
    23,
    7,
    [
      [3, 1],
      [0, 3],
    ],
  ],
  [
    24,
    5,
    [
      [4, 4],
      [0, 20],
    ],
  ],
  [
    26,
    0,
    [
      [1, 500, percent(4)],
      [2, 36],
    ],
  ],
  [
    28,
    9,
    [
      [7, 1],
      [5, 1],
    ],
  ],
];
const EARLIER_MONTHS = [
  [
    5,
    0,
    [
      [0, 50, percent(5)],
      [1, 300],
    ],
  ],
  [
    9,
    2,
    [
      [4, 8, percent(5)],
      [7, 10],
    ],
  ],
  [
    14,
    3,
    [
      [3, 8],
      [0, 40],
    ],
  ],
  [
    21,
    1,
    [
      [2, 60],
      [8, 3],
    ],
  ],
];
const THIS_MONTH = [
  [
    1,
    1,
    [
      [0, 30],
      [3, 3],
    ],
  ],
  [
    4,
    0,
    [
      [2, 48, percent(5)],
      [1, 150],
    ],
  ],
  [
    9,
    3,
    [
      [4, 5],
      [5, 10],
    ],
  ],
  [15, 6, [[7, 1]]],
];

/** Fill an empty database with a made-up business: three earlier months and the current one. */
export async function loadSampleData(db, today) {
  // Turso ends a transaction after a few seconds, too soon for about a thousand statements.
  // So the sample is built on this computer and sent in one go.
  if (db.kind === 'turso') return await copySample(db, today);
  await fillSample(db, today);
}

/** Parents before children, so that every reference already exists. */
const TABLES = [
  'business',
  'customers',
  'items',
  'counters',
  'invoices',
  'invoice_lines',
  'quotations',
  'quotation_lines',
  'images',
  'payments',
  'credit_notes',
  'credit_note_lines',
  'rate_confirmations',
  'activity',
];

/** All or nothing, with the same ids and numbers. Refused by the database if it already holds them. */
async function copySample(db, today) {
  const scratch = await openBook(':memory:');
  try {
    await fillSample(scratch, today);
    const statements = [];
    for (const table of TABLES) {
      for (const row of await scratch.all(`SELECT * FROM ${table}`)) {
        const columns = Object.keys(row);
        statements.push({ sql: `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`, params: Object.values(row) });
      }
    }
    await db.batch(statements);
  } finally {
    await scratch.close();
  }
}

async function fillSample(db, today) {
  await db.transaction(async (tx) => {
    // Checked inside the transaction, so that details typed in meanwhile are never replaced.
    if (await tx.get('SELECT 1 FROM business UNION ALL SELECT 1 FROM customers UNION ALL SELECT 1 FROM items LIMIT 1')) {
      throw new Error('The sample goes only into an empty book.');
    }
    await saveBusiness(tx, BUSINESS);
    // One at a time, in this order: the ids and document numbers depend on it.
    const inOrder = async (entries, work) => {
      const results = [];
      for (const [index, entry] of entries.entries()) results.push(await work(entry, index));
      return results;
    };
    const customers = await inOrder(CUSTOMERS, (entry) => createCustomer(tx, entry));
    const items = await inOrder(ITEMS, (entry) => createItem(tx, entry, today));

    const contents = (buyer, lines) => ({
      customerId: buyer.id,
      placeOfSupply: buyer.stateCode,
      shipTo: '',
      reverseCharge: 'no',
      notes: '',
      terms: BUSINESS.terms,
      lines: lines.map(([itemIndex, quantity, discount = percent(0)]) => {
        const { id: itemId, name: description, hsnSac, unit, pricePaise, rateBp } = items[itemIndex];
        const supplyClass = rateBp === 0 ? 'exempt' : '';
        const confirmReason = SAMPLE_REASON;
        return { itemId, description, hsnSac, unit, pricePaise, rateBp, supplyClass, confirmReason, qtyMilli: quantity * 1000, ...discount };
      }),
    });
    const issue = async (month, [day, customerIndex, lines]) => {
      const buyer = customers[customerIndex];
      const invoiceDate = `${month}-${String(day).padStart(2, '0')}`;
      const dueDate = buyer.gstin ? addDays(invoiceDate, 15) : invoiceDate;
      return await createInvoice(tx, { ...contents(buyer, lines), invoiceDate, dueDate }, today);
    };
    const pay = async (invoice, amountPaise, daysLater, mode, reference = '') => {
      const paymentDate = [addDays(invoice.invoiceDate, daysLater), today].sort()[0];
      await recordPayment(tx, { invoiceId: invoice.id, amountPaise, paymentDate, mode, reference }, today);
    };
    let reference = 100200;
    const settle = async (invoice, index) => {
      if (invoice.customerGstin) await pay(invoice, invoice.balance, 12, 'bank', `NEFT${(reference += 1)}`);
      else await pay(invoice, invoice.balance, 0, index % 2 ? 'cash' : 'upi');
    };

    const thisMonth = today.slice(0, 7);
    // All invoices of a month are issued before any of them is paid.
    const issueAll = (month, entries) => inOrder(entries, (entry) => issue(month, entry));
    await inOrder(await issueAll(addMonths(thisMonth, -3), EARLIER_MONTHS.slice(0, 3)), settle);
    await inOrder(await issueAll(addMonths(thisMonth, -2), EARLIER_MONTHS), settle);

    const invoices = await issueAll(addMonths(thisMonth, -1), LAST_MONTH);
    const creditOne = async (invoice, lineIndex, quantity, daysLater, reason) =>
      await createCreditNote(
        tx,
        {
          invoiceId: invoice.id,
          noteDate: addDays(invoice.invoiceDate, daysLater),
          reason,
          lines: [{ invoiceLineId: invoice.lines[lineIndex].id, qtyMilli: quantity * 1000 }],
        },
        today,
      );
    await creditOne(invoices[2], 0, 2, 5, 'Two chairs arrived damaged');
    await creditOne(invoices[13], 0, 1, 6, 'One chair returned');
    await creditOne(invoices[15], 1, 1, 2, 'Calculator returned');
    await cancelInvoice(tx, invoices[11].id, 'Wrong customer chosen', today);

    // Left as they are: one cancelled, one part paid, and a few still due.
    const cancelled = 11;
    const partPaid = 16;
    const unpaid = [14, 17, 19, 20];
    for (const [index, invoice] of invoices.entries()) {
      if (index === cancelled || unpaid.includes(index)) continue;
      if (index === partPaid) await pay(invoice, 15_000_00, 8, 'cheque', 'Cheque 004512');
      else await settle(await getInvoice(tx, invoice.id, today), index);
    }

    const due = THIS_MONTH.filter(([day]) => day <= Number(today.slice(8)));
    const issued = await issueAll(thisMonth, due);
    await inOrder(
      issued.filter((_, index) => index % 3 === 0),
      settle,
    );

    const quote = async (daysAgo, validDays, customerIndex, lines) => {
      const quotationDate = addDays(today, -daysAgo);
      return await createQuotation(tx, { ...contents(customers[customerIndex], lines), quotationDate, validUntil: addDays(quotationDate, validDays) }, today);
    };
    await quote(24, 15, 4, [[4, 10, percent(5)]]);
    await setQuotationStatus(
      tx,
      (
        await quote(9, 30, 3, [
          [4, 20, percent(8)],
          [7, 20],
        ])
      ).id,
      'accepted',
      today,
    );
    await quote(2, 15, 5, [
      [3, 12, percent(6)],
      [8, 4],
    ]);
  });
}
