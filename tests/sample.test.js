// The sample business: it goes into an empty book once, and is always recognisable as a sample.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { addSample, hasSample, isUnused } from '../server/services/sample.js';
import { gstinProblem } from '../shared/gst.js';
import { isSampleSupplier, SAMPLE_GSTIN } from '../shared/sample.js';
import { BUSINESS, line, OWNER, startApp, temporaryStore, TODAY } from './helpers.js';

describe('The sample business', () => {
  it('is added to an empty book, once, and stays marked after the details change', async () => {
    const { store, cleanUp } = await temporaryStore();
    try {
      assert.deepEqual([await isUnused(store.db), await hasSample(store.db)], [true, false]);
      await addSample(store.db, TODAY);
      assert.deepEqual([await isUnused(store.db), await hasSample(store.db)], [false, true]);
      await assert.rejects(addSample(store.db, TODAY), { status: 409 });
    } finally {
      await cleanUp();
    }
  });

  it('uses a GSTIN with a valid form, so that the screens work, and marks every document made with it', async () => {
    assert.equal(gstinProblem(SAMPLE_GSTIN), null);
    assert.deepEqual([isSampleSupplier({ gstin: SAMPLE_GSTIN }), isSampleSupplier({ gstin: BUSINESS.gstin }), isSampleSupplier(null)], [true, false, false]);
    const app = await startApp();
    try {
      await app.signUp({ ...OWNER, loadSample: true });
      const { rows } = (await app.send('GET', '/api/invoices')).body;
      const sample = (await app.send('GET', `/api/invoices/${rows[0].id}`)).body;
      assert.ok(isSampleSupplier(sample.supplier));
      assert.equal((await app.send('GET', `/api/invoices/${sample.id}/pdf`)).status, 200);

      // An invoice that the owner makes later with real details is not called a sample.
      await app.send('PUT', '/api/business', BUSINESS);
      const own = await app.send('POST', '/api/invoices', {
        customerId: sample.customerId,
        invoiceDate: TODAY,
        dueDate: TODAY,
        placeOfSupply: '27',
        lines: [line()],
      });
      assert.equal(own.status, 201, own.body?.message);
      assert.equal(isSampleSupplier(own.body.supplier), false);
    } finally {
      await app.stop();
    }
  });

  it('is the same through the Turso client, also after a broken connection or a lost answer', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'gst-sample-turso-'));
    try {
      const child = fileURLToPath(new URL('./sample-child.js', import.meta.url));
      const run = spawnSync(process.execPath, [child, pathToFileURL(path.join(dir, 'book.db')).href, TODAY], { encoding: 'utf8' });
      assert.equal(run.status, 0, run.stderr);
      const result = JSON.parse(run.stdout);
      assert.deepEqual(
        [result.kind, result.broken, result.unusedAfterBroken, result.lostAnswer, result.again, result.hasSample],
        ['turso', 'network', true, 'added', 409, true],
      );
      assert.deepEqual(result.counts, result.localCounts);
      assert.deepEqual(result.month, result.localMonth);
      assert.ok(result.month.invoices.count >= 20);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
