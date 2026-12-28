import { AppError } from '../errors.js';

/** A mistake in how the database layer was called. The message says what to change. */
export class DbUsageError extends Error {
  name = 'DbUsageError';
}

const BUSY = /SQLITE_(BUSY|LOCKED)/;

/** Too many changes at once. Thrown before anything is sent, so nothing was saved. */
export class BusyError extends AppError {
  constructor() {
    super(503, 'Many changes are being saved for this business. Nothing was saved. Try again in a few seconds.', {}, 5);
    this.kind = 'busy';
  }
}

/**
 * Give every driver's errors the same two fields: `code` (the SQLite code) and `kind`.
 * The original error object is kept, so its message and stack are not lost.
 */
export function normalizeError(error) {
  if (!(error instanceof Error) || error instanceof DbUsageError || error.kind === 'network') return error;
  const code = String(error.extendedCode ?? error.code ?? '');
  if (code && code !== error.code) Object.defineProperty(error, 'code', { value: code, writable: true, configurable: true });
  error.kind = code.startsWith('SQLITE_CONSTRAINT') ? 'constraint' : BUSY.test(code) ? 'busy' : code.startsWith('SQLITE') ? 'database' : 'other';
  return error;
}
