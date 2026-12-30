import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { assessLine } from '../shared/catalogue.js';
import { goodsCategory, taxedOnRetailPrice } from '../shared/support.js';
import { CONFIRMED, line, startReadyApp, TODAY } from './helpers.js';

const bookOf = async (app) => (await app.accounts.book((await app.accounts.db.get('SELECT id FROM users')).id)).db;

const document = (customer, lines, more = {}) => ({
  customerId: customer.id,
  invoiceDate: TODAY,
  dueDate: TODAY,
  placeOfSupply: customer.stateCode,
  lines,
  ...more,
});

describe('Unsupported categories', () => {
  it('recognises them from the code or the words, and only them', () => {
    const category = (hsnSac, description = 'Thing') => goodsCategory({ hsnSac, description });
    assert.equal(category('995411'), 'realEstate');
    assert.equal(category('9972'), 'realEstate');
    assert.equal(category('2402'), 'tobacco');
    assert.equal(category('24031921'), 'tobacco');
    assert.equal(category('21069020'), 'tobacco');
    assert.equal(category('4802', 'Pan Masala pouch'), 'tobacco');
    assert.equal(category('2106'), 'tobaccoCode');
    assert.equal(category('210690'), 'tobaccoCode');
    assert.equal(category('21069099', 'Namkeen mix'), '');
    assert.equal(category('998713', 'Repair at a tobacco shop'), '');
    assert.equal(category('4802'), '');
  });

  it('knows which tax follows the retail price', () => {
    assert.equal(taxedOnRetailPrice({ hsnSac: '2402' }, '2026-02-01'), true);
    assert.equal(taxedOnRetailPrice({ hsnSac: '2402' }, '2026-01-31'), false);
    assert.equal(taxedOnRetailPrice({ hsnSac: '24031921' }, TODAY), false);
  });
});

describe('The rate catalogue', () => {
  const assess = (values) => assessLine({ ...line({ taxable: values.pricePaise ?? 10000 }), supplyClass: '', ...values }, values.date ?? TODAY);

  it('verifies only a code, rate and condition that match', () => {
    assert.equal(assess({ hsnSac: '4802', rateBp: 1800 }).status, 'verified');
    assert.equal(assess({ hsnSac: '4802', rateBp: 500 }).status, 'unverified');
    assert.equal(assess({ hsnSac: '8443', rateBp: 1800 }).status, 'unverified');
    assert.equal(assess({ hsnSac: '4802', rateBp: 1800, date: '2025-09-21' }).status, 'unverified');
    assert.equal(assess({ hsnSac: '4820', rateBp: 0, supplyClass: 'exempt' }).status, 'verified');
    assert.equal(assess({ hsnSac: '4820', rateBp: 0, supplyClass: 'nil' }).status, 'unverified');
    assert.equal(assess({ hsnSac: '69041000', rateBp: 1200 }).status, 'verified');
    assert.equal(assess({ hsnSac: '6904', rateBp: 1200 }).status, 'unverified');
  });

  it('uses the sale value of one piece or pair, up to and including Rs 2,500', () => {
    const shirt = { hsnSac: '6105', unit: 'NOS', qtyMilli: 1000 };
    assert.equal(assess({ ...shirt, rateBp: 500, pricePaise: 2500_00 }).status, 'verified');
    assert.equal(assess({ ...shirt, rateBp: 500, pricePaise: 2500_01 }).status, 'unverified');
    assert.equal(assess({ ...shirt, rateBp: 1800, pricePaise: 2500_01 }).status, 'verified');
    const shoes = { hsnSac: '6403', qtyMilli: 1000, rateBp: 500, pricePaise: 2000_00 };
    assert.equal(assess({ ...shoes, unit: 'NOS' }).status, 'unverified');
    assert.equal(assess({ ...shoes, unit: 'PRS' }).status, 'verified');
  });
});

describe('Blocking unsupported documents', () => {
  let app;
  let sez;
  let overseas;
  before(async () => {
    app = await startReadyApp();
    const add = async (name, supplyLocation) => (await app.send('POST', '/api/customers', { name, stateCode: '29', address: 'Bengaluru', supplyLocation })).body;
    sez = await add('Zone Unit', 'sez');
    overseas = await add('Foreign Buyer', 'overseas');
  });
  after(() => app.stop());

  const refused = async (body, field, pattern = /UNSUPPORTED/) => {
    for (const [url, dates] of [
      ['/api/invoices', {}],
      ['/api/quotations', { quotationDate: TODAY, validUntil: TODAY }],
    ]) {
      const response = await app.send('POST', url, { ...body, ...dates });
      assert.equal(response.status, 400, url);
      assert.match(response.body.fields[field] ?? '', pattern, `${url} ${JSON.stringify(response.body)}`);
    }
  };

  it('refuses each category, and no reason typed by the user gets past it', async () => {
    const lines = (values) => [line({ ...CONFIRMED, ...values })];
    await refused(document(app.local, lines({ hsnSac: '995411' })), 'lines.0.hsnSac');
    await refused(document(app.local, lines({ hsnSac: '997212', rateBp: 500 })), 'lines.0.hsnSac');
    await refused(document(app.local, lines({ hsnSac: '2402', rateBp: 4000 })), 'lines.0.hsnSac');
    await refused(document(app.local, lines({ description: 'Gutkha' })), 'lines.0.hsnSac');
    await refused(document(sez, lines({})), 'customerId');
    await refused(document(overseas, lines({})), 'customerId');
    await refused(document(app.local, lines({}), { reverseCharge: 'yes' }), 'reverseCharge');
  });

  it('asks for the answers it needs instead of assuming them', async () => {
    await refused(document(app.local, [line()], { reverseCharge: '' }), 'reverseCharge', /reverse charge/i);
    const { body: unasked } = await app.send('POST', '/api/customers', { name: 'Unasked', stateCode: '27', supplyLocation: '' });
    await refused(document(unasked, [line()]), 'customerId', /India, an SEZ or outside/);
  });

  it('takes no document number for a refused invoice, and no item of a blocked kind', async () => {
    const saved = await app.invoice(app.local, [line()]);
    assert.equal(saved.body.number, 'INV/26-27/0001');
    const item = { name: 'Leaf', kind: 'goods', hsnSac: '2401', unit: 'KGS', pricePaise: 100, rateBp: 500 };
    assert.match((await app.send('POST', '/api/items', item)).body.fields.hsnSac, /UNSUPPORTED/);
  });
});

describe('Confirming a rate by hand', () => {
  let app;
  before(async () => {
    app = await startReadyApp();
  });
  after(() => app.stop());

  const toner = (values = {}) => line({ description: 'Toner', hsnSac: '8443', ...values });

  it('needs a written reason, and records it for good', async () => {
    for (const confirmReason of [undefined, '   ', 'ok']) {
      const response = await app.invoice(app.local, [toner({ confirmReason })]);
      assert.equal(response.status, 400);
      assert.ok(response.body.fields['lines.0.confirmReason']);
    }
    const { body, status } = await app.invoice(app.local, [line(), toner(CONFIRMED)]);
    assert.equal(status, 201);
    assert.deepEqual(
      body.lines.map((each) => each.rateBasis),
      ['catalogue', 'confirmed'],
    );
    assert.equal(body.lines[0].ruleId, 'paper');
    const db = await bookOf(app);
    const records = await db.all('SELECT * FROM rate_confirmations');
    assert.equal(records.length, 1);
    assert.deepEqual([records[0].number, records[0].position, records[0].reason], [body.number, 2, CONFIRMED.confirmReason]);
    await assert.rejects(db.run("UPDATE rate_confirmations SET reason = 'other'"), /cannot be changed/);
    await assert.rejects(db.run('DELETE FROM rate_confirmations'), /cannot be deleted/);

    // Editing without touching the line adds no second record; a new reason does.
    const edit = (lines, revision) => app.send('PUT', `/api/invoices/${body.id}`, document(app.local, lines, { revision, reason: 'Change' }));
    assert.equal((await edit([line(), toner(CONFIRMED)], 0)).status, 200);
    assert.equal((await db.all('SELECT 1 FROM rate_confirmations')).length, 1);
    assert.equal((await edit([line(), toner({ confirmReason: 'Checked again with the accountant' })], 1)).status, 200);
    assert.equal((await db.all('SELECT 1 FROM rate_confirmations')).length, 2);
    assert.equal((await app.send('GET', `/api/invoices/${body.id}/pdf`)).status, 200);
  });

  it('does not make a 0% sale without its type', async () => {
    const response = await app.invoice(app.local, [line({ rateBp: 0, ...CONFIRMED })]);
    assert.ok(response.body.fields['lines.0.supplyClass']);
  });

  it('keeps the record through a backup and a restore', async () => {
    const db = await bookOf(app);
    const before = await db.all('SELECT * FROM rate_confirmations ORDER BY id');
    const backup = await app.send('GET', '/api/backup');
    assert.equal((await app.send('POST', '/api/restore', backup.bytes)).status, 204);
    assert.deepEqual(await (await bookOf(app)).all('SELECT * FROM rate_confirmations ORDER BY id'), before);
  });
});

describe('Documents issued before these rules', () => {
  let app;
  before(async () => {
    app = await startReadyApp();
  });
  after(() => app.stop());

  /** An invoice as an earlier version left it: no answers, no rate basis, and the given code. */
  const oldInvoice = async (values = {}) => {
    const { body } = await app.invoice(app.local, [line({ pricePaise: 100000 })]);
    const db = await bookOf(app);
    await db.run("UPDATE invoices SET reverse_charge = '' WHERE id = ?", [body.id]);
    const columns = { rate_basis: '', rule_id: '', catalogue_version: '', ...values };
    const set = Object.keys(columns).map((name) => `${name} = ?`);
    await db.run(`UPDATE invoice_lines SET ${set.join(', ')} WHERE invoice_id = ?`, [...Object.values(columns), body.id]);
    return (await app.send('GET', `/api/invoices/${body.id}`)).body;
  };

  it('keeps an unchanged line as it was when the invoice is edited', async () => {
    const old = await oldInvoice({ hsn_sac: '8443' });
    const response = await app.send(
      'PUT',
      `/api/invoices/${old.id}`,
      document(app.local, [line({ pricePaise: 100000, hsnSac: '8443' })], { revision: old.revision, reason: 'Due date' }),
    );
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.equal(response.body.lines[0].rateBasis, '');
    assert.equal(response.body.total, old.total);
  });

  it('cannot edit an unsupported one, but can cancel it or credit it at the original tax', async () => {
    const old = await oldInvoice({ hsn_sac: '995411' });
    assert.match(old.editBlock, /UNSUPPORTED.*cancel it or make a credit note/s);
    const edit = await app.send('PUT', `/api/invoices/${old.id}`, document(app.local, [line()], { revision: old.revision, reason: 'x' }));
    assert.equal(edit.status, 409);

    const credit = await app.send('POST', '/api/credit-notes', {
      invoiceId: old.id,
      noteDate: TODAY,
      reason: 'Half returned',
      lines: [{ invoiceLineId: old.lines[0].id, qtyMilli: 500 }],
    });
    assert.equal(credit.status, 201, JSON.stringify(credit.body));
    assert.deepEqual([credit.body.taxable, credit.body.cgst, credit.body.sgst], [old.taxable / 2, old.cgst / 2, old.sgst / 2]);

    const another = await oldInvoice({ hsn_sac: '995411' });
    assert.equal((await app.send('POST', `/api/invoices/${another.id}/cancel`, { reason: 'Not supplied' })).status, 200);
  });

  const debit = (invoice, more = {}) =>
    app.send('POST', '/api/debit-notes', {
      invoiceId: invoice.id,
      noteDate: TODAY,
      reason: 'Price was too low; accountant confirmed the rate',
      lines: [{ invoiceLineId: invoice.lines[0].id, amountPaise: 1000 }],
      ...more,
    });

  it('makes a debit note on an unsupported one only after confirmation, at the original rate', async () => {
    const old = await oldInvoice({ hsn_sac: '995411' });
    const unconfirmed = await debit(old);
    assert.equal(unconfirmed.status, 400);
    assert.ok(unconfirmed.body.fields.originalTreatmentConfirmed);
    const confirmed = await debit(old, { originalTreatmentConfirmed: true });
    assert.equal(confirmed.status, 201, JSON.stringify(confirmed.body));
    assert.equal(confirmed.body.originalTreatmentConfirmed, true);
    assert.deepEqual([confirmed.body.cgst, confirmed.body.sgst], [90, 90]);
    const record = await (await bookOf(app)).get("SELECT * FROM rate_confirmations WHERE document = 'debit_note'");
    assert.equal(record.kind, 'original_treatment');
  });

  it('refuses a debit note where the tax follows the retail price', async () => {
    const old = await oldInvoice({ hsn_sac: '2402' });
    const response = await debit(old, { originalTreatmentConfirmed: true });
    assert.equal(response.status, 400);
    assert.match(response.body.message, /retail sale price/);
  });

  it('counts an untyped 0% line as before and says so in the summary', async () => {
    const before = (await app.send('GET', '/api/summary/2026-12')).body;
    assert.doesNotMatch(before.tables.find((table) => table.id === 'nil').help, /entered before/);
    await oldInvoice({ rate_bp: 0, supply_class: '' });
    const { body } = await app.send('GET', '/api/summary/2026-12');
    assert.match(body.tables.find((table) => table.id === 'nil').help, /1 of these lines have no 0% type/);
  });
});
