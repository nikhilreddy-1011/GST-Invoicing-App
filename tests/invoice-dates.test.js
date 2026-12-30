// Dates that break the order of the invoice numbers. The app warns and does not refuse.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { line, startReadyApp } from './helpers.js';

describe('The date of a new invoice', () => {
  let app;
  beforeEach(async () => {
    app = await startReadyApp();
  });
  afterEach(() => app.stop());
  const make = async (date) => {
    const { status, body } = await app.invoice(app.local, [line()], date);
    assert.equal(status, 201, body.message);
    return body;
  };
  const check = async (date, more = '') => (await app.send('GET', `/api/invoices/date-check?date=${date}${more}`)).body;

  it('gives no warning for the first invoice, the same day or a later one', async () => {
    assert.deepEqual(await check('2026-12-10'), { date: '2026-12-10', fy: '26-27', nextNumber: 'INV/26-27/0001', laterInvoice: null });
    await make('2026-12-10');
    assert.equal((await check('2026-12-10')).laterInvoice, null);
    assert.equal((await check('2026-12-11')).laterInvoice, null);
  });

  it('names the latest invoice when the date is before it, and still saves with the next number', async () => {
    await make('2026-12-10');
    const latest = await make('2026-12-20');
    await make('2026-12-15');
    const found = await check('2026-12-12');
    assert.deepEqual(found.laterInvoice, { number: latest.number, date: '2026-12-20' });
    assert.equal(found.nextNumber, 'INV/26-27/0004');
    const backdated = await make('2026-12-12');
    assert.deepEqual([backdated.number, backdated.invoiceDate], ['INV/26-27/0004', '2026-12-12']);
    // The owner and the accountant can see it later.
    const { rows } = (await app.send('GET', '/api/activity')).body;
    const entry = rows.find((row) => row.subject === backdated.number);
    assert.match(entry.detail, /Dated 12 Dec 2026, before INV\/26-27\/0002 of 20 Dec 2026/);
    assert.doesNotMatch(rows.find((row) => row.subject === latest.number).detail, /before/);
  });

  it('counts a cancelled invoice, because it keeps its number', async () => {
    const cancelled = await make('2026-12-20');
    await app.send('POST', `/api/invoices/${cancelled.id}/cancel`, { reason: 'Wrong customer' });
    assert.equal((await check('2026-12-12')).laterInvoice.number, cancelled.number);
  });

  it('does not compare an invoice that is being edited with itself', async () => {
    const only = await make('2026-12-20');
    assert.equal((await check('2026-12-12', `&except=${only.id}`)).laterInvoice, null);
    const other = await make('2026-12-22');
    assert.equal((await check('2026-12-12', `&except=${only.id}`)).laterInvoice.number, other.number);
  });

  it('keeps the numbers of each financial year apart at 31 March and 1 April', async () => {
    const thisYear = await make('2026-04-01');
    assert.equal(thisYear.number, 'INV/26-27/0001');
    // A later invoice of the next year is no reason to warn about the year before.
    assert.deepEqual(await check('2026-03-31'), { date: '2026-03-31', fy: '25-26', nextNumber: 'INV/25-26/0001', laterInvoice: null });
    const lastDay = await make('2026-03-31');
    assert.equal(lastDay.number, 'INV/25-26/0001');
    assert.equal((await check('2026-03-30')).laterInvoice.number, lastDay.number);
    assert.equal((await make('2026-04-02')).number, 'INV/26-27/0002');
    assert.equal((await make('2026-03-30')).number, 'INV/25-26/0002');
  });

  it('gives different numbers without a gap to backdated invoices made at the same moment', async () => {
    await make('2026-12-20');
    const dates = ['2026-12-01', '2026-12-19', '2026-03-31', '2026-12-05', '2026-03-01', '2026-12-25'];
    const saved = await Promise.all(dates.map(make));
    const numbers = (fy) => saved.map((each) => each.number).filter((number) => number.includes(fy)).sort();
    assert.deepEqual(numbers('26-27'), ['INV/26-27/0002', 'INV/26-27/0003', 'INV/26-27/0004', 'INV/26-27/0005']);
    assert.deepEqual(numbers('25-26'), ['INV/25-26/0001', 'INV/25-26/0002']);
  });

  it('refuses a date that does not exist, and a visitor who is not signed in', async () => {
    assert.equal((await app.send('GET', '/api/invoices/date-check?date=2026-02-30')).status, 400);
    assert.equal((await app.send('GET', '/api/invoices/date-check')).status, 400);
    app.signOutLocally();
    assert.equal((await app.send('GET', '/api/invoices/date-check?date=2026-12-12')).status, 401);
  });
});
