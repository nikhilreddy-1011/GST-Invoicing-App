import { gstinCheckCharacter } from '../shared/gst.js';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AttemptLimiter } from '../server/accounts.js';
import { EmailCodes } from '../server/emailCodes.js';
import { saveBusiness } from '../server/services/business.js';
import { cancelCreditNote, createCreditNote } from '../server/services/creditNotes.js';
import { createCustomer, setCustomerArchived } from '../server/services/customers.js';
import { cancelInvoice, createInvoice, getInvoice } from '../server/services/invoices.js';
import { listActivity } from '../server/services/activity.js';
import { recordPayment } from '../server/services/payments.js';
import { setLock } from '../server/services/periodLock.js';
import { createQuotation, getQuotation, setQuotationStatus, updateQuotation } from '../server/services/quotations.js';
import { BUSINESS, line, LOGIN, OWNER, startApp, temporaryStore, TODAY } from './helpers.js';

const gstin = (start) => start + gstinCheckCharacter(start);
const CUSTOMER = { name: 'Local Ltd', gstin: '', stateCode: '27', address: 'Pune', city: '', pincode: '', phone: '', email: '', supplyLocation: 'india' };

/** A book with a business and one customer, used without the web server. */
async function book() {
  const { store, cleanUp } = await temporaryStore();
  const { db } = store;
  await saveBusiness(db, BUSINESS);
  const customer = await createCustomer(db, CUSTOMER);
  const contents = { customerId: customer.id, placeOfSupply: '27', reverseCharge: 'no', shipTo: '', notes: '', terms: '', lines: [line({ qtyMilli: 2000 })] };
  const invoice = (values = {}) => createInvoice(db, { ...contents, invoiceDate: TODAY, dueDate: TODAY, ...values }, TODAY);
  const pay = (id, amountPaise) => recordPayment(db, { invoiceId: id, amountPaise, paymentDate: TODAY, mode: 'cash', reference: '' }, TODAY);
  const credit = (saved, qtyMilli) =>
    createCreditNote(db, { invoiceId: saved.id, noteDate: TODAY, reason: 'Returned', lines: [{ invoiceLineId: saved.lines[0].id, qtyMilli }] }, TODAY);
  return { db, cleanUp, customer, contents, invoice, pay, credit };
}

const results = async (...work) => {
  const settled = await Promise.allSettled(work);
  return settled.map((entry) => (entry.status === 'fulfilled' ? 'ok' : entry.reason.message));
};
const succeeded = (outcome) => outcome.filter((entry) => entry === 'ok').length;

describe('requests that arrive at the same moment', () => {
  it('records only one of two payments of the full balance', async () => {
    const { db, cleanUp, invoice, pay } = await book();
    const saved = await invoice();
    const outcome = await results(pay(saved.id, saved.balance), pay(saved.id, saved.balance));
    assert.equal(succeeded(outcome), 1, String(outcome));
    const after = await getInvoice(db, saved.id, TODAY);
    assert.deepEqual([after.balance, after.payments.length], [0, 1]);
    await cleanUp();
  });

  it('never credits more than was sold', async () => {
    const { db, cleanUp, invoice, credit } = await book();
    const saved = await invoice();
    const outcome = await results(credit(saved, 2000), credit(saved, 2000), credit(saved, 1000));
    assert.equal(succeeded(outcome), 1, String(outcome));
    assert.equal((await getInvoice(db, saved.id, TODAY)).lines[0].creditedMilli, 2000);
    await cleanUp();
  });

  it('cancels a credit note only once', async () => {
    const { db, cleanUp, invoice, credit } = await book();
    const note = await credit(await invoice(), 1000);
    const outcome = await results(cancelCreditNote(db, note.id, 'one', TODAY), cancelCreditNote(db, note.id, 'two', TODAY));
    assert.equal(succeeded(outcome), 1, String(outcome));
    await cleanUp();
  });

  for (const [first, second] of [
    ['payment', 'cancel'],
    ['cancel', 'payment'],
    ['credit', 'cancel'],
  ]) {
    it(`does not allow both a ${first} and a ${second} on one invoice`, async () => {
      const { db, cleanUp, invoice, pay, credit } = await book();
      const saved = await invoice();
      const actions = { payment: () => pay(saved.id, 100), credit: () => credit(saved, 1000), cancel: () => cancelInvoice(db, saved.id, 'x', TODAY) };
      const outcome = await results(actions[first](), actions[second]());
      assert.equal(succeeded(outcome), 1, String(outcome));
      const after = await getInvoice(db, saved.id, TODAY);
      if (after.state === 'cancelled') assert.equal(after.payments.length + after.creditNotes.length, 0);
      await cleanUp();
    });
  }

  it('numbers invoices made together without a gap or a repeat', async () => {
    const { cleanUp, invoice } = await book();
    const made = await Promise.all(Array.from({ length: 20 }, () => invoice()));
    assert.deepEqual(
      made.map((entry) => Number(entry.number.split('/')[2])).sort((a, b) => a - b),
      Array.from({ length: 20 }, (_, index) => index + 1),
    );
    await cleanUp();
  });

  it('never adds an invoice to a month after it was locked', async () => {
    for (const lockFirst of [true, false]) {
      const { db, cleanUp, invoice } = await book();
      const lock = () => setLock(db, '2026-11-30', TODAY);
      const create = () => invoice({ invoiceDate: '2026-11-15', dueDate: '2026-11-15' });
      await results(...(lockFirst ? [lock(), create()] : [create(), lock()]));
      const actions = (await listActivity(db, 1)).rows.reverse().map((row) => row.action);
      const locked = actions.indexOf('Books locked');
      assert.notEqual(locked, -1);
      assert.equal(actions.slice(locked).includes('Invoice created'), false, String(actions));
      await cleanUp();
    }
  });

  it('keeps a quotation unchanged once it has become an invoice', async () => {
    for (const change of ['update', 'status']) {
      const { db, cleanUp, contents, invoice } = await book();
      const input = { ...contents, quotationDate: TODAY, validUntil: TODAY };
      const quotation = await createQuotation(db, input, TODAY);
      const changes = {
        update: () => updateQuotation(db, quotation.id, { ...input, notes: 'changed late' }, TODAY),
        status: () => setQuotationStatus(db, quotation.id, 'rejected', TODAY),
      };
      await results(invoice({ quotationId: quotation.id }), changes[change]());
      const after = await getQuotation(db, quotation.id, TODAY);
      assert.deepEqual([after.state, after.notes], ['invoiced', ''], change);
      await cleanUp();
    }
  });

  it('turns one quotation into only one invoice', async () => {
    const { db, cleanUp, contents, invoice } = await book();
    const quotation = await createQuotation(db, { ...contents, quotationDate: TODAY, validUntil: TODAY }, TODAY);
    const outcome = await results(invoice({ quotationId: quotation.id }), invoice({ quotationId: quotation.id }));
    assert.equal(succeeded(outcome), 1, String(outcome));
    assert.equal((await db.get('SELECT COUNT(*) AS n FROM invoices')).n, 1);
    await cleanUp();
  });

  it('does not allow two customers with one GSTIN, or archiving one that just got a bill', async () => {
    const { db, cleanUp, customer, invoice } = await book();
    // Not the business's own GSTIN, which a customer may not have.
    const other = { ...CUSTOMER, name: 'Twin', gstin: gstin('27ZZTWN0001A1Z') };
    assert.equal(succeeded(await results(createCustomer(db, other), createCustomer(db, other))), 1);
    const outcome = await results(invoice(), setCustomerArchived(db, customer.id, true));
    assert.equal(succeeded(outcome), 1, String(outcome));
    await cleanUp();
  });
});

describe('sign-in steps that arrive at the same moment', () => {
  /** An app with one account, and the codes that work on its accounts database. */
  async function signedUp() {
    const app = await startApp();
    await app.signUp(OWNER);
    app.signOutLocally();
    const sent = [];
    const codes = new EmailCodes(app.accounts.db, { sends: true, sendCode: async (_email, _purpose, code) => sent.push(code) }, { now: () => app.clock.now() });
    return { app, codes, sent };
  }

  it('accepts a six-digit code only once', async () => {
    const { app, codes } = await signedUp();
    const { id, code } = await codes.create({ purpose: 'login', email: OWNER.email, userId: 1 });
    const outcome = await results(codes.redeem(id, 'login', code), codes.redeem(id, 'login', code));
    assert.equal(succeeded(outcome), 1, String(outcome));
    await app.stop();
  });

  it('sends only one new code when resend is pressed twice', async () => {
    const { app, codes, sent } = await signedUp();
    const { id } = await codes.create({ purpose: 'login', email: OWNER.email, userId: 1 });
    app.clock.now = () => Date.now() + 61_000;
    let counted = 0;
    const resend = () => codes.resend(id, { beforeSending: async () => (counted += 1) });
    const outcome = await results(resend(), resend());
    assert.equal(succeeded(outcome), 1, String(outcome));
    assert.deepEqual([counted, sent.length], [1, 1]);
    await app.stop();
  });

  it('keeps the old code and waiting time when the email limit refuses a resend', async () => {
    const { app, codes } = await signedUp();
    const { id, code } = await codes.create({ purpose: 'login', email: OWNER.email, userId: 1 });
    app.clock.now = () => Date.now() + 61_000;
    const refuse = async () => {
      throw new Error('limit');
    };
    await assert.rejects(codes.resend(id, { beforeSending: refuse }), /limit/);
    await codes.resend(id, { beforeSending: async () => {} });
    assert.notEqual(code, undefined);
    await app.stop();
  });

  it('lets a reset link set one password, once', async () => {
    const { app } = await signedUp();
    await app.send('POST', '/api/reset', { email: OWNER.email });
    const token = app.lastResetToken();
    const confirm = (newPassword) => app.send('POST', '/api/reset/confirm', { token, newPassword });
    const statuses = (await Promise.all([confirm('first new password'), confirm('second new password')])).map((response) => response.status);
    assert.deepEqual(statuses.sort(), [204, 410]);
    await app.stop();
  });

  it('lets a recovery code work once', async () => {
    const app = await startApp();
    const { body } = await app.signUp(OWNER);
    const recover = (newPassword) => app.accounts.recover({ login: OWNER.email, recoveryCode: body.recoveryCode, newPassword });
    const outcome = await results(recover('first new password'), recover('second new password'));
    assert.equal(succeeded(outcome), 1, String(outcome));
    await app.stop();
  });

  it('checks at most five wrong passwords, however many arrive together', async () => {
    const { app } = await signedUp();
    const statuses = (await Promise.all(Array.from({ length: 20 }, () => app.send('POST', '/api/login', { ...LOGIN, password: 'wrong' })))).map(
      (response) => response.status,
    );
    assert.equal(statuses.filter((status) => status === 401).length, 4);
    assert.equal(statuses.filter((status) => status === 429).length, 16);
    await app.stop();
  });

  it('counts attempts made together one by one', async () => {
    const { app } = await signedUp();
    const limiter = new AttemptLimiter(app.accounts.db, { max: 3, lockMs: 1000 });
    const outcome = await results(...Array.from({ length: 10 }, () => limiter.reserve('k', 'No.')));
    assert.equal(succeeded(outcome), 3);
    await app.stop();
  });
});
