// Carries the account and the request through a create call, so that numbering can reserve
// each number in the journal before the document is committed, and repeats stay harmless.
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { conflict } from '../errors.js';

const context = new AsyncLocalStorage();

/** `ledger` is { journal, account } or null. `requestId` is made once per filled-in form. */
export const withRequest = ({ ledger = null, requestId = '', payload }, work) =>
  context.run({ ledger, requestId, hash: requestId ? createHash('sha256').update(JSON.stringify(payload)).digest('hex') : '' }, work);

export const currentRequest = () => context.getStore() ?? { ledger: null, requestId: '', hash: '' };

/** The document that this request already made, or null. Call inside the write transaction. */
export async function receiptFor(tx, document) {
  const { requestId, hash } = currentRequest();
  if (!requestId) return null;
  const receipt = await tx.get('SELECT document, document_id, payload_hash FROM request_receipts WHERE request_id = ?', [requestId]);
  if (!receipt) return null;
  if (receipt.document !== document || receipt.payload_hash !== hash) {
    throw conflict('This form was already saved with other details. Reload the page and check the list before you try again.');
  }
  return receipt.document_id;
}

export async function saveReceipt(tx, document, documentId) {
  const { requestId, hash } = currentRequest();
  if (!requestId) return;
  await tx.run('INSERT INTO request_receipts (request_id, document, document_id, payload_hash) VALUES (?, ?, ?, ?)', [requestId, document, documentId, hash]);
}
