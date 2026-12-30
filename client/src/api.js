/**
 * An error from the server. `fields` holds one message for each form field that needs
 * attention. `retryAfterSeconds` is set while a login is locked.
 */
export class ApiError extends Error {
  constructor(status, message, fields = {}, retryAfterSeconds = 0, numbering = null) {
    super(message);
    this.status = status;
    this.fields = fields;
    this.retryAfterSeconds = retryAfterSeconds;
    // Set when a restore needs the last issued numbers.
    this.numbering = numbering;
    // True when the host answered because the app itself is not running yet.
    this.starting = false;
  }
}

/** Fired when the session has ended, so the app can show the sign-in screen. */
export const SIGNED_OUT = 'signed-out';

/** Fired when all records of the book were replaced or filled in at once. */
export const BOOK_CHANGED = 'book-changed';

/** One key for one filled-in form. Sending it again cannot create a second document. */
export const requestKey = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('');

const BUSY_RETRIES = 3;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A free host stops the server when nobody uses it. The first visitor then waits about a minute. */
const STARTING_FOR_MS = 120_000;
const STARTING_AGAIN_MS = 3000;
/** What the host answers while the server starts. The app itself always answers in JSON. */
const HOST_ERRORS = [502, 503, 504];

/**
 * A create request with a key is sent again by itself when the server says it was too busy to
 * save anything. The key stays the same, so it can never be saved twice.
 */
async function request(method, path, options = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await send(method, path, options);
    } catch (error) {
      const busy = error.status === 503 && error.retryAfterSeconds > 0;
      if (!options.key || !busy || attempt >= BUSY_RETRIES) throw error;
      // Not all at the same moment as everyone else who was refused.
      await pause(error.retryAfterSeconds * 1000 * (0.5 + Math.random()));
    }
  }
}

async function send(method, path, { json, file, key, headers } = {}) {
  const options = { method, headers: { ...headers } };
  if (key) options.headers['X-Request-Key'] = key;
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
  if (!body && HOST_ERRORS.includes(response.status)) {
    const starting = new ApiError(response.status, 'The server is starting. This can take a minute. Then try again.');
    starting.starting = true;
    throw starting;
  }
  throw new ApiError(response.status, body?.message ?? 'The server sent an answer the app could not read.', body?.fields, body?.retryAfterSeconds, body?.numbering);
}

/**
 * Read something, and wait for a server that is still starting. Only for reading: a save is never
 * sent again by itself, because its first try may have arrived. `onStarting` is told once.
 */
export async function getWhenReady(path, onStarting) {
  const giveUpAt = Date.now() + STARTING_FOR_MS;
  for (;;) {
    try {
      return await request('GET', path);
    } catch (error) {
      if (!error.starting || Date.now() > giveUpAt) throw error;
      onStarting();
      await pause(STARTING_AGAIN_MS);
    }
  }
}

export const api = {
  get: (path) => request('GET', path),
  post: (path, json = {}, key) => request('POST', path, { json, key }),
  put: (path, json) => request('PUT', path, { json }),
  remove: (path, json) => request('DELETE', path, { json }),
  upload: (method, path, file, headers) => request(method, path, { file, headers }),
};

/** Build "?a=1&b=2", leaving out empty values. */
export function query(params) {
  const filled = Object.entries(params).filter(([, value]) => value !== '' && value !== undefined && value !== null);
  return filled.length ? `?${new URLSearchParams(filled)}` : '';
}
