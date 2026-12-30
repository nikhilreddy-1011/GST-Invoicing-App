import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { loadSampleData } from '../scripts/fixtures/sample-book.js';
import { monthlySummary, summaryToCsv } from '../server/services/summary.js';
import { CONFIRMED, line, startReadyApp, temporaryStore, TODAY } from './helpers.js';

const table = (summary, id) => summary.tables.find((entry) => entry.id === id).rows;

describe('Monthly summary', () => {
  let app;
  let summary;
  before(async () => {
    app = await startReadyApp();
    await app.invoice(app.local, [line({ pricePaise: 100000 }), line({ pricePaise: 5000, rateBp: 0, hsnSac: '4820', supplyClass: 'nil', ...CONFIRMED })]);
    await app.invoice(app.distant, [line({ pricePaise: 200000 })]);
    await app.invoice(app.consumer, [line({ pricePaise: 50000, rateBp: 500, ...CONFIRMED })]);
    const { body: large } = await app.invoice(app.consumer, [line({ pricePaise: 100_000_00, qtyMilli: 2000 })]);
    const { body: wrong } = await app.invoice(app.local, [line({ pricePaise: 900000 })]);
    await app.send('POST', `/api/invoices/${wrong.id}/cancel`, { reason: 'Mistake' });
    await app.invoice(app.local, [line()], '2026-11-30');
    await app.send('POST', '/api/credit-notes', {
      invoiceId: large.id,
      noteDate: TODAY,
      reason: 'Returned',
      lines: [{ invoiceLineId: large.lines[0].id, qtyMilli: 1000 }],
    });
    ({ body: summary } = await app.send('GET', '/api/summary/2026-12'));
  });
  after(() => app.stop());

  it('puts each sale in the right GSTR-1 table', () => {
    assert.deepEqual(
      table(summary, 'b2b').map((row) => [row.number, row.taxable]),
      [
        ['INV/26-27/0001', 100000],
        ['INV/26-27/0002', 200000],
      ],
    );
    assert.deepEqual(
      table(summary, 'b2cl').map((row) => [row.number, row.igst]),
      [['INV/26-27/0004', 36_000_00]],
    );
    assert.deepEqual(
      table(summary, 'b2cs').map((row) => [row.placeOfSupply, row.rateBp, row.taxable]),
      [['32', 500, 50000]],
    );
    assert.deepEqual(
      table(summary, 'nil').map((row) => row.taxable),
      [5000],
    );
    assert.deepEqual(
      table(summary, 'credit-notes-unregistered').map((row) => row.taxable),
      [100_000_00],
    );
  });

  it('leaves out cancelled invoices and other months, but lists the cancelled number', () => {
    assert.equal(summary.totals.invoices.count, 4);
    const [documents] = table(summary, 'documents');
    assert.deepEqual([documents.count, documents.cancelled, documents.net], [5, 1, 4]);
  });

  it('equals the sum of the invoices minus the credit notes', () => {
    assert.equal(summary.reconciled, true);
    const taxable = 100000 + 5000 + 200000 + 50000 + 200_000_00 - 100_000_00;
    assert.equal(summary.totals.net.taxable, taxable);
    const hsn = [...table(summary, 'hsn-b2b'), ...table(summary, 'hsn-b2c')];
    assert.equal(
      hsn.reduce((total, row) => total + row.taxable, 0),
      taxable,
    );
    const outward = table(summary, '3b-outward');
    assert.equal(outward[0].taxable + outward[1].taxable, taxable);
    assert.equal(table(summary, '3b-inter-state')[0].igst, 2500 + 18_000_00);
  });

  it('exports CSV and JSON with the same figures', async () => {
    const csv = (await app.send('GET', '/api/summary/2026-12/csv?table=b2b')).bytes.toString();
    assert.match(csv, /Local Ltd,INV\/26-27\/0001,2026-12-25,1230\.00,Maharashtra \(27\),18%,1000\.00,0\.00,90\.00,90\.00/);
    const { body } = await app.send('GET', '/api/summary/2026-12/json');
    assert.equal(body.totals.net.taxable, 103550);
    assert.equal(body.tables.b2b.rows[0].ratePercent, 18);
  });

  it('refuses a month that does not exist', async () => {
    assert.equal((await app.send('GET', '/api/summary/2026-13')).status, 400);
  });
});

it('CSV text cannot run as a spreadsheet formula', () => {
  const csv = summaryToCsv(
    {
      month: '2026-12',
      tables: [{ id: 't', columns: [{ key: 'name', label: 'Name', type: 'text' }], rows: [{ name: '=HYPERLINK("x")' }] }],
    },
    't',
  );
  assert.match(csv, /"'=HYPERLINK\(""x""\)"/);
});

it('the sample business reconciles in every month, whatever the date it is loaded on', async () => {
  for (const today of ['2026-12-25', '2027-01-01', '2027-03-31', '2027-04-01', '2028-02-29']) {
    const { store, cleanUp } = await temporaryStore();
    await loadSampleData(store.db, today);
    const months = await store.db.all('SELECT DISTINCT substr(invoice_date, 1, 7) AS month FROM invoices');
    for (const { month } of months) assert.equal((await monthlySummary(store.db, month)).reconciled, true, `${today} ${month}`);
    assert.equal((await store.db.get('SELECT COUNT(*) AS n FROM invoices i WHERE i.invoice_date > ?', [today])).n, 0);
    await cleanUp();
  }
});
