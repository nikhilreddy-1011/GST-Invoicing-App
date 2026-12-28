import { addDays, addMonths } from '../../shared/dates.js';
import { gstinCheckCharacter } from '../../shared/gst.js';
import { saveBusiness } from './business.js';
import { createCustomer } from './customers.js';
import { createItem } from './items.js';
import { createInvoice, cancelInvoice, getInvoice } from './invoices.js';
import { createQuotation, setQuotationStatus } from './quotations.js';
import { createCreditNote } from './creditNotes.js';
import { recordPayment } from './payments.js';

/** Made-up GSTINs: the format and checksum are valid, but the PAN inside is invented. */
const fakeGstin = (stateCode, pan) => {
  const start = `${stateCode}${pan}1Z`;
  return start + gstinCheckCharacter(start);
};

const BUSINESS = {
  name: 'Sahyadri Office Supplies',
  gstin: fakeGstin('27', 'ZZSFS0001Q'),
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

/** Fill an empty database with a sample business, three earlier months and the current one. */
export function loadSampleData(db, today) {
  db.transaction(() => {
    saveBusiness(db, BUSINESS);
    const customers = CUSTOMERS.map((entry) => createCustomer(db, entry));
    const items = ITEMS.map((entry) => createItem(db, entry));

    const contents = (buyer, lines) => ({
      customerId: buyer.id,
      placeOfSupply: buyer.stateCode,
      shipTo: '',
      notes: '',
      terms: BUSINESS.terms,
      lines: lines.map(([itemIndex, quantity, discount = percent(0)]) => {
        const { id: itemId, name: description, hsnSac, unit, pricePaise, rateBp } = items[itemIndex];
        return { itemId, description, hsnSac, unit, pricePaise, rateBp, qtyMilli: quantity * 1000, ...discount };
      }),
    });
    const issue = (month, [day, customerIndex, lines]) => {
      const buyer = customers[customerIndex];
      const invoiceDate = `${month}-${String(day).padStart(2, '0')}`;
      const dueDate = buyer.gstin ? addDays(invoiceDate, 15) : invoiceDate;
      return createInvoice(db, { ...contents(buyer, lines), invoiceDate, dueDate }, today);
    };
    const pay = (invoice, amountPaise, daysLater, mode, reference = '') => {
      const paymentDate = [addDays(invoice.invoiceDate, daysLater), today].sort()[0];
      recordPayment(db, { invoiceId: invoice.id, amountPaise, paymentDate, mode, reference }, today);
    };
    const settle = (invoice, index) => {
      if (invoice.customerGstin) pay(invoice, invoice.balance, 12, 'bank', `NEFT${100200 + index}`);
      else pay(invoice, invoice.balance, 0, index % 2 ? 'cash' : 'upi');
    };

    const thisMonth = today.slice(0, 7);
    EARLIER_MONTHS.slice(0, 3)
      .map((entry) => issue(addMonths(thisMonth, -3), entry))
      .forEach(settle);
    EARLIER_MONTHS.map((entry) => issue(addMonths(thisMonth, -2), entry)).forEach(settle);

    const invoices = LAST_MONTH.map((entry) => issue(addMonths(thisMonth, -1), entry));
    const creditOne = (invoice, lineIndex, quantity, daysLater, reason) =>
      createCreditNote(
        db,
        {
          invoiceId: invoice.id,
          noteDate: addDays(invoice.invoiceDate, daysLater),
          reason,
          lines: [{ invoiceLineId: invoice.lines[lineIndex].id, qtyMilli: quantity * 1000 }],
        },
        today,
      );
    creditOne(invoices[2], 0, 2, 5, 'Two chairs arrived damaged');
    creditOne(invoices[13], 0, 1, 6, 'One chair returned');
    creditOne(invoices[15], 1, 1, 2, 'Calculator returned');
    cancelInvoice(db, invoices[11].id, 'Wrong customer chosen', today);

    // Left as they are: one cancelled, one part paid, and a few still due.
    const cancelled = 11;
    const partPaid = 16;
    const unpaid = [14, 17, 19, 20];
    invoices.forEach((invoice, index) => {
      if (index === cancelled || unpaid.includes(index)) return;
      if (index === partPaid) pay(invoice, 15_000_00, 8, 'cheque', 'Cheque 004512');
      else settle(getInvoice(db, invoice.id, today), index);
    });

    THIS_MONTH.filter(([day]) => day <= Number(today.slice(8)))
      .map((entry) => issue(thisMonth, entry))
      .filter((_, index) => index % 3 === 0)
      .forEach(settle);

    const quote = (daysAgo, validDays, customerIndex, lines) => {
      const quotationDate = addDays(today, -daysAgo);
      return createQuotation(db, { ...contents(customers[customerIndex], lines), quotationDate, validUntil: addDays(quotationDate, validDays) }, today);
    };
    quote(24, 15, 4, [[4, 10, percent(5)]]);
    setQuotationStatus(
      db,
      quote(9, 30, 3, [
        [4, 20, percent(8)],
        [7, 20],
      ]).id,
      'accepted',
      today,
    );
    quote(2, 15, 5, [
      [3, 12, percent(6)],
      [8, 4],
    ]);
  })();
}
