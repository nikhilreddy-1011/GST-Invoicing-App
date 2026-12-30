import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createApp } from '../server/app.js';
import { silentLogger } from '../server/logger.js';
import { Mailer } from '../server/mailer.js';
import { Accounts } from '../server/accounts.js';
import { Store } from '../server/store.js';
import { createSms } from '../server/sms.js';
import { fakeFast2Sms } from './fakeFast2Sms.js';

export const TODAY = '2026-12-25';
export const OWNER = {
  fullName: 'Test Owner',
  email: 'owner@example.com',
  phone: '+919876543210',
  password: 'correct horse battery',
  confirmPassword: 'correct horse battery',
};
export const LOGIN = { login: OWNER.email, password: OWNER.password };

export const BUSINESS = {
  name: 'Test Traders',
  gstin: '27AAPFU0939F1ZV',
  address: '1 Main Road',
  city: 'Pune',
  pincode: '411001',
  phone: '',
  email: '',
  bankName: '',
  bankAccountName: '',
  bankAccount: '',
  bankIfsc: '',
  upiId: '',
  invoicePrefix: 'INV',
  creditNotePrefix: 'CRN',
  quotationPrefix: 'QTN',
  hsnDigits: 4,
  roundToRupee: true,
  paymentDays: 15,
  terms: '',
};

/** For a line whose rate the catalogue does not verify: the user's written reason. */
export const CONFIRMED = { confirmReason: 'Test data: rate confirmed by hand' };

export const line = (values = {}) => ({
  itemId: null,
  description: 'Paper',
  hsnSac: '4802',
  unit: 'NOS',
  qtyMilli: 1000,
  pricePaise: 10000,
  discountType: 'percent',
  discountValue: 0,
  rateBp: 1800,
  ...values,
});

export async function temporaryStore() {
  const dir = mkdtempSync(path.join(tmpdir(), 'gst-test-'));
  const store = await Store.open(dir);
  return {
    store,
    async cleanUp() {
      await store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/**
 * The answers the app needs before it saves a document: where the customer is and whether reverse
 * charge applies. Filled in for the ordinary case unless a test gives its own.
 */
function withSupplyAnswers(method, url, body) {
  if (!body || Buffer.isBuffer(body) || !['POST', 'PUT'].includes(method)) return body;
  if (/^\/api\/(invoices|quotations)(\/\d+)?$/.test(url)) return { reverseCharge: 'no', ...body };
  if (method === 'POST' && url === '/api/customers') return { supplyLocation: 'india', ...body };
  return body;
}

/** Start the real app on a free port with its own empty data folder. */
export async function startApp({
  today = TODAY,
  turso = null,
  dir = mkdtempSync(path.join(tmpdir(), 'gst-test-')),
  keepDir = false,
  recovery = null,
  fast2sms = fakeFast2Sms(),
  sms = createSms({ provider: 'fast2sms', apiKey: 'test-key', otpId: 'test-template' }, { fetch: fast2sms.fetch }),
  ...options
} = {}) {
  const clock = { today, now: () => Date.now() };
  const accounts = await Accounts.open(dir, { now: () => clock.now(), turso, recovery });
  const mails = [];
  const transport = { sendMail: async (message) => mails.push(message) };
  const mailer = new Mailer({ from: 'app@example.com', hosted: false }, { logger: silentLogger, transport });
  const app = createApp({ accounts, mailer, sms, logger: silentLogger, clock: () => clock.today, now: () => clock.now(), ...options });
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://localhost:${server.address().port}`;
  let cookie = '';

  const send = async (method, url, given, headers = {}) => {
    const body = withSupplyAnswers(method, url, given);
    const isFile = Buffer.isBuffer(body);
    const response = await fetch(base + url, {
      method,
      headers: {
        ...(cookie && { Cookie: cookie }),
        ...(body !== undefined && { 'Content-Type': isFile ? 'application/octet-stream' : 'application/json' }),
        ...headers,
      },
      body: body === undefined || isFile ? body : JSON.stringify(body),
    });
    const setCookie = response.headers.get('set-cookie');
    if (setCookie) [cookie] = setCookie.split(';');
    const bytes = Buffer.from(await response.arrayBuffer());
    const isJson = response.headers.get('content-type')?.includes('application/json');
    return { status: response.status, headers: response.headers, bytes, body: isJson ? JSON.parse(bytes.toString()) : null };
  };

  const lastCode = () => /^\d{6}$/m.exec(mails.at(-1).text)[0];
  const lastResetToken = () => /reset-password\?token=([\w-]+)/.exec(mails.at(-1).text)[1];

  const lastSmsCode = () => fast2sms.lastCode(fast2sms.requests.findLast((request) => request.action === 'send').body.mobile);
  /** The email code of a sign up, then the SMS code that it leads to. */
  const confirmSignUp = async (challenge, code, headers) => {
    const emailed = await send('POST', '/api/sign-up/confirm', { challenge, code });
    if (emailed.status !== 202) return emailed;
    return send('POST', '/api/sign-up/phone', { challenge: emailed.body.challenge, code: fast2sms.lastCode(fast2sms.requests.at(-1).body.mobile) }, headers);
  };

  return {
    fast2sms,
    lastSmsCode,
    confirmSignUp,
    accounts,
    clock,
    mails,
    lastCode,
    lastResetToken,
    /** Both steps of signing in: the password, then the code from the email. */
    async login(credentials, headers) {
      const started = await send('POST', '/api/login', credentials);
      if (started.status !== 202) return started;
      return send('POST', '/api/login/verify', { challenge: started.body.challenge, code: lastCode() }, headers);
    },
    /** Sign up and type in the codes from the email and the SMS. */
    async signUp(person) {
      const started = await send('POST', '/api/sign-up', person);
      if (started.status !== 202) throw new Error(started.body.message);
      return confirmSignUp(started.body.challenge, lastCode());
    },
    send,
    signOutLocally: () => {
      cookie = '';
    },
    async stop() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await accounts.close();
      if (!keepDir) rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** An app that is signed in, with a business in Maharashtra and three customers. */
export async function startReadyApp(business = {}, options = {}) {
  const app = await startApp(options);
  await app.signUp(OWNER);
  const saved = await app.send('PUT', '/api/business', { ...BUSINESS, ...business });
  if (saved.status !== 200) throw new Error(saved.body.message);
  const add = async (customer) => {
    const response = await app.send('POST', '/api/customers', customer);
    if (response.status !== 201) throw new Error(response.body.message);
    return response.body;
  };
  const { gstinCheckCharacter } = await import('../shared/gst.js');
  const gstin = (start) => start + gstinCheckCharacter(start);
  const local = await add({ name: 'Local Ltd', gstin: gstin('27ZZLOC0001A1Z'), stateCode: '27', address: 'Pune' });
  const distant = await add({ name: 'Karnataka Ltd', gstin: gstin('29ZZKAR0001A1Z'), stateCode: '29', address: 'Bengaluru' });
  const consumer = await add({ name: 'Kerala Person', stateCode: '32', address: 'Kochi' });

  const invoice = (customer, lines, date = TODAY) =>
    app.send('POST', '/api/invoices', {
      customerId: customer.id,
      invoiceDate: date,
      dueDate: date,
      placeOfSupply: customer.stateCode,
      lines,
    });
  return { ...app, local, distant, consumer, invoice };
}
