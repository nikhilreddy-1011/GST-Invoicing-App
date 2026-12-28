/**
 * An error from the server. `fields` holds one message for each form field that needs
 * attention. `retryAfterSeconds` is set while a login is locked.
 */
export class ApiError extends Error {
  constructor(status, message, fields = {}, retryAfterSeconds = 0) {
    super(message);
    this.status = status;
    this.fields = fields;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/** Fired when the session has ended, so the app can show the sign-in screen. */
export const SIGNED_OUT = 'signed-out';

async function request(method, path, { json, file } = {}) {
  const options = { method, headers: {} };
  if (json !== undefined) {
    options.headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(json);
  } else if (file) {
    options.headers['Content-Type'] = 'application/octet-stream';
    options.body = file;
  }

  let response;
  try {
    response = await fetch(`/api${path}`, options);
  } catch {
    throw new ApiError(0, 'The app cannot reach its server. Check that it is running, then try again.');
  }
  if (response.status === 204) return null;
  const body = await response.json().catch(() => null);
  if (response.ok) return body;
  // Before signing in, 401 means a wrong password. Afterwards it means that the session has ended.
  if (response.status === 401 && !['/login', '/recover'].includes(path)) window.dispatchEvent(new Event(SIGNED_OUT));
  throw new ApiError(response.status, body?.message ?? 'The server sent an answer the app could not read.', body?.fields, body?.retryAfterSeconds);
}

export const api = {
  get: (path) => request('GET', path),
  post: (path, json = {}) => request('POST', path, { json }),
  put: (path, json) => request('PUT', path, { json }),
  remove: (path, json) => request('DELETE', path, { json }),
  upload: (method, path, file) => request(method, path, { file }),
};

/** Build "?a=1&b=2", leaving out empty values. */
export function query(params) {
  const filled = Object.entries(params).filter(([, value]) => value !== '' && value !== undefined && value !== null);
  return filled.length ? `?${new URLSearchParams(filled)}` : '';
}
