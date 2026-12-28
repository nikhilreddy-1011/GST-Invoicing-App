import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { documentTitle } from '../shared/documents.js';
import { line, startReadyApp, TODAY } from './helpers.js';

describe('Quotations', () => {
  let app;
  before(async () => {
    app = await startReadyApp();
  });
  after(() => app.stop());

  const contents = (values = {}) => ({
    customerId: app.distant.id,
    placeOfSupply: '29',
    quotationDate: TODAY,
    validUntil: '2027-01-10',
    lines: [line({ pricePaise: 100000 })],
    ...values,
  });
  const invoiceFrom = (quotation) =>
    app.send('POST', '/api/invoices', {
      customerId: quotation.customerId,
      invoiceDate: TODAY,
      dueDate: TODAY,
      placeOfSupply: quotation.placeOfSupply,
      lines: quotation.lines.map(({ id: _id, ...rest }) => rest),
      quotationId: quotation.id,
    });

  it('has its own numbers, uses the same tax rules and does not count as a sale', async () => {
    const { body, status } = await app.send('POST', '/api/quotations', contents());
    assert.equal(status, 201);
    assert.deepEqual([body.number, body.igst, body.state], ['QTN/26-27/0001', 18000, 'open']);
    assert.equal((await app.send('GET', '/api/summary/2026-12')).body.totals.net.taxable, 0);
  });

  it('can be changed until it becomes an invoice, and becomes one only once', async () => {
    const { body: quotation } = await app.send('POST', '/api/quotations', contents());
    const { body: changed } = await app.send('PUT', `/api/quotations/${quotation.id}`, contents({ lines: [line({ pricePaise: 50000 }), line()] }));
    assert.deepEqual([changed.number, changed.lines.length], [quotation.number, 2]);

    const { body: invoice } = await invoiceFrom(changed);
    assert.equal(invoice.total, changed.total);
    const { body: after } = await app.send('GET', `/api/quotations/${quotation.id}`);
    assert.deepEqual([after.state, after.invoiceNumber], ['invoiced', invoice.number]);

    const before = (await app.send('GET', '/api/invoices')).body.count;
    assert.equal((await invoiceFrom(changed)).status, 409);
    assert.equal((await app.send('GET', '/api/invoices')).body.count, before, 'the second invoice was undone');
    assert.equal((await app.send('PUT', `/api/quotations/${quotation.id}`, contents())).status, 409);
  });

  it('expires after its last day', async () => {
    const { body } = await app.send('POST', '/api/quotations', contents({ quotationDate: '2026-12-01', validUntil: '2026-12-10' }));
    assert.equal(body.state, 'expired');
    assert.equal((await app.send('GET', '/api/quotations?status=expired')).body.count, 1);
  });

  it('makes a PDF', async () => {
    assert.equal((await app.send('GET', '/api/quotations/1/pdf')).bytes.subarray(0, 5).toString(), '%PDF-');
  });
});

describe('Locked months', () => {
  it('refuses new and cancelled documents until the month is opened again', async () => {
    const app = await startReadyApp();
    const { body: november } = await app.invoice(app.local, [line()], '2026-11-15');
    assert.equal((await app.send('PUT', '/api/business/lock', { lockedUntil: '2026-12-31' })).status, 400, 'the month has not ended');
    assert.equal((await app.send('PUT', '/api/business/lock', { lockedUntil: '2026-11-30' })).status, 204);

    assert.ok((await app.invoice(app.local, [line()], '2026-11-30')).body.fields.invoiceDate);
    assert.equal((await app.send('POST', `/api/invoices/${november.id}/cancel`, { reason: 'x' })).status, 409);
    const credit = (noteDate) =>
      app.send('POST', '/api/credit-notes', {
        invoiceId: november.id,
        noteDate,
        reason: 'Returned',
        lines: [{ invoiceLineId: november.lines[0].id, qtyMilli: 500 }],
      });
    assert.ok((await credit('2026-11-30')).body.fields.noteDate);
    assert.equal((await credit('2026-12-01')).status, 201);
    assert.equal((await app.invoice(app.local, [line()], '2026-12-01')).status, 201);

    await app.send('PUT', '/api/business/lock', { lockedUntil: '' });
    assert.equal((await app.invoice(app.local, [line()], '2026-11-30')).status, 201);
    await app.stop();
  });
});

describe('Reports', () => {
  let app;
  before(async () => {
    app = await startReadyApp();
    const { body: old } = await app.invoice(app.local, [line()], '2026-11-10');
    await app.send('POST', '/api/payments', { invoiceId: old.id, amountPaise: 1800, paymentDate: '2026-11-20', mode: 'cash' });
    const { body: recent } = await app.invoice(app.local, [line({ qtyMilli: 2000 })], '2026-12-05');
    await app.send('POST', '/api/credit-notes', {
      invoiceId: recent.id,
      noteDate: '2026-12-06',
      reason: 'Returned',
      lines: [{ invoiceLineId: recent.lines[0].id, qtyMilli: 1000 }],
    });
    await app.invoice(app.distant, [line({ pricePaise: 50000 })], '2026-08-01');
  });
  after(() => app.stop());
  const report = async (path) => (await app.send('GET', `/api/reports/${path}`)).body;

  it('groups unpaid money by how late it is', async () => {
    const { rows } = await report('ageing');
    const local = rows.find((row) => row.customerName === 'Local Ltd');
    const distant = rows.find((row) => row.customerName === 'Karnataka Ltd');
    assert.deepEqual([local.upTo30, local.upTo60, local.total], [11800, 10000, 21800]);
    assert.deepEqual([distant.over90, distant.total], [59000, 59000]);
  });

  it('shows a statement whose balance equals what the customer owes', async () => {
    const { rows } = await report(`statement?customerId=${app.local.id}&from=2026-12-01&to=${TODAY}`);
    assert.deepEqual(
      rows.map((row) => [row.kind, row.balance]),
      [
        ['Balance brought forward', 10000],
        ['Invoice', 33600],
        ['Credit note', 21800],
        ['Balance due', 21800],
      ],
    );
  });

  it('agrees with the GST summary', async () => {
    const sales = await report('sales?from=2026-12-01&to=2026-12-31');
    const items = await report('items?from=2026-12-01&to=2026-12-31');
    const { totals } = (await app.send('GET', '/api/summary/2026-12')).body;
    const sum = (rows, key) => rows.reduce((total, row) => total + row[key], 0);
    assert.equal(sum(sales.rows, 'taxable'), totals.net.taxable);
    assert.equal(sum(items.rows, 'taxable'), totals.net.taxable);
    assert.equal(sum(sales.rows, 'total'), totals.net.total);
  });

  it('downloads as CSV and refuses wrong questions', async () => {
    const { bytes } = await app.send('GET', `/api/reports/statement/csv?customerId=${app.local.id}&from=2026-12-01&to=${TODAY}`);
    assert.match(bytes.toString(), /05 Dec 2026,Invoice,INV\/26-27\/0002,236\.00,,336\.00/);
    assert.equal((await app.send('GET', '/api/reports/statement')).status, 400);
    assert.equal((await app.send('GET', '/api/reports/other')).status, 404);
    assert.equal((await app.send('GET', '/api/reports/sales?from=2026-12-31&to=2026-12-01')).status, 400);
  });
});

describe('Activity log', () => {
  it('records what changed and cannot be altered', async () => {
    const app = await startReadyApp();
    await app.send('PUT', '/api/business', { ...(await app.send('GET', '/api/business')).body.business, bankAccount: '123456789012', roundToRupee: false });
    const [latest] = (await app.send('GET', '/api/activity')).body.rows;
    assert.equal(latest.action, 'Business details changed');
    assert.match(latest.detail, /Account number: empty → ends in 9012\nRound to rupee: yes → no/);
    const { db } = await app.accounts.book(1);
    await assert.rejects(db.run('DELETE FROM activity'), /cannot be changed/);
    await assert.rejects(db.run("UPDATE activity SET detail = ''"), /cannot be changed/);
    await app.stop();
  });

  it('leaves no trace of an invoice that was refused', async () => {
    const app = await startReadyApp();
    const count = async () => (await (await app.accounts.book(1)).db.get('SELECT COUNT(*) AS n FROM activity')).n;
    const before = await count();
    await app.invoice(app.local, [line({ discountValue: 20000 })]);
    assert.equal(await count(), before);
    await app.stop();
  });
});

describe('Sending an invoice', () => {
  it('emails the PDF, with replies going to the business', async () => {
    const app = await startReadyApp({ email: 'shop@example.com' });
    const { body: invoice } = await app.invoice(app.local, [line()]);
    assert.ok((await app.send('POST', `/api/invoices/${invoice.id}/email`, { to: 'a@b.com\nBcc: x@y.com' })).body.fields.to);
    assert.equal((await app.send('POST', `/api/invoices/${invoice.id}/email`, { to: 'buyer@example.com' })).status, 204);
    const mail = app.mails.at(-1);
    assert.deepEqual([mail.to, mail.replyTo.address, mail.attachments[0].filename], ['buyer@example.com', 'shop@example.com', 'INV-26-27-0001.pdf']);
    assert.match(mail.text, /₹118\.00 is due/);
    await app.stop();
  });
});

it('names each kind of document as the GST rules ask', () => {
  const title = (gstin, ...rates) => documentTitle({ customer: { gstin }, lines: rates.map((rateBp) => ({ rateBp })) });
  assert.equal(title('', 1800, 500), 'Tax invoice');
  assert.equal(title('', 0, 0), 'Bill of supply');
  assert.equal(title('', 0, 1800), 'Invoice-cum-bill of supply');
  assert.equal(title('27AAPFU0939F1ZV', 0, 1800), 'Tax invoice');
});
