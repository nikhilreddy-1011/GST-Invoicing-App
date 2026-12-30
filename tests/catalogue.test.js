import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { ASK_FIRST, assessLine, CATALOGUE, CATALOGUE_CHECKED, searchCatalogue, SERVICES } from '../shared/catalogue.js';
import { isRealDate } from '../shared/dates.js';
import { ratesFor } from '../shared/gst.js';
import { goodsCategory } from '../shared/support.js';
import { CONFIRMED, line, startReadyApp, TODAY } from './helpers.js';

const service = (hsnSac, rateBp = 1800, values = {}) =>
  line({ description: 'Service', hsnSac, unit: 'NA', rateBp, supplyClass: '', taxable: 10000, ...values });

describe('The list of services', () => {
  it('has complete codes, one entry for each, an allowed rate and a source', () => {
    const codes = [...SERVICES, ...ASK_FIRST].map((entry) => entry.hsn[0]);
    assert.equal(new Set(codes).size, codes.length, 'a code is there twice');
    assert.equal(new Set([...CATALOGUE, ...SERVICES, ...ASK_FIRST].map((entry) => entry.id)).size, CATALOGUE.length + codes.length);
    assert.ok(isRealDate(CATALOGUE_CHECKED));
    for (const entry of SERVICES) {
      assert.match(entry.hsn[0], /^99\d{4}$/);
      assert.ok(ratesFor(TODAY, entry.hsn[0]).includes(entry.rateBp), entry.id);
      assert.match(entry.source, /^Notification 11\/2017-Central Tax \(Rate\), serial \d+/, entry.id);
      assert.ok(entry.name && entry.condition.startsWith(entry.name), entry.id);
      assert.equal(goodsCategory({ hsnSac: entry.hsn[0] }), '', `${entry.id} is blocked by the app`);
    }
    for (const entry of ASK_FIRST) {
      assert.ok(entry.why, entry.id);
      assert.equal(entry.rateBp, undefined, `${entry.id} must not suggest a rate`);
    }
  });

  it('suggests a rate only for the full code at the listed rate, from the day it applies', () => {
    const status = (...given) => assessLine(service(...given), TODAY).status;
    assert.equal(status('998314'), 'verified');
    assert.equal(status('998314', 500), 'unverified');
    assert.equal(status('999721', 500), 'verified');
    assert.equal(status('999721', 1800), 'unverified', 'salons have one compulsory rate');
    assert.equal(status('998363', 500), 'verified');
    assert.equal(assessLine(service('998314'), '2025-09-21').status, 'unverified');
    const heading = assessLine(service('9983'), TODAY);
    assert.equal(heading.status, 'unverified');
    assert.match(heading.hint, /6-digit SAC/);
  });

  it('never suggests a rate where it depends on facts the app does not know', () => {
    for (const { hsn, why } of ASK_FIRST) {
      for (const rateBp of ratesFor(TODAY, hsn[0])) {
        const { status, hint } = assessLine(service(hsn[0], rateBp, { supplyClass: rateBp ? '' : 'exempt' }), TODAY);
        assert.deepEqual([status, hint], ['unverified', why], `${hsn[0]} at ${rateBp}`);
      }
    }
  });
});

describe('Finding a code', () => {
  const codes = (...given) => searchCatalogue(...given).map((entry) => entry.code || entry.codes.join('/'));

  it('understands everyday words, the official name and the first digits', () => {
    assert.deepEqual(codes('website'), ['998314']);
    assert.deepEqual(codes('SALON'), ['999721']);
    assert.ok(codes('laptop repair').includes('998713'));
    assert.ok(codes('9987').every((code) => code.startsWith('9987')));
    assert.ok(codes('notebook').includes('4820'));
    assert.ok(codes('shirt').includes('61/62'));
    assert.deepEqual(codes('zebra crossing'), []);
    for (const nothing of ['', ' ', 'x', '%', '((']) assert.deepEqual(codes(nothing), []);
    assert.ok(codes('services').length <= 8);
  });

  it('fills in only a complete code, and no rate where an accountant has to decide', () => {
    const [tailor] = searchCatalogue('tailor');
    assert.deepEqual([tailor.code, tailor.rateBp, tailor.kind], ['998822', null, 'service']);
    assert.match(tailor.detail, /Ask your accountant/);
    assert.ok(searchCatalogue('shirt').every((entry) => entry.code === '' && entry.kind === 'goods'));
    assert.ok(searchCatalogue('books', 'goods').every((entry) => entry.kind === 'goods'));
    assert.ok(searchCatalogue('books', 'service').every((entry) => entry.kind === 'service'));
  });
});

describe('Services on an invoice', () => {
  let app;
  before(async () => {
    app = await startReadyApp();
  });
  after(() => app.stop());

  it('records whether a rate is a suggestion of the catalogue or confirmed by the owner', async () => {
    const { status, body } = await app.invoice(app.local, [
      service('998314'),
      service('999721', 500),
      service('998525', 1800, CONFIRMED),
      service('998314', 500, CONFIRMED),
    ]);
    assert.equal(status, 201, body.message);
    assert.deepEqual(body.lines.map((each) => [each.rateBasis, each.ruleId]), [
      ['catalogue', 'sac-998314'],
      ['catalogue', 'sac-999721'],
      ['confirmed', ''],
      ['confirmed', ''],
    ]);
    // The tax is worked out as for any other line.
    assert.deepEqual([body.lines[0].cgst, body.lines[0].sgst, body.lines[1].cgst], [900, 900, 250]);
  });

  it('keeps asking for a reason where the catalogue suggests nothing', async () => {
    const { status, body } = await app.invoice(app.local, [service('998525')]);
    assert.equal(status, 400);
    assert.match(body.fields['lines.0.confirmReason'], /Reverse charge can apply/);
  });

  it('leaves a rate that the owner confirmed as it was when the invoice is edited', async () => {
    const { body: saved } = await app.invoice(app.local, [service('998314')]);
    const { db } = await app.accounts.book((await app.accounts.db.get('SELECT id FROM users')).id);
    // As it was saved before the catalogue knew this code.
    await db.run("UPDATE invoice_lines SET rate_basis = 'confirmed', rule_id = '', catalogue_version = '2026-12-30', confirm_reason = 'Checked with our CA' WHERE invoice_id = ?", [saved.id]);
    const { body: before } = await app.send('GET', `/api/invoices/${saved.id}`);
    const edited = await app.send('PUT', `/api/invoices/${saved.id}`, {
      customerId: before.customerId,
      invoiceDate: before.invoiceDate,
      dueDate: before.dueDate,
      placeOfSupply: before.placeOfSupply,
      reason: 'Quantity corrected',
      revision: before.revision,
      lines: [{ ...service('998314'), qtyMilli: 2000, confirmReason: '' }],
    });
    assert.equal(edited.status, 200, edited.body.message);
    const [kept] = edited.body.lines;
    assert.deepEqual([kept.rateBasis, kept.confirmReason, kept.catalogueVersion], ['confirmed', 'Checked with our CA', '2026-12-30']);
  });
});
