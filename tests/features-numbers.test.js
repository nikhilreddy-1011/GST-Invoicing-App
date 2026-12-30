// The new documents must keep the same number safety as invoices, and survive a backup.
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { registerSlot } from '../server/books/register.js';
import { BUSINESS, line, OWNER, startApp, startReadyApp, TODAY } from './helpers.js';
import { database, fakeCloud } from './pool-helpers.js';

const apps = [];
const start = async (options) => {
  const app = await startReadyApp({}, options);
  apps.push(app);
  return app;
};
afterEach(async () => {
  while (apps.length) await apps.pop().stop();
});

const debit = (app, invoice, headers) =>
  app.send(
    'POST',
    '/api/debit-notes',
    { invoiceId: invoice.id, noteDate: TODAY, reason: 'Freight', lines: [{ invoiceLineId: invoice.lines[0].id, amountPaise: 1000 }] },
    headers,
  );

for (const [mode, options] of [
  ['local files', {}],
  ['with the safety journal', { recovery: { key: Buffer.alloc(32, 9) } }],
]) {
  describe(`New documents, ${mode}`, () => {
    it('never gives a debit note number twice after an old backup is restored', async () => {
      const app = await start(options);
      const { body: invoice } = await app.invoice(app.local, [line()]);
      assert.equal((await debit(app, invoice)).body.number, 'DBN/26-27/0001');
      const backup = (await app.send('GET', '/api/backup')).bytes;
      assert.equal((await debit(app, invoice)).body.number, 'DBN/26-27/0002');
      assert.equal((await app.send('POST', '/api/restore', backup)).status, 204);
      const next = await debit(app, invoice);
      assert.equal(next.status, 201, JSON.stringify(next.body));
      assert.equal(next.body.number, 'DBN/26-27/0003');
    });

    it('saves a debit note and a refund once when the same form is sent again', async () => {
      const app = await start(options);
      const { body: invoice } = await app.invoice(app.local, [line()]);
      const key = { 'X-Request-Key': 'debit-note-0000000001' };
      const first = await debit(app, invoice, key);
      const again = await debit(app, invoice, key);
      assert.equal(again.body.number, first.body.number);
      assert.equal((await app.send('GET', `/api/invoices/${invoice.id}`)).body.debitNotes.length, 1);

      const { body: paid } = await app.invoice(app.local, [line()]);
      await app.send('POST', '/api/payments', { invoiceId: paid.id, amountPaise: paid.total, paymentDate: TODAY, mode: 'cash' });
      const note = await app.send('POST', '/api/credit-notes', {
        invoiceId: paid.id,
        noteDate: TODAY,
        reason: 'Returned',
        lines: [{ invoiceLineId: paid.lines[0].id, qtyMilli: 1000 }],
      });
      const refund = { creditNoteId: note.body.id, refundDate: TODAY, amountPaise: 100, mode: 'cash' };
      const refundKey = { 'X-Request-Key': 'refund-000000000001' };
      await app.send('POST', '/api/refunds', refund, refundKey);
      await app.send('POST', '/api/refunds', refund, refundKey);
      assert.equal((await app.send('GET', `/api/invoices/${paid.id}`)).body.refunds.length, 1);
    });

    it('keeps edits, refunds and debit notes through a backup and restore', async () => {
      const app = await start(options);
      const { body: saved } = await app.invoice(app.local, [line()]);
      await app.send('PUT', `/api/invoices/${saved.id}`, {
        customerId: saved.customerId,
        invoiceDate: saved.invoiceDate,
        dueDate: saved.dueDate,
        placeOfSupply: saved.placeOfSupply,
        lines: [line({ qtyMilli: 4000 })],
        revision: 0,
        reason: 'Quantity',
      });
      await debit(app, (await app.send('GET', `/api/invoices/${saved.id}`)).body);
      const before = (await app.send('GET', `/api/invoices/${saved.id}`)).body;
      assert.equal(before.revisions.length, 1);
      const backup = (await app.send('GET', '/api/backup')).bytes;
      const response = await app.send('POST', '/api/restore', backup);
      assert.equal(response.status, 204, JSON.stringify(response.body));
      // A restore may sign the user in again but never changes a record.
      const after = (await app.send('GET', `/api/invoices/${saved.id}`)).body;
      assert.deepEqual(after, before);
    });
  });
}

describe('New documents, Turso stand-ins', () => {
  it('restores edits, debit notes, refunds and pictures, and keeps the numbering', async () => {
    const cloud = fakeCloud();
    const app = await startApp({ turso: cloud.settings() });
    apps.push(app);
    for (let n = 1; n <= 2; n += 1) await registerSlot(app.accounts.pool, cloud.connect, database('central').url, { name: `book-${n}`, ...database(`book-${n}`) });
    await app.signUp(OWNER);
    await app.send('PUT', '/api/business', BUSINESS);
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
    assert.equal((await app.send('PUT', '/api/business/signature', png)).status, 204);
    const { body: customer } = await app.send('POST', '/api/customers', { name: 'Cloud Customer', stateCode: '27', address: 'Pune' });
    const dates = { customerId: customer.id, invoiceDate: TODAY, dueDate: TODAY, placeOfSupply: '27' };
    const make = async () => (await app.send('POST', '/api/invoices', { ...dates, lines: [line()] })).body;
    const edited = await make();
    assert.equal((await app.send('PUT', `/api/invoices/${edited.id}`, { ...dates, lines: [line({ qtyMilli: 2000 })], revision: 0, reason: 'Quantity' })).status, 200);
    assert.equal((await debit(app, (await app.send('GET', `/api/invoices/${edited.id}`)).body)).status, 201);
    const paid = await make();
    await app.send('POST', '/api/payments', { invoiceId: paid.id, amountPaise: paid.total, paymentDate: TODAY, mode: 'cash' });
    const note = await app.send('POST', '/api/credit-notes', { invoiceId: paid.id, noteDate: TODAY, reason: 'Returned', lines: [{ invoiceLineId: paid.lines[0].id, qtyMilli: 1000 }] });
    assert.equal((await app.send('POST', '/api/refunds', { creditNoteId: note.body.id, refundDate: TODAY, amountPaise: 100, mode: 'cash' })).status, 201);
    const read = async () => Promise.all([edited.id, paid.id].map(async (id) => (await app.send('GET', `/api/invoices/${id}`)).body));
    const before = await read();
    const backup = (await app.send('GET', '/api/backup')).bytes;
    const restored = await app.send('POST', '/api/restore', backup);
    assert.equal(restored.status, 204, JSON.stringify(restored.body));
    assert.deepEqual(await read(), before);
    assert.equal((await app.send('GET', `/api/invoices/${edited.id}/signature`)).status, 200);
    assert.equal((await debit(app, before[0])).body.number, 'DBN/26-27/0002');
  });
});
