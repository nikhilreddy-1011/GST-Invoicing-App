/**
 * An error the user can act on. `fields` maps a form field to its own message,
 * for example { 'lines.0.qtyMilli': 'Enter a quantity.' }. `retryAfterSeconds` tells
 * the screen how long a lock still lasts.
 */
export class AppError extends Error {
  constructor(status, message, fields = {}, retryAfterSeconds = undefined) {
    super(message);
    this.status = status;
    this.fields = fields;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export const notFound = (what) => new AppError(404, `${what} was not found.`);
export const invalid = (message, fields) => new AppError(400, message, fields);
export const conflict = (message, fields) => new AppError(409, message, fields);

/** Reject one form field. */
export const invalidField = (field, message) => new AppError(400, message, { [field]: message });
