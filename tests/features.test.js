import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { CONFIRMED, line, startReadyApp, TODAY } from './helpers.js';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

const editOf = (app, saved, changes) => ({
  customerId: saved.customerId,
  invoiceDate: saved.invoiceDate,
  dueDate: saved.dueDate,
  placeOfSupply: saved.placeOfSupply,
  lines: [line()],
  revision: saved.revision,
  reason: 'Wrong quantity',
  ...changes,
});

describe('Editing an invoice', () => {
  let app;
  before(async () => {
    app = await startReadyApp();
  });
  after(() => app.stop());

  it('recalculates, keeps the number and keeps the earlier version', async () => {
    const { body: saved } = await app.invoice(app.local, [line({ qtyMilli: 2000 })]);
    const edited = await app.send('PUT', `/api/invoices/${saved.id}`, editOf(app, saved, { lines: [line({ qtyMilli: 3000 })] }));
    assert.equal(edited.status, 200, JSON.stringify(edited.body));
    assert.equal(edited.body.number, saved.number);
    assert.equal(edited.body.revision, 1);
    assert.deepEqual([edited.body.taxable, edited.body.cgst, edited.body.sgst, edited.body.total], [30000, 2700, 2700, 35400]);
    assert.equal(edited.body.balance, 35400);
    assert.equal(edited.body.revisions.length, 1);
  });

  it('refuses a stale copy, a missing reason and another financial year', async () => {
    const { body: saved } = await app.invoice(app.local, [line()]);
    const url = `/api/invoices/${saved.id}`;
    assert.equal((await app.send('PUT', url, editOf(app, saved, { revision: 5 }))).status, 409);
    assert.equal((await app.send('PUT', url, editOf(app, saved, { reason: '' }))).status, 400);
    assert.equal((await app.send('PUT', url, editOf(app, saved, { invoiceDate: '2026-03-31' }))).status, 400);
  });

  it('is closed once money is received', async () => {
    const { body: saved } = await app.invoice(app.local, [line()]);
    await app.send('POST', '/api/payments', { invoiceId: saved.id, amountPaise: 100, paymentDate: TODAY, mode: 'cash' });
    const refused = await app.send('PUT', `/api/invoices/${saved.id}`, editOf(app, saved, {}));
    assert.equal(refused.status, 409);
    assert.match(refused.body.message, /payment/);
  });
});

describe('Tax rates', () => {
  let app;
  before(async () => {
    app = await startReadyApp();
  });
  after(() => app.stop());

  it('refuses a rate that does not exist, and one that had ended on the invoice date', async () => {
    assert.equal((await app.invoice(app.local, [line({ rateBp: 1700 })])).status, 400);
    assert.equal((await app.invoice(app.local, [line({ rateBp: 1200 })])).status, 400);
    assert.equal((await app.invoice(app.local, [line({ rateBp: 1200, ...CONFIRMED })], '2025-09-01')).status, 201);
    assert.equal((await app.invoice(app.local, [line({ rateBp: 4000, ...CONFIRMED })])).status, 201);
  });

  it('keeps the brick rates', async () => {
    assert.equal((await app.invoice(app.local, [line({ hsnSac: '6904', rateBp: 1200, ...CONFIRMED })])).status, 201);
  });

  it('refuses goods with a service code and a repeated item name', async () => {
    const item = { name: 'Box', kind: 'goods', hsnSac: '4819', unit: 'NOS', pricePaise: 100, rateBp: 1800 };
    assert.equal((await app.send('POST', '/api/items', { ...item, hsnSac: '9988' })).status, 400);
    assert.equal((await app.send('POST', '/api/items', item)).status, 201);
    assert.equal((await app.send('POST', '/api/items', item)).status, 400);
  });
});

describe('Discount on the whole invoice', () => {
  let app;
  before(async () => {
    app = await startReadyApp();
  });
  after(() => app.stop());

  it('is shared among the lines before tax, to the paisa', async () => {
    const lines = [line({ pricePaise: 10000 }), line({ pricePaise: 20000, rateBp: 500, ...CONFIRMED }), line({ pricePaise: 3333 })];
    const response = await app.send('POST', '/api/invoices', {
      customerId: app.local.id,
      invoiceDate: TODAY,
      dueDate: TODAY,
      placeOfSupply: '27',
      lines,
      discountType: 'amount',
      discountValue: 1000,
    });
    assert.equal(response.status, 201, JSON.stringify(response.body));
    const saved = response.body;
    assert.equal(saved.lines.reduce((sum, each) => sum + each.invoiceDiscount, 0), 1000);
    assert.equal(saved.taxable, 33333 - 1000);
    // A line's discount includes its share of the discount on the whole invoice.
    for (const each of saved.lines) assert.equal(each.taxable + each.discount, each.gross);
  });
});

describe('Credit notes, refunds and debit notes', () => {
  let app;
  before(async () => {
    app = await startReadyApp();
  });
  after(() => app.stop());

  const balanceOf = async (id) => (await app.send('GET', `/api/invoices/${id}`)).body;
  const pay = (invoiceId, amountPaise, extra = {}) =>
    app.send('POST', '/api/payments', { invoiceId, amountPaise, paymentDate: TODAY, mode: 'bank', ...extra });
  const credit = (invoice, kind, values) =>
    app.send('POST', '/api/credit-notes', {
      invoiceId: invoice.id,
      noteDate: TODAY,
      reason: 'Correction',
      kind,
      lines: [{ invoiceLineId: invoice.lines[0].id, ...values }],
    });
  const refund = (creditNoteId, amountPaise) =>
    app.send('POST', '/api/refunds', { creditNoteId, amountPaise, refundDate: TODAY, mode: 'upi', reference: '' });

  it('a credit note alone returns no money, and refunds are recorded in parts', async () => {
    const { body: saved } = await app.invoice(app.local, [line({ qtyMilli: 2000 })]);
    await pay(saved.id, saved.total);
    const note = await credit(saved, 'return', { qtyMilli: 1000 });
    assert.equal(note.status, 201, JSON.stringify(note.body));
    let now = await balanceOf(saved.id);
    assert.deepEqual([now.balance, now.refunded], [-11800, 0]);

    assert.equal((await refund(note.body.id, 11801)).status, 400);
    assert.equal((await refund(note.body.id, 5000)).status, 201);
    assert.equal((await refund(note.body.id, 6800)).status, 201);
    now = await balanceOf(saved.id);
    assert.deepEqual([now.balance, now.refunded, now.refunds.length], [0, 11800, 2]);
    assert.notEqual((await refund(note.body.id, 1)).status, 201);

    // The note cannot be withdrawn while money has gone back on it.
    const cancel = await app.send('POST', `/api/credit-notes/${note.body.id}/cancel`, { reason: 'x' });
    assert.equal(cancel.status, 409);
    assert.equal((await app.send('POST', `/api/refunds/${now.refunds[0].id}/void`, { reason: 'Entered twice' })).status, 204);
    assert.notEqual((await balanceOf(saved.id)).balance, 0);
  });

  it('a price reduction credits an amount without returning goods', async () => {
    const { body: saved } = await app.invoice(app.local, [line({ qtyMilli: 2000 })]);
    const note = await credit(saved, 'value', { amountPaise: 2000 });
    assert.equal(note.status, 201, JSON.stringify(note.body));
    assert.deepEqual([note.body.taxable, note.body.cgst, note.body.sgst], [2000, 180, 180]);
    const now = await balanceOf(saved.id);
    assert.equal(now.lines[0].creditedMilli, 0);
    assert.equal(now.balance, saved.total - 2360);
    assert.equal((await credit(saved, 'value', { amountPaise: 20000 })).status, 400);
  });

  it('a debit note adds to what is owed, has its own numbers and reaches the summary', async () => {
    const { body: saved } = await app.invoice(app.distant, [line()]);
    const response = await app.send('POST', '/api/debit-notes', {
      invoiceId: saved.id,
      noteDate: TODAY,
      reason: 'Price revised upwards',
      lines: [{ invoiceLineId: saved.lines[0].id, amountPaise: 1000 }],
    });
    assert.equal(response.status, 201, JSON.stringify(response.body));
    assert.equal(response.body.number, 'DBN/26-27/0001');
    assert.deepEqual([response.body.igst, response.body.cgst], [180, 0]);
    // The note's 1,180 paise is rounded to whole rupees, as invoices are.
    assert.equal((await balanceOf(saved.id)).balance, saved.total + 1200);
    assert.equal((await app.send('POST', `/api/invoices/${saved.id}/cancel`, { reason: 'x' })).status, 409);
    const { body: summary } = await app.send('GET', '/api/summary/2026-12');
    assert.equal(summary.totals.debitNotes.taxable, 1000);
    assert.ok(summary.tables.some((table) => table.id === 'debit-notes-registered' && table.rows.length === 1));
    const pdf = await app.send('GET', `/api/debit-notes/${response.body.id}/pdf`);
    assert.equal(pdf.bytes.subarray(0, 4).toString(), '%PDF');
  });

  it('a repeated reference needs confirming, a removed payment stays on record, and there is a receipt', async () => {
    const { body: saved } = await app.invoice(app.local, [line({ qtyMilli: 3000 })]);
    assert.equal((await pay(saved.id, 1000, { reference: 'UTR1' })).status, 201);
    const again = await pay(saved.id, 1000, { reference: 'utr1' });
    assert.equal(again.status, 409);
    assert.equal((await pay(saved.id, 1000, { reference: 'utr1', allowDuplicate: true })).status, 201);
    const [first] = (await balanceOf(saved.id)).payments;
    const receipt = await app.send('GET', `/api/payments/${first.id}/receipt`);
    assert.equal(receipt.bytes.subarray(0, 4).toString(), '%PDF');
    assert.ok((await app.send('DELETE', `/api/payments/${first.id}`)).status < 300);
    assert.equal((await balanceOf(saved.id)).payments.length, 1);
  });
});

describe('Periods, pictures and deleting', () => {
  let app;
  before(async () => {
    app = await startReadyApp();
  });
  after(() => app.stop());

  it('summarises a month, a quarter and a financial year, with nil, exempt and non-GST apart', async () => {
    await app.invoice(app.local, [line({ rateBp: 0, supplyClass: 'exempt', ...CONFIRMED })], '2026-10-05');
    await app.invoice(app.local, [line({ rateBp: 0, supplyClass: 'non_gst', pricePaise: 5000, ...CONFIRMED })], '2026-11-05');
    await app.invoice(app.local, [line()], '2026-12-05');
    for (const [period, taxable] of [['2026-12', 10000], ['26-27-Q3', 25000], ['26-27', 25000]]) {
      const { status, body } = await app.send('GET', `/api/summary/${period}`);
      assert.equal(status, 200, period);
      assert.equal(body.totals.net.taxable, taxable, period);
    }
    const { body } = await app.send('GET', '/api/summary/26-27-Q3');
    const outward = body.tables.find((table) => table.id === '3b-outward').rows;
    assert.deepEqual(outward.map((row) => row.taxable), [10000, 10000, 5000]);
    const filtered = await app.send('GET', '/api/invoices?fy=25-26');
    assert.equal(filtered.body.total, 0);
  });

  it('keeps the logo and signature an invoice was issued with', async () => {
    assert.equal((await app.send('PUT', '/api/business/signature', PNG)).status, 204);
    const { body: saved } = await app.invoice(app.local, [line()]);
    assert.equal((await app.send('DELETE', '/api/business/signature')).status, 204);
    assert.equal((await app.send('GET', '/api/business/signature')).status, 404);
    assert.equal((await app.send('GET', `/api/invoices/${saved.id}/signature`)).status, 200);
    assert.equal((await app.send('GET', `/api/invoices/${saved.id}/pdf`)).status, 200);
  });

  it('refuses a damaged picture', async () => {
    assert.equal((await app.send('PUT', '/api/business/logo', PNG.subarray(0, 20))).status, 400);
    const broken = Buffer.from(PNG).fill(0x55, 41, 52);
    assert.equal((await app.send('PUT', '/api/business/logo', broken)).status, 400);
  });

  it('deletes only what was never used', async () => {
    assert.equal((await app.send('DELETE', `/api/customers/${app.local.id}`)).status, 409);
    assert.equal((await app.send('DELETE', `/api/customers/${app.consumer.id}`)).status, 204);
  });

  it('does not let the registered state move once there are invoices', async () => {
    const { body: business } = await app.send('GET', '/api/business');
    const moved = await app.send('PUT', '/api/business', { ...business, gstin: '29ZZKAR0001A1ZZ' });
    assert.equal(moved.status, 400);
  });
});
