// Checks an installed copy from the outside, the way a new owner uses it: npm run smoke
//
// It starts the app on a free port with an empty folder of its own, signs up twice (Empty Book and
// Sample Business), makes an invoice, its PDF, the month's summary, a backup and a restore. Your
// data folder and your .env file are not read, and nothing is sent.
//
//   node scripts/smoke-test.js --docker    checks the copy that `docker compose up -d` started,
//                                          so only on a computer without real accounts in it
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { version } = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const docker = process.argv.includes('--docker');
const PASSWORD = 'smoke test pass phrase';
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let checks = 0;
function check(what, ok, detail = '') {
  if (!ok) throw new Error(`${what}${detail === '' ? '' : `: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}`);
  checks += 1;
  console.log(`  ok  ${what}`);
}

/** The app as a process of its own, with none of this computer's settings. */
function startLocal(dir) {
  const settings = /^(PORT|LISTEN_HOST|DATA_DIR|SAMPLE_DIR|NODE_ENV|NODE_OPTIONS|NODE_TEST|APP_URL|TRUST_PROXY|PROXY_|ALLOW_SIGN_UP|NEW_ACCOUNTS_|LOG_CLIENT_IP|MAIL_|RESEND_|SMTP_|SMS_|FAST2SMS_|DB_DRIVER|TURSO_|RECOVERY_|ADMIN_)/;
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !settings.test(name)));
  const child = spawn(process.execPath, ['server/index.js'], { cwd: ROOT, env: { ...env, PORT: '0', DATA_DIR: path.join(dir, 'data') }, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', (text) => (log += text));
  const ended = new Promise((resolve) => child.once('exit', resolve));
  return {
    log: () => log,
    async address() {
      for (let tries = 0; tries < 100; tries += 1) {
        const found = /is running at (http:\/\/localhost:\d+)/.exec(log);
        if (found) return found[1];
        if (child.exitCode !== null) break;
        await pause(200);
      }
      throw new Error(`The app did not start:\n${log}`);
    },
    async stop() {
      child.kill();
      await ended;
    },
  };
}

const dockerApp = () => ({
  log: () => execFileSync('docker', ['compose', 'logs', '--no-log-prefix', 'app'], { cwd: ROOT, encoding: 'utf8' }),
  address: async () => `http://localhost:${process.env.PORT || 3000}`,
  stop: async () => {},
});

function browser(base) {
  let cookie = '';
  return async (method, url, body, headers = {}) => {
    const isFile = Buffer.isBuffer(body);
    const response = await fetch(base + url, {
      method,
      headers: { ...(cookie && { Cookie: cookie }), ...(body !== undefined && { 'Content-Type': isFile ? 'application/octet-stream' : 'application/json' }), ...headers },
      body: body === undefined || isFile ? body : JSON.stringify(body),
    });
    const set = response.headers.get('set-cookie');
    if (set) [cookie] = set.split(';');
    const bytes = Buffer.from(await response.arrayBuffer());
    const json = response.headers.get('content-type')?.includes('application/json') ? JSON.parse(bytes.toString()) : null;
    return { status: response.status, type: response.headers.get('content-type') ?? '', bytes, json };
  };
}

async function run(app) {
  const base = await app.address();
  console.log(`Checking ${base}`);
  let health;
  for (let tries = 0; tries < 60 && !health; tries += 1) {
    health = await fetch(`${base}/api/health`).then((response) => response.json()).catch(() => null);
    if (!health) await pause(1000);
  }
  check('the app answers with its version', health?.status === 'ok' && health.version === version, health ?? 'no answer');
  const page = await (await fetch(base)).text();
  const asset = /src="(\/assets\/[^"]+\.js)"/.exec(page)?.[1];
  check('the screens are built and served', asset && (await fetch(base + asset)).ok);
  check('a page of its own address opens', (await fetch(`${base}/invoices`)).ok);

  /** The newest code for an address. Codes appear only where the app runs, because no email is set up. */
  const codeFor = async (email, after = '') => {
    for (let tries = 0; tries < 50; tries += 1) {
      const code = [...app.log().matchAll(new RegExp(`The code for ${email.replaceAll('.', '\\.')} is (\\d{6})`, 'g'))].at(-1)?.[1];
      if (code && code !== after) return code;
      await pause(200);
    }
    throw new Error(`No code for ${email} appeared in the log`);
  };
  const unique = Date.now().toString().slice(-8);
  const signUp = async (name, digit, loadSample) => {
    const send = browser(base);
    const email = `smoke-${name}-${unique}@example.com`;
    const session = (await send('GET', '/api/session')).json;
    check(`${name}: sign up is open, without an SMS step`, session.allowSignUp && !session.phoneStep, session);
    const person = { fullName: 'Smoke Test', email, phone: `9${digit}${unique}`, password: PASSWORD, confirmPassword: PASSWORD };
    const started = await send('POST', '/api/sign-up', loadSample === undefined ? person : { ...person, loadSample });
    check(`${name}: a code is made`, started.status === 202, started.json);
    const code = await codeFor(email);
    const wrong = await send('POST', '/api/sign-up/confirm', { challenge: started.json.challenge, code: code === '111111' ? '222222' : '111111' });
    check(`${name}: a wrong code is refused`, wrong.status === 400, wrong.json);
    const done = await send('POST', '/api/sign-up/confirm', { challenge: started.json.challenge, code });
    check(`${name}: the account is made and shows its recovery code`, done.status === 201 && /^(\w{5}-){3}\w{5}$/.test(done.json.recoveryCode), done.status);
    return { send, email, code, recoveryCode: done.json.recoveryCode, sample: done.json.sample };
  };

  const empty = await signUp('empty', 1);
  const { send } = empty;
  const { today, business: none, sample: notSample } = (await send('GET', '/api/business')).json;
  check('empty: the book is empty', none === null && notSample === false && (await send('GET', '/api/invoices')).json.count === 0);
  const session = (await send('GET', '/api/session')).json;
  check('empty: the email is verified and the phone number is not', session.emailVerified && !session.phoneVerified, session);
  const business = {
    name: 'Smoke Test Traders', gstin: '27AAPFU0939F1ZV', address: '1 Main Road', city: 'Pune', pincode: '411001', phone: '', email: '', bankName: '', bankAccountName: '',
    bankAccount: '', bankIfsc: '', upiId: '', invoicePrefix: 'INV', creditNotePrefix: 'CRN', quotationPrefix: 'QTN', hsnDigits: 4, roundToRupee: true, paymentDays: 15, terms: '',
  };
  check('empty: business details are saved', (await send('PUT', '/api/business', business)).status === 200);
  const customer = await send('POST', '/api/customers', { name: 'First Customer', stateCode: '29', address: 'Bengaluru', supplyLocation: 'india' });
  check('empty: a customer is saved', customer.status === 201, customer.json);
  const item = await send('POST', '/api/items', { name: 'Website', kind: 'service', hsnSac: '998314', unit: 'NA', pricePaise: 1000000, rateBp: 1800 });
  check('empty: an item is saved', item.status === 201, item.json);
  const line = { itemId: item.json.id, description: 'Website', hsnSac: '998314', unit: 'NA', qtyMilli: 1000, pricePaise: 1000000, discountType: 'percent', discountValue: 0, rateBp: 1800 };
  const invoice = await send('POST', '/api/invoices', {
    customerId: customer.json.id, invoiceDate: today, dueDate: today, placeOfSupply: '29', reverseCharge: 'no', lines: [line],
  });
  check('empty: an invoice to another state has 18% IGST', invoice.status === 201 && invoice.json.igst === 180000 && invoice.json.cgst === 0 && invoice.json.total === 1180000, invoice.json);
  const pdf = await send('GET', `/api/invoices/${invoice.json.id}/pdf`);
  check('empty: its PDF opens', pdf.type.includes('application/pdf') && pdf.bytes.subarray(0, 5).toString() === '%PDF-' && pdf.bytes.length > 10_000);
  const summary = await send('GET', `/api/summary/${today.slice(0, 7)}`);
  check('empty: the GST summary adds up', summary.json?.reconciled === true && summary.json.totals.net.igst === 180000, summary.json?.totals);
  check('empty: the summary downloads as CSV', (await send('GET', `/api/summary/${today.slice(0, 7)}/csv`)).type.includes('text/csv'));
  const backup = await send('GET', '/api/backup');
  check('empty: a backup downloads', backup.bytes.subarray(0, 15).toString() === 'SQLite format 3');
  await send('POST', '/api/customers', { name: 'Added after the backup', stateCode: '27', address: '', supplyLocation: 'india' });
  const restored = await send('POST', '/api/restore', backup.bytes);
  check('empty: the backup is restored', restored.status === 204, restored.json);
  const after = [(await send('GET', '/api/customers')).json.length, (await send('GET', '/api/invoices')).json.count];
  check('empty: the records are those of the backup', after[0] === 1 && after[1] === 1, after);

  await send('POST', '/api/logout');
  check('empty: signing out ends the session', (await send('GET', '/api/invoices')).status === 401);
  const first = await send('POST', '/api/login', { login: empty.email, password: PASSWORD });
  check('empty: signing in needs a code as well', first.status === 202 && first.json.step === 'code', first.json);
  const verified = await send('POST', '/api/login/verify', { challenge: first.json.challenge, code: await codeFor(empty.email, empty.code) });
  check('empty: the code signs in', verified.status === 200, verified.json);

  const sample = await signUp('sample', 2, true);
  check('sample: the records are added', sample.sample === 'added', sample.sample);
  const view = (await sample.send('GET', '/api/business')).json;
  check('sample: the book says that it is a sample', view.sample === true, view.sample);
  const [year, month] = today.split('-').map(Number);
  const lastMonth = new Date(Date.UTC(year, month - 2, 1)).toISOString().slice(0, 7);
  const full = (await sample.send('GET', `/api/summary/${lastMonth}`)).json;
  check('sample: last month has at least 20 invoices and adds up', full.totals.invoices.count >= 20 && full.reconciled === true, full.totals);
  check('sample: the other account does not see them', (await send('GET', '/api/invoices')).json.count === 1);
  const again = await sample.send('POST', '/api/sample');
  check('sample: it cannot be added twice', again.status === 409, again.json);

  const log = app.log();
  check('the log shows no password or recovery code', ![PASSWORD, empty.recoveryCode, sample.recoveryCode].some((secret) => log.includes(secret)));
  check('the log shows no error', !/"level":"error"/.test(log), log.split('\n').find((entry) => entry.includes('"level":"error"')) ?? '');
}

const dir = mkdtempSync(path.join(tmpdir(), 'gst-smoke-'));
const app = docker ? dockerApp() : startLocal(dir);
try {
  await run(app);
  console.log(`\nAll ${checks} checks passed (version ${version}, Node.js ${process.version}, ${docker ? 'Docker' : process.platform}).`);
} catch (error) {
  console.error(`\nFAILED: ${error.message}`);
  process.exitCode = 1;
} finally {
  await app.stop();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
