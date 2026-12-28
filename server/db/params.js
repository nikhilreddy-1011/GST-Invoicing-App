import { DbUsageError } from './errors.js';

// Text, quoted names and comments can hold @ or : that are not parameters, so they are matched first and skipped.
const TOKEN = /'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|--[^\n]*|\/\*[\s\S]*?\*\/|[@:$]([A-Za-z_]\w*)/g;

export function namedParameters(sql) {
  const names = new Set();
  for (const match of sql.matchAll(TOKEN)) if (match[1]) names.add(match[1]);
  return [...names];
}

function check(value, label) {
  if (value === undefined) throw new DbUsageError(`Parameter ${label} is undefined. Pass null for an empty value.`);
  const allowed = value === null || ['string', 'number', 'bigint'].includes(typeof value) || Buffer.isBuffer(value);
  if (!allowed) throw new DbUsageError(`Parameter ${label} has a type the database cannot store (${typeof value}).`);
  return value;
}

/**
 * Turn what the caller passed into what a driver takes: a list for `?`, or an object for
 * named parameters. Names the statement does not use are left out. A missing name is an error.
 * Values are always sent separately from the SQL text, never pasted into it.
 */
export function prepareArguments(sql, params) {
  if (params === undefined) params = [];
  if (Array.isArray(params)) return params.map((value, index) => check(value, index + 1));
  if (params === null || typeof params !== 'object' || Buffer.isBuffer(params)) {
    throw new DbUsageError('Pass parameters as a list or as an object of named values.');
  }
  const picked = {};
  for (const name of namedParameters(sql)) {
    if (!Object.hasOwn(params, name)) throw new DbUsageError(`Parameter ${name} is missing.`);
    picked[name] = check(params[name], name);
  }
  return picked;
}
