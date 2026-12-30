import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { CONFIRMED, line, startReadyApp, TODAY, startApp, LOGIN } from './helpers.js';

describe('Invoices', () => {
  let app;
  before(async () => {
    app = await startReadyApp();
  });
  after(() => app.stop());

  it('applies CGST and SGST in the same state and IGST in another state', async () => {
    const local = await app.invoice(app.local, [line({ pricePaise: 100000 })]);
    assert.equal(local.status, 201);
    assert.deepEqual([local.body.cgst, local.body.sgst, local.body.igst], [9000, 9000, 0]);
    const distant = await app.invoice(app.distant, [line({ pricePaise: 100000 })]);
    assert.deepEqual([distant.body.cgst, distant.body.sgst, distant.body.igst], [0, 0, 18000]);
  });

  it('ignores totals sent by the browser', async () => {
    const response = await app.invoice(app.local, [line({ taxable: 1, total: 1 })]);
    assert.equal(response.body.total, 11800);
  });

  it('refuses a future date, a due date before the invoice and an impossible discount', async () => {
    const future = await app.invoice(app.local, [line()], '2026-12-26');
    assert.ok(future.body.fields.invoiceDate);
    const due = await app.send('POST', '/api/invoices', {
      customerId: app.local.id,
      invoiceDate: TODAY,
      dueDate: '2026-12-01',
      placeOfSupply: '27',
      lines: [line()],
    });
    assert.ok(due.body.fields.dueDate);
    const discount = await app.invoice(app.local, [line({ discountType: 'amount', discountValue: 10001 })]);
    assert.ok(discount.body.fields['lines.0.discountValue']);
  });

  it('names every field that needs attention', async () => {
    const response = await app.send('POST', '/api/invoices', {
      customerId: null,
      invoiceDate: '',
      dueDate: TODAY,
      placeOfSupply: '27',
      lines: [line({ description: ' ', hsnSac: '12', qtyMilli: null, pricePaise: null })],
    });
    assert.equal(response.status, 400);
    assert.deepEqual(Object.keys(response.body.fields).sort(), [
      'customerId',
      'invoiceDate',
      'lines.0.description',
      'lines.0.hsnSac',
      'lines.0.pricePaise',
      'lines.0.qtyMilli',
    ]);
  });

  it('asks for an address on a large sale to an unregistered customer', async () => {
    const { body: walkIn } = await app.send('POST', '/api/customers', { name: 'Walk-in', stateCode: '27' });
    const small = await app.invoice(walkIn, [line({ pricePaise: 42_000_00 })]);
    assert.equal(small.status, 201);
    const large = await app.invoice(walkIn, [line({ pricePaise: 43_000_00 })]);
    assert.match(large.body.message, /address/);
  });

  it('keeps customer details as they were on the day of issue', async () => {
    const { body: invoice } = await app.invoice(app.distant, [line()]);
    await app.send('PUT', `/api/customers/${app.distant.id}`, { ...app.distant, name: 'New Name Ltd' });
    const { body: again } = await app.send('GET', `/api/invoices/${invoice.id}`);
    assert.equal(again.customer.name, 'Karnataka Ltd');
  });

  it('finds invoices by text, status and date', async () => {
    const search = async (query) => (await app.send('GET', `/api/invoices?${query}`)).body.count;
    assert.equal(await search('q=INV/26-27/0001'), 1);
    assert.equal(await search('q=%25'), 0);
    assert.equal(await search('status=paid'), 0);
    assert.equal(await search('to=2020-01-01'), 0);
    assert.ok((await search('q=karnataka')) >= 2);
  });

  it('makes a PDF', async () => {
    const response = await app.send('GET', '/api/invoices/1/pdf');
    assert.equal(response.headers.get('content-type'), 'application/pdf');
    assert.equal(response.bytes.subarray(0, 5).toString(), '%PDF-');
  });
});

describe('Numbering', () => {
  let app;
  before(async () => {
    app = await startReadyApp();
  });
  after(() => app.stop());

  it('counts up without gaps, also when many invoices arrive at once and some fail', async () => {
    const requests = Array.from({ length: 30 }, (_, i) => app.invoice(app.local, [line(i % 3 === 0 ? { discountType: 'amount', discountValue: 999999 } : {})]));
    const saved = (await Promise.all(requests)).filter((response) => response.status === 201).map((response) => response.body.number);
    assert.equal(saved.length, 20);
    assert.deepEqual(
      saved.sort(),
      Array.from({ length: 20 }, (_, i) => `INV/26-27/${String(i + 1).padStart(4, '0')}`),
    );
  });

  it('starts again at 1 in another financial year', async () => {
    const { body } = await app.invoice(app.local, [line()], '2026-03-31');
    assert.equal(body.number, 'INV/25-26/0001');
  });

  it('cannot be duplicated or deleted in the database', async () => {
    const { db } = await app.accounts.book(1);
    await assert.rejects(db.run("UPDATE invoices SET number = 'INV/26-27/0001' WHERE seq = 2 AND fy = '26-27'"), /UNIQUE/);
    await assert.rejects(db.run('DELETE FROM invoices WHERE id = 1'), /cannot be deleted/);
  });

  it('keeps the number of a cancelled invoice', async () => {
    const { body: invoice } = await app.invoice(app.local, [line()]);
    const { body: cancelled } = await app.send('POST', `/api/invoices/${invoice.id}/cancel`, { reason: 'Mistake' });
    assert.deepEqual([cancelled.state, cancelled.balance], ['cancelled', 0]);
    const { body: next } = await app.invoice(app.local, [line()]);
    assert.equal(next.number, 'INV/26-27/0022');
  });

  it('stays within the 16 characters GST allows', async () => {
    const own = await startReadyApp({ invoicePrefix: 'ABCD' });
    await own.send('PUT', '/api/business/first-number', { nextNumber: 99999 });
    const { body } = await own.invoice(own.local, [line()]);
    assert.equal(body.number, 'ABCD/26-27/99999');
    assert.equal(body.number.length, 16);
    assert.equal((await own.invoice(own.local, [line()])).status, 409);
    await own.stop();
  });

  it('lets the first number be set only before the first invoice', async () => {
    assert.equal((await app.send('PUT', '/api/business/first-number', { nextNumber: 500 })).status, 409);
  });
});

describe('Payments and credit notes', () => {
  let app;
  before(async () => {
    app = await startReadyApp();
  });
  after(() => app.stop());
  const pay = (invoice, amountPaise) => app.send('POST', '/api/payments', { invoiceId: invoice.id, amountPaise, paymentDate: TODAY, mode: 'upi' });
  const credit = (invoice, qtyMilli, noteDate = TODAY) =>
    app.send('POST', '/api/credit-notes', {
      invoiceId: invoice.id,
      noteDate,
      reason: 'Returned',
      lines: [{ invoiceLineId: invoice.lines[0].id, qtyMilli }],
    });

  it('moves from unpaid to part paid to paid', async () => {
    const { body: invoice } = await app.invoice(app.local, [line()]);
    assert.equal(invoice.state, 'unpaid');
    const { body: part } = await pay(invoice, 5000);
    assert.deepEqual([part.state, part.balance], ['part-paid', 6800]);
    assert.equal((await pay(invoice, 6801)).status, 400);
    const { body: paid } = await pay(invoice, 6800);
    assert.deepEqual([paid.state, paid.balance], ['paid', 0]);
    assert.equal((await pay(invoice, 1)).status, 409);
    await app.send('DELETE', `/api/payments/${paid.payments[0].id}`);
    assert.equal((await app.send('GET', `/api/invoices/${invoice.id}`)).body.balance, 5000);
  });

  it('records a payment once, however often the same form is sent, also after a restart of the server', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'gst-pay-'));
    let own = await startReadyApp({}, { dir, keepDir: true });
    try {
      const { body: invoice } = await own.invoice(own.local, [line()]);
      const form = { invoiceId: invoice.id, amountPaise: 5000, paymentDate: TODAY, mode: 'upi' };
      const key = { 'X-Request-Key': 'p'.repeat(32) };
      const send = (body = form) => own.send('POST', '/api/payments', body, key);
      const replies = await Promise.all([send(), send(), send()]);
      assert.deepEqual(
        replies.map((reply) => [reply.status, reply.body.balance]),
        Array(3).fill([201, 6800]),
      );
      assert.equal((await send({ ...form, amountPaise: 1000 })).status, 409, 'the same key with other details');

      await own.stop();
      own = await startApp({ dir, keepDir: true });
      assert.equal((await own.login(LOGIN)).status, 200);
      assert.equal((await send()).body.payments.length, 1);
      // Removed as a mistake: an old copy of the request must not bring it back.
      const paymentId = (await send()).body.payments[0].id;
      await own.send('DELETE', `/api/payments/${paymentId}`);
      assert.equal((await send()).body.payments.length, 0);
    } finally {
      await own.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('becomes overdue the day after the due date', async () => {
    const { body: invoice } = await app.invoice(app.local, [line()]);
    app.clock.today = '2026-12-26';
    assert.equal((await app.send('GET', `/api/invoices/${invoice.id}`)).body.state, 'overdue');
    app.clock.today = TODAY;
  });

  it('credits an invoice in parts down to exactly zero, including the round-off', async () => {
    const { body: invoice } = await app.invoice(app.local, [line({ qtyMilli: 3000, pricePaise: 3333 })]);
    assert.notEqual(invoice.roundOff, 0);
    for (let i = 0; i < 3; i += 1) assert.equal((await credit(invoice, 1000)).status, 201);
    const { body: after } = await app.send('GET', `/api/invoices/${invoice.id}`);
    assert.deepEqual([after.balance, after.credited, after.state], [0, invoice.total, 'credited']);
    assert.match((await credit(invoice, 1)).body.message, /Only 0/);
  });

  it('shows money to pay back when a paid invoice is credited', async () => {
    const { body: invoice } = await app.invoice(app.local, [line()]);
    await pay(invoice, 11800);
    await credit(invoice, 1000);
    const { body: after } = await app.send('GET', `/api/invoices/${invoice.id}`);
    assert.deepEqual([after.state, after.balance], ['refund-due', -11800]);
  });

  it('puts the amount back when a credit note is cancelled', async () => {
    const { body: invoice } = await app.invoice(app.local, [line()]);
    const { body: note } = await credit(invoice, 1000);
    await app.send('POST', `/api/credit-notes/${note.id}/cancel`, { reason: 'Mistake' });
    assert.equal((await app.send('GET', `/api/invoices/${invoice.id}`)).body.balance, 11800);
    assert.equal((await credit(invoice, 1000)).body.total, 11800);
  });

  it('refuses a credit note after the 30 November deadline', async () => {
    const { body: invoice } = await app.invoice(app.local, [line(CONFIRMED)], '2025-03-31');
    assert.equal((await credit(invoice, 500, '2025-11-30')).status, 201);
    assert.ok((await credit(invoice, 500, '2025-12-01')).body.fields.noteDate);
  });

  it('does not cancel an invoice that has a payment or credit note', async () => {
    const { body: invoice } = await app.invoice(app.local, [line()]);
    await credit(invoice, 500);
    assert.equal((await app.send('POST', `/api/invoices/${invoice.id}/cancel`, { reason: 'x' })).status, 409);
  });
});
