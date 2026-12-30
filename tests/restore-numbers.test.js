// A restored backup must never lead to a number being given to two documents.
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { registerSlot } from '../server/books/register.js';
import { BUSINESS, line, OWNER, startApp, startReadyApp } from './helpers.js';
import { database, fakeCloud } from './pool-helpers.js';

const numberOf = async (app, date) => {
  const response = await app.invoice(app.local, [line()], date);
  assert.equal(response.status, 201, response.body?.message);
  return response.body.number;
};
const backupOf = async (app) => (await app.send('GET', '/api/backup')).bytes;
const restore = (app, bytes, issued) => app.send('POST', '/api/restore', bytes, issued ? { 'X-Issued-Numbers': JSON.stringify(issued) } : {});
/** Answers for every series the server asked about. */
const answers = (response, last) => response.body.numbering.map(({ document, fy, minimum }) => ({ document, fy, last: last(document, fy, minimum) }));

const apps = [];
const start = async (options) => {
  const app = await startReadyApp({}, options);
  apps.push(app);
  return app;
};
afterEach(async () => {
  while (apps.length) await apps.pop().stop();
});

describe('Numbers after a restore', () => {
  it('goes on from the highest number given out, however often an old backup is restored', async () => {
    const app = await start();
    await numberOf(app);
    const old = await backupOf(app);
    await numberOf(app);
    await numberOf(app);
    assert.equal((await restore(app, old)).status, 204);
    assert.equal(await numberOf(app), 'INV/26-27/0004');
    assert.equal((await restore(app, old)).status, 204);
    assert.equal(await numberOf(app), 'INV/26-27/0005');
  });

  it('keeps each financial year apart', async () => {
    const app = await start();
    await numberOf(app, '2026-03-20');
    await numberOf(app);
    const old = await backupOf(app);
    await numberOf(app, '2026-03-21');
    await numberOf(app);
    await numberOf(app);
    assert.equal((await restore(app, old)).status, 204);
    assert.equal(await numberOf(app, '2026-03-22'), 'INV/25-26/0003');
    assert.equal(await numberOf(app), 'INV/26-27/0004');
  });

  it('gives different numbers to invoices made at the same moment afterwards', async () => {
    const app = await start();
    const old = await backupOf(app);
    await numberOf(app);
    assert.equal((await restore(app, old)).status, 204);
    const numbers = await Promise.all(Array.from({ length: 10 }, () => numberOf(app)));
    assert.deepEqual(
      numbers.sort(),
      Array.from({ length: 10 }, (_, i) => `INV/26-27/${String(i + 2).padStart(4, '0')}`),
    );
  });

  it('restores nothing on a new account until the last numbers are given', async () => {
    const first = await start();
    await numberOf(first);
    const bytes = await backupOf(first);
    // Numbers 0002 and 0003 go to customers after the backup, and then this computer is lost.
    await numberOf(first);
    await numberOf(first);

    const fresh = await startApp();
    apps.push(fresh);
    await fresh.signUp(OWNER);
    const asked = await restore(fresh, bytes);
    assert.equal(asked.status, 409);
    assert.match(asked.body.message, /Nothing was restored/);
    assert.ok(asked.body.numbering.some((row) => row.document === 'invoice' && row.fy === '26-27' && row.minimum === 1));
    assert.ok(asked.body.numbering.some((row) => row.document === 'credit_note' && row.fy === '25-26'));
    assert.equal((await fresh.send('GET', '/api/invoices')).body.count, 0, 'nothing changed');

    assert.equal((await restore(fresh, bytes, [{ document: 'invoice', fy: '26-27', last: 3 }])).status, 409, 'every series is needed');
    const tooLow = await restore(fresh, bytes, answers(asked, () => 0));
    assert.match(tooLow.body.message, /Enter 1 or higher/);
    assert.equal((await fresh.send('GET', '/api/invoices')).body.count, 0);

    const given = answers(asked, (document, fy, minimum) => (document === 'invoice' && fy === '26-27' ? 3 : minimum));
    assert.equal((await restore(fresh, bytes, given)).status, 204);
    const next = await fresh.send('POST', '/api/invoices', {
      customerId: first.local.id,
      invoiceDate: '2026-12-25',
      dueDate: '2026-12-25',
      placeOfSupply: '27',
      lines: [line()],
    });
    assert.equal(next.body.number, 'INV/26-27/0004', next.body.message);
  });

  it('does not reuse a credit note number either', async () => {
    const app = await start();
    const { body: invoice } = await app.invoice(app.local, [line({ quantityMilli: 5000 })]);
    const credit = () =>
      app.send('POST', '/api/credit-notes', {
        invoiceId: invoice.id,
        noteDate: '2026-12-25',
        reason: 'Returned',
        lines: [{ invoiceLineId: invoice.lines[0].id, qtyMilli: 1000 }],
      });
    const old = await backupOf(app);
    assert.equal((await credit()).body.number, 'CRN/26-27/0001');
    assert.equal((await restore(app, old)).status, 204);
    assert.equal((await credit()).body.number, 'CRN/26-27/0002');
  });

  it('refuses answers that are not numbers', async () => {
    const app = await start();
    const bytes = await backupOf(app);
    for (const header of ['not json', '{}', '[{"document":"invoice","fy":"26-27","last":-1}]']) {
      assert.equal((await app.send('POST', '/api/restore', bytes, { 'X-Issued-Numbers': header })).status, 400, header);
    }
  });
});

describe('Numbers after a restore in the cloud', () => {
  let cloud;
  const startCloud = async () => {
    cloud = fakeCloud();
    const app = await startApp({ turso: cloud.settings() });
    apps.push(app);
    for (let n = 1; n <= 4; n += 1) await registerSlot(app.accounts.pool, cloud.connect, database('central').url, { name: `book-${n}`, ...database(`book-${n}`) });
    return app;
  };
  const invoiceFor = async (app, customerId) =>
    app.send('POST', '/api/invoices', { customerId, invoiceDate: '2026-12-25', dueDate: '2026-12-25', placeOfSupply: '27', lines: [line()] });
  const ready = async (app, person) => {
    app.signOutLocally();
    assert.equal((await app.signUp(person)).status, 201);
    assert.equal((await app.send('PUT', '/api/business', BUSINESS)).status, 200);
    return (await app.send('POST', '/api/customers', { name: `Customer of ${person.fullName}`, stateCode: '27', address: 'Pune' })).body.id;
  };
  const other = { ...OWNER, fullName: 'Other Owner', email: 'other@example.com', phone: '+919812345678' };

  it('does not reuse a number after an older backup is restored', async () => {
    const app = await startCloud();
    const customer = await ready(app, OWNER);
    await invoiceFor(app, customer);
    const old = await backupOf(app);
    await invoiceFor(app, customer);
    assert.equal((await restore(app, old)).status, 204);
    assert.equal((await invoiceFor(app, customer)).body.number, 'INV/26-27/0003');
  });

  it('asks before another account takes a backup, and leaves the first account alone', async () => {
    const app = await startCloud();
    const customer = await ready(app, OWNER);
    await invoiceFor(app, customer);
    const bytes = await backupOf(app);
    await ready(app, other);

    const asked = await restore(app, bytes);
    assert.equal(asked.status, 409);
    assert.equal((await app.send('GET', '/api/invoices')).body.count, 0);
    assert.equal((await restore(app, bytes, answers(asked, (_document, _fy, minimum) => minimum))).status, 204);
    assert.equal((await app.send('GET', '/api/invoices')).body.count, 1);

    app.signOutLocally();
    assert.equal((await app.login({ login: OWNER.email, password: OWNER.password })).status, 200);
    assert.equal((await app.send('GET', '/api/invoices')).body.count, 1);
  });
});
