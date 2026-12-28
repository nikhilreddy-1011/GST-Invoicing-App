// Run by pool.test.js: the pool check through @libsql/client on local files.
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runPoolCheck } from '../scripts/turso-pool-checks.js';
import { TursoDatabase } from '../server/db/turso.js';
import { database, refusal } from './pool-helpers.js';

const [dir] = process.argv.slice(2);
const connect = ({ url, authToken }) => {
  const name = new URL(url).hostname.replace('.test', '');
  if (authToken !== `token-of-${name}`) throw refusal();
  return TursoDatabase.open({ url: pathToFileURL(path.join(dir, `${name}.db`)).href });
};

const books = [database('book-1'), database('book-2')];
const outcome = await runPoolCheck({ connect, central: database('central'), books, dir, log: console.log });
process.exitCode = outcome.results?.every((result) => result.ok) ? 0 : 1;
