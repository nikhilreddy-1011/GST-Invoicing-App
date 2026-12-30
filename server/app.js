import compression from 'compression';
import express from 'express';
import helmet from 'helmet';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import { createWriteStream, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import path from 'node:path';
import { ROOT, VERSION } from './config.js';
import { AppError, conflict, invalid, notFound } from './errors.js';
import { AttemptLimiter } from './accounts.js';
import { sessionUserId } from './auth.js';
import { noSms } from './sms.js';
import { scrub } from './books/secrets.js';
import { withRequest } from './recovery/numbering.js';
import { addAccountRoutes, addPublicRoutes } from './routes/access.js';
import * as v from './validation.js';
import * as customers from './services/customers.js';
import * as items from './services/items.js';
import * as invoices from './services/invoices.js';
import * as creditNotes from './services/creditNotes.js';
import * as payments from './services/payments.js';
import * as businessService from './services/business.js';
import { nextInvoiceNumber, setFirstInvoiceNumber } from './services/numbering.js';
import { monthlySummary, summaryToCsv, summaryToJson } from './services/summary.js';
import { getDashboard } from './services/dashboard.js';
import * as quotations from './services/quotations.js';
import * as reports from './services/reports.js';
import { listActivity, record } from './services/activity.js';
import { addSample, hasSample } from './services/sample.js';
import { setLock } from './services/periodLock.js';
import { csvFile, tableToCsv } from './services/tables.js';
import { creditNotePdf, invoicePdf, quotationPdf, debitNotePdf, receiptPdf } from './services/pdf.js';
import QRCode from 'qrcode';
import { COPY_LABELS, invoiceMessage, upiLink } from '../shared/documents.js';
import * as debitNotes from './services/debitNotes.js';
import { documentImages } from './services/documentParts.js';
import { todayInIndia } from '../shared/dates.js';

const CLIENT_DIR = path.join(ROOT, 'client', 'dist');
const MAX_LOGO = '1mb';
const MAX_BACKUP_BYTES = 200 * 1024 * 1024;

const DAY_MS = 24 * 60 * 60 * 1000;
const backupLog = (book) => path.join(book.dataDir, 'last-backup.txt');

/** `clock` gives today's date and `now` the time in milliseconds. Tests replace them. */
export function createApp({
  accounts,
  mailer,
  logger,
  trustProxy = false,
  allowSignUp = true,
  clock = todayInIndia,
  now = Date.now,
  appUrl = 'http://localhost:3000',
  logClientIp = false,
  sms = noSms,
  smsDailyLimit = 100,
  proxySecret = null,
  // False when no SMS service is set up, see config.js. The number is then kept as unverified.
  requirePhone = true,
  newAccountLimits,
}) {
  const app = express();
  const invoiceEmails = new AttemptLimiter(accounts.db, { max: 50, lockMs: DAY_MS, now });

  // The number of proxies to believe. `true`, as tests and older callers pass it, means one.
  if (trustProxy) app.set('trust proxy', Number(trustProxy));
  // The pages can be on another host that passes /api on to this server, such as Vercel.
  const appOrigin = new URL(appUrl).origin;
  // Our own front end proves itself with a shared secret. Only then is the first address in
  // X-Forwarded-For believed, so that people behind it get separate limits.
  if (proxySecret) app.use(trustFrontEnd(proxySecret));
  app.use(
    helmet({
      contentSecurityPolicy: {
        useDefaults: true,
        directives: { 'img-src': ["'self'", 'data:', 'blob:'], 'style-src': ["'self'"], 'upgrade-insecure-requests': null },
      },
      // The app also runs on plain http://localhost, where this header would lock the user out.
      strictTransportSecurity: Boolean(trustProxy),
    }),
  );
  app.use(compression());
  app.use(logRequests(logger, logClientIp));
  app.use('/api', (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next(isForeignOrigin(req, appOrigin) ? new AppError(403, 'This request came from another website and was refused.') : undefined);
  });
  app.use('/api', express.json({ limit: '1mb' }));

  // Routes that work without signing in.
  app.get('/api/health', async (req, res) => {
    await accounts.db.get('SELECT 1');
    res.json({ status: 'ok', version: VERSION });
  });
  const context = { accounts, mailer, logger, allowSignUp, clock, now, appUrl, sms, smsDailyLimit, requirePhone, newAccountLimits };
  const access = addPublicRoutes(app, context);

  // Everything below needs a signed-in user.
  app.use('/api', async (req, res, next) => {
    req.user = await accounts.user(await sessionUserId(accounts.db, req));
    next(req.user ? undefined : new AppError(401, 'Sign in to continue.'));
  });
  addAccountRoutes(app, context, access);

  // And everything below here needs a confirmed email, and works only on that user's own book.
  app.use('/api', async (req, res, next) => {
    if (!req.user.emailVerified) return next(new AppError(403, 'Confirm your email address first.'));
    if (!req.user.fullName) return next(new AppError(403, 'Add your name first.'));
    req.book = await accounts.book(req.user.id);
    return next();
  });
  app.param('id', (req, res, next, value) => {
    const id = v.idSchema.safeParse(value);
    if (!id.success) return next(notFound('This page'));
    req.id = id.data;
    return next();
  });

  // The key is made once per filled-in form, so sending a create request again adds nothing.
  const keyOf = (req) => {
    const requestId = req.get('X-Request-Key') ?? '';
    if (requestId && !/^[A-Za-z0-9-]{16,64}$/.test(requestId)) throw invalid('Reload the page and try again.');
    return requestId;
  };
  // The last numbers the owner issued. Only a restore that cannot work them out asks for them.
  const issuedNumbers = (req) => {
    const header = req.get('X-Issued-Numbers');
    if (!header) return undefined;
    let answers;
    try {
      answers = JSON.parse(header);
    } catch {
      throw invalid('Enter the last numbers again.');
    }
    return v.parse(v.issuedNumbersSchema, answers);
  };

  // A create request that takes a document number.
  const numbered = async (req, work) => {
    const requestId = keyOf(req);
    return withRequest({ ledger: await accounts.ledger(req.user.id), requestId, payload: req.body }, work);
  };

  app.get('/api/dashboard', async (req, res) => res.json(await getDashboard(req.book.db, clock(), v.parse(v.dashboardSchema, req.query))));

  app.get('/api/business', async (req, res) => {
    const business = await businessService.getBusiness(req.book.db);
    const nextInvoice = await nextInvoiceNumber(req.book.db, business?.invoicePrefix ?? 'INV', clock());
    res.json({ business, today: clock(), nextInvoice, sample: await hasSample(req.book.db) });
  });
  // For someone who chose the sample at sign up and did not get it, or wants to look around first.
  app.post('/api/sample', async (req, res) => {
    await addSample(req.book.db, clock());
    logger.info('Sample records added', { userId: req.user.id });
    res.status(204).end();
  });
  app.put('/api/business', async (req, res) => {
    res.json(await businessService.saveBusiness(req.book.db, v.parse(v.businessSchema, req.body)));
  });
  app.put('/api/business/first-number', async (req, res) => {
    await setFirstInvoiceNumber(req.book.db, clock(), v.parse(v.nextNumberSchema, req.body).nextNumber);
    res.status(204).end();
  });
  // The logo and the signature are handled the same way.
  for (const picture of ['logo', 'signature']) {
    app.get(`/api/business/${picture}`, async (req, res) => {
      const image = await businessService.getPicture(req.book.db, picture);
      if (!image) throw notFound(`The ${picture}`);
      res.type(image.type).send(image.bytes);
    });
    app.put(`/api/business/${picture}`, express.raw({ type: () => true, limit: MAX_LOGO }), async (req, res) => {
      if (!Buffer.isBuffer(req.body)) throw invalid('Choose a PNG or JPEG image.');
      await businessService.savePicture(req.book.db, picture, req.body);
      res.status(204).end();
    });
    app.delete(`/api/business/${picture}`, async (req, res) => {
      await businessService.removePicture(req.book.db, picture);
      res.status(204).end();
    });
  }

  // The pictures and the payment code as they belong on one document, for the screen and for printing.
  const documentReaders = {
    invoices: (req) => invoices.getInvoice(req.book.db, req.id, clock()),
    quotations: (req) => quotations.getQuotation(req.book.db, req.id, clock()),
    'credit-notes': (req) => creditNotes.getCreditNote(req.book.db, req.id, clock()),
    'debit-notes': (req) => debitNotes.getDebitNote(req.book.db, req.id, clock()),
  };
  const imagesOf = (req, document) => documentImages(req.book.db, document.supplier);
  for (const [name, read] of Object.entries(documentReaders)) {
    for (const picture of ['logo', 'signature']) {
      app.get(`/api/${name}/:id/${picture}`, async (req, res) => {
        const image = (await imagesOf(req, await read(req)))[picture];
        if (!image) throw notFound(`The ${picture}`);
        res.type(image.type).send(image.bytes);
      });
    }
  }
  app.get('/api/invoices/:id/upi-qr', async (req, res) => {
    const invoice = await documentReaders.invoices(req);
    const link = invoice.balance > 0 && invoice.state !== 'cancelled' ? upiLink(invoice) : null;
    if (!link) throw notFound('A payment code');
    res.type('png').send(await QRCode.toBuffer(link, { margin: 0, width: 220 }));
  });

  app.get('/api/customers', async (req, res) => res.json(await customers.listCustomers(req.book.db, v.parse(v.listFilterSchema, req.query))));
  app.post('/api/customers', async (req, res) => {
    res.status(201).json(await customers.createCustomer(req.book.db, v.parse(v.customerSchema, req.body)));
  });
  app.put('/api/customers/:id', async (req, res) => {
    res.json(await customers.updateCustomer(req.book.db, req.id, v.parse(v.customerSchema, req.body)));
  });
  app.delete('/api/customers/:id', async (req, res) => {
    await customers.deleteCustomer(req.book.db, req.id);
    res.status(204).end();
  });
  app.post('/api/customers/:id/archive', async (req, res) => res.json(await customers.setCustomerArchived(req.book.db, req.id, true)));
  app.post('/api/customers/:id/restore', async (req, res) => res.json(await customers.setCustomerArchived(req.book.db, req.id, false)));

  app.get('/api/items', async (req, res) => res.json(await items.listItems(req.book.db, v.parse(v.listFilterSchema, req.query))));
  app.post('/api/items', async (req, res) => {
    res.status(201).json(await items.createItem(req.book.db, v.parse(v.itemSchema, req.body), clock()));
  });
  app.put('/api/items/:id', async (req, res) => {
    res.json(await items.updateItem(req.book.db, req.id, v.parse(v.itemSchema, req.body), clock()));
  });
  app.delete('/api/items/:id', async (req, res) => {
    await items.deleteItem(req.book.db, req.id);
    res.status(204).end();
  });
  app.post('/api/items/:id/archive', async (req, res) => res.json(await items.setItemArchived(req.book.db, req.id, true)));
  app.post('/api/items/:id/restore', async (req, res) => res.json(await items.setItemArchived(req.book.db, req.id, false)));

  app.get('/api/invoices', async (req, res) => {
    res.json(await invoices.listInvoices(req.book.db, v.parse(v.invoiceFilterSchema, req.query), clock()));
  });
  app.post('/api/invoices', async (req, res) => {
    const input = v.parse(v.invoiceSchema, req.body);
    const invoice = await numbered(req, () => invoices.createInvoice(req.book.db, input, clock()));
    logger.info('Invoice created', { number: invoice.number });
    res.status(201).json(invoice);
  });
  app.get('/api/invoices/date-check', async (req, res) => {
    const business = await businessService.getBusiness(req.book.db);
    res.json(await invoices.checkInvoiceDate(req.book.db, v.parse(v.invoiceDateSchema, req.query), business?.invoicePrefix ?? 'INV'));
  });
  app.get('/api/invoices/:id', async (req, res) => res.json(await invoices.getInvoice(req.book.db, req.id, clock())));
  app.put('/api/invoices/:id', async (req, res) => {
    const invoice = await invoices.updateInvoice(req.book.db, req.id, v.parse(v.invoiceUpdateSchema, req.body), clock());
    logger.info('Invoice edited', { number: invoice.number });
    res.json(invoice);
  });
  app.post('/api/invoices/:id/cancel', async (req, res) => {
    const invoice = await invoices.cancelInvoice(req.book.db, req.id, v.parse(v.cancelSchema, req.body).reason, clock());
    logger.info('Invoice cancelled', { number: invoice.number });
    res.json(invoice);
  });
  app.get('/api/invoices/:id/pdf', async (req, res) => {
    const invoice = await invoices.getInvoice(req.book.db, req.id, clock());
    const copy = COPY_LABELS[req.query.copy] ?? COPY_LABELS.original;
    sendPdf(res, invoice.number, await invoicePdf(invoice, await imagesOf(req, invoice), copy));
  });

  app.post('/api/invoices/:id/email', async (req, res) => {
    const { to, message } = v.parse(v.sendInvoiceSchema, req.body);
    const invoice = await invoices.getInvoice(req.book.db, req.id, clock());
    if (invoice.state === 'cancelled') throw conflict('A cancelled invoice cannot be sent.');
    if (!mailer.sends) throw new AppError(503, 'Email is not set up on this server. Download the PDF and send it yourself.');
    await invoiceEmails.reserve(`invoice-mail:${req.user.id}`, 'You have sent the most emails allowed in one day.');
    const pdf = await invoicePdf(invoice, await imagesOf(req, invoice), COPY_LABELS.original);
    await mailer.send({
      to,
      // Replies go to the business, not to the address of the server.
      replyTo: { name: invoice.supplier.name, address: invoice.supplier.email || req.user.email },
      subject: `Invoice ${invoice.number} from ${invoice.supplier.name}`,
      text: message || invoiceMessage(invoice),
      attachments: [{ filename: `${invoice.number.replaceAll('/', '-')}.pdf`, content: pdf }],
    });
    await record(req.book.db, 'Invoice emailed', invoice.number, `To ${to}`);
    res.status(204).end();
  });

  app.get('/api/quotations', async (req, res) => {
    res.json(await quotations.listQuotations(req.book.db, v.parse(v.quotationFilterSchema, req.query), clock()));
  });
  app.post('/api/quotations', async (req, res) => {
    const input = v.parse(v.quotationSchema, req.body);
    res.status(201).json(await numbered(req, () => quotations.createQuotation(req.book.db, input, clock())));
  });
  app.get('/api/quotations/:id', async (req, res) => res.json(await quotations.getQuotation(req.book.db, req.id, clock())));
  app.put('/api/quotations/:id', async (req, res) => {
    res.json(await quotations.updateQuotation(req.book.db, req.id, v.parse(v.quotationSchema, req.body), clock()));
  });
  app.put('/api/quotations/:id/status', async (req, res) => {
    res.json(await quotations.setQuotationStatus(req.book.db, req.id, v.parse(v.quotationStatusSchema, req.body).status, clock()));
  });
  app.get('/api/quotations/:id/pdf', async (req, res) => {
    const quotation = await quotations.getQuotation(req.book.db, req.id, clock());
    sendPdf(res, quotation.number, await quotationPdf(quotation, await imagesOf(req, quotation)));
  });

  app.get('/api/credit-notes', async (req, res) => {
    res.json(await creditNotes.listCreditNotes(req.book.db, v.parse(v.documentFilterSchema, req.query)));
  });
  app.post('/api/credit-notes', async (req, res) => {
    const input = v.parse(v.creditNoteSchema, req.body);
    const note = await numbered(req, () => creditNotes.createCreditNote(req.book.db, input, clock()));
    logger.info('Credit note created', { number: note.number });
    res.status(201).json(note);
  });
  app.get('/api/credit-notes/:id', async (req, res) => res.json(await creditNotes.getCreditNote(req.book.db, req.id, clock())));
  app.post('/api/credit-notes/:id/cancel', async (req, res) => {
    res.json(await creditNotes.cancelCreditNote(req.book.db, req.id, v.parse(v.cancelSchema, req.body).reason, clock()));
  });
  app.get('/api/credit-notes/:id/pdf', async (req, res) => {
    const note = await creditNotes.getCreditNote(req.book.db, req.id, clock());
    sendPdf(res, note.number, await creditNotePdf(note, await imagesOf(req, note)));
  });

  app.get('/api/debit-notes', async (req, res) => {
    res.json(await debitNotes.listDebitNotes(req.book.db, v.parse(v.documentFilterSchema, req.query)));
  });
  app.post('/api/debit-notes', async (req, res) => {
    const input = v.parse(v.debitNoteSchema, req.body);
    const note = await numbered(req, () => debitNotes.createDebitNote(req.book.db, input, clock()));
    logger.info('Debit note created', { number: note.number });
    res.status(201).json(note);
  });
  app.get('/api/debit-notes/:id', async (req, res) => res.json(await debitNotes.getDebitNote(req.book.db, req.id, clock())));
  app.post('/api/debit-notes/:id/cancel', async (req, res) => {
    res.json(await debitNotes.cancelDebitNote(req.book.db, req.id, v.parse(v.cancelSchema, req.body).reason, clock()));
  });
  app.get('/api/debit-notes/:id/pdf', async (req, res) => {
    const note = await debitNotes.getDebitNote(req.book.db, req.id, clock());
    sendPdf(res, note.number, await debitNotePdf(note, await imagesOf(req, note)));
  });

  app.get('/api/refunds', async (req, res) => {
    res.json(await payments.listRefunds(req.book.db, v.parse(v.documentFilterSchema, req.query)));
  });
  app.post('/api/refunds', async (req, res) => {
    const input = v.parse(v.refundSchema, req.body);
    const save = () => payments.recordRefund(req.book.db, input, clock());
    res.status(201).json(await withRequest({ requestId: keyOf(req), payload: req.body }, save));
  });
  app.post('/api/refunds/:id/void', async (req, res) => {
    await payments.voidRefund(req.book.db, req.id, v.parse(v.cancelSchema, req.body).reason);
    res.status(204).end();
  });

  app.get('/api/payments/:id/receipt', async (req, res) => {
    const receipt = await payments.getReceipt(req.book.db, req.id, clock());
    sendPdf(res, receipt.number, await receiptPdf(receipt, await imagesOf(req, receipt.invoice)));
  });
  app.get('/api/payments', async (req, res) => {
    res.json(await payments.listPayments(req.book.db, v.parse(v.documentFilterSchema, req.query)));
  });
  app.post('/api/payments', async (req, res) => {
    const input = v.parse(v.paymentSchema, req.body);
    const save = () => payments.recordPayment(req.book.db, input, clock());
    res.status(201).json(await withRequest({ requestId: keyOf(req), payload: req.body }, save));
  });
  app.delete('/api/payments/:id', async (req, res) => {
    await payments.removePayment(req.book.db, req.id);
    res.status(204).end();
  });

  app.get('/api/summary/:month', async (req, res) => res.json(await monthlySummary(req.book.db, v.parse(v.monthSchema, req.params.month))));
  app.get('/api/summary/:month/csv', async (req, res) => {
    const summary = await monthlySummary(req.book.db, v.parse(v.monthSchema, req.params.month));
    const table = req.query.table;
    if (table && !summary.tables.some((entry) => entry.id === table)) throw notFound('This table');
    res
      .attachment(`gst-${summary.month}${table ? `-${table}` : ''}.csv`)
      .type('text/csv')
      .send(summaryToCsv(summary, table));
  });
  app.get('/api/summary/:month/json', async (req, res) => {
    const summary = await monthlySummary(req.book.db, v.parse(v.monthSchema, req.params.month));
    const content = JSON.stringify(summaryToJson(summary, await businessService.getBusiness(req.book.db)), null, 2);
    res.attachment(`gst-${summary.month}.json`).type('application/json').send(content);
  });

  const buildReport = async (req) => {
    const today = clock();
    const { from = reports.defaultFrom(today), to = today, customerId } = v.parse(v.reportSchema, req.query);
    if (from > to) throw invalid('The first day must be before the last day.');
    const { db } = req.book;
    switch (req.params.name) {
      case 'ageing':
        return await reports.ageingReport(db, today);
      case 'statement':
        if (!customerId) throw invalid('Choose a customer.');
        return await reports.customerStatement(db, customerId, from, to);
      case 'sales':
        return await reports.salesRegister(db, from, to);
      case 'items':
        return await reports.itemSales(db, from, to);
      default:
        throw notFound('This report');
    }
  };
  app.get('/api/reports/:name', async (req, res) => res.json(await buildReport(req)));
  app.get('/api/reports/:name/csv', async (req, res) => {
    const report = await buildReport(req);
    res
      .attachment(`${req.params.name}-${clock()}.csv`)
      .type('text/csv')
      .send(csvFile([`"${report.title.replaceAll('"', '""')}"`, '', ...tableToCsv(report)]));
  });

  app.put('/api/business/lock', async (req, res) => {
    await setLock(req.book.db, v.parse(v.lockSchema, req.body).lockedUntil, clock());
    res.status(204).end();
  });
  app.get('/api/activity', async (req, res) => res.json(await listActivity(req.book.db, v.parse(v.pageSchema, req.query).page)));

  app.get('/api/status', async (req, res) => {
    const count = async (table) => (await req.book.db.get(`SELECT COUNT(*) AS n FROM ${table}`)).n;
    res.json({
      version: VERSION,
      startedAt: new Date(Date.now() - process.uptime() * 1000).toISOString(),
      databaseBytes: await req.book.sizeInBytes(),
      databaseHealthy: await req.book.db.quickCheck(),
      lastBackupAt: existsSync(backupLog(req.book)) ? readFileSync(backupLog(req.book), 'utf8') : null,
      counts: {
        invoices: await count('invoices'),
        quotations: await count('quotations'),
        creditNotes: await count('credit_notes'),
        debitNotes: await count('debit_notes'),
        payments: await count('payments'),
        customers: await count('customers'),
        items: await count('items'),
      },
    });
  });
  app.get('/api/backup', async (req, res) => {
    const file = await req.book.createBackup();
    logger.info('Backup downloaded');
    await new Promise((resolve, reject) => {
      res.download(file, `gst-invoicing-backup-${clock()}.db`, (error) => (error ? reject(error) : resolve()));
    }).finally(() => rm(file, { force: true }));
    writeFileSync(backupLog(req.book), new Date().toISOString());
    await record(req.book.db, 'Backup downloaded', 'All data');
  });
  app.post('/api/restore', async (req, res) => {
    const upload = path.join(req.book.dataDir, `upload-${randomUUID()}.tmp`);
    try {
      // Straight to disk: a large file must not fill the memory.
      await pipeline(req, limitBytes(MAX_BACKUP_BYTES), createWriteStream(upload, { mode: 0o600 }));
      await req.book.restore(upload, { issued: issuedNumbers(req), today: clock() });
      // A cloud restore switches to another database, so the book is opened again.
      req.book = await accounts.book(req.user.id);
      await record(req.book.db, 'Backup restored', 'All data');
      await accounts.noteSecurity(req.user.id, 'backup restored');
    } finally {
      // A failure to tidy up must not take the place of the real error.
      await rm(upload, { force: true }).catch((error) => logger.warn('An uploaded file could not be removed', { code: error.code }));
    }
    logger.info('Backup restored');
    res.status(204).end();
  });

  app.use('/api', (req, res, next) => next(notFound('This page')));

  // The built screens. Unknown paths get index.html, because the browser does the routing.
  // Files in assets/ have a new name whenever they change, so browsers may keep them.
  app.use('/assets', express.static(path.join(CLIENT_DIR, 'assets'), { immutable: true, maxAge: '1y', index: false }));
  app.use(express.static(CLIENT_DIR, { index: false }));
  app.get('/{*path}', (req, res) => {
    const page = path.join(CLIENT_DIR, 'index.html');
    if (!existsSync(page)) {
      res.status(503).type('text').send('The screens are not built yet. Run "npm run build", then reload this page.');
      return;
    }
    res.sendFile(page);
  });

  app.use(handleErrors(logger, accounts));
  return app;
}

function trustFrontEnd(secret) {
  const expected = createHash('sha256').update(secret).digest();
  return (req, res, next) => {
    const given = req.headers['x-proxy-secret'];
    delete req.headers['x-proxy-secret'];
    if (given && timingSafeEqual(createHash('sha256').update(given).digest(), expected)) {
      const first = String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim();
      if (isIP(first)) Object.defineProperty(req, 'ip', { value: first, configurable: true });
    }
    next();
  };
}

function limitBytes(limit) {
  let received = 0;
  return new Transform({
    transform(chunk, encoding, done) {
      received += chunk.length;
      done(received > limit ? new AppError(413, 'This file is too large.') : null, chunk);
    },
  });
}

function sendPdf(res, number, content) {
  res
    .type('application/pdf')
    .set('Content-Disposition', `inline; filename="${number.replaceAll('/', '-')}.pdf"`)
    .send(content);
}

/** Browsers send Origin with every request that changes data. It must be this site. */
function isForeignOrigin(req, appOrigin) {
  const { origin, host } = req.headers;
  if (!origin || req.method === 'GET' || req.method === 'HEAD' || origin === appOrigin) return false;
  return !URL.canParse(origin) || new URL(origin).host !== host;
}

function logRequests(logger, logClientIp) {
  return (req, res, next) => {
    const started = performance.now();
    req.requestId = randomUUID().slice(0, 8);
    res.set('X-Request-Id', req.requestId);
    const { method, path: requestPath } = req;
    // Only while checking PROXY_HOPS: shows which address the rate limits use.
    const client = logClientIp ? { ip: req.ip, forwardedFor: req.headers['x-forwarded-for'] } : {};
    res.on('finish', () => {
      if (!requestPath.startsWith('/api') || requestPath === '/api/health') return;
      logger.info('Request', {
        requestId: req.requestId,
        method,
        path: requestPath,
        status: res.statusCode,
        ms: Math.round(performance.now() - started),
        ...client,
      });
    });
    next();
  };
}

/** Problems the user can fix keep their message. Anything unexpected is logged and hidden behind a reference. */
function handleErrors(logger, accounts) {
  // Express recognises an error handler by its four parameters, so `next` stays although it is unused.
  return (error, req, res, next) => {
    if (res.headersSent) {
      logger.error('Response failed', { requestId: req.requestId, error: scrub(error.message) });
      res.end();
      return;
    }
    if (error instanceof AppError) {
      if (error.retryAfterSeconds) res.set('Retry-After', String(error.retryAfterSeconds));
      const { message, fields, retryAfterSeconds, numbering } = error;
      res.status(error.status).json({ message, fields, retryAfterSeconds, numbering });
      return;
    }
    if (error.type === 'entity.too.large') {
      res.status(413).json({ message: 'This file is too large.', fields: {} });
      return;
    }
    if (error.type === 'entity.parse.failed') {
      res.status(400).json({ message: 'The request is not valid JSON.', fields: {} });
      return;
    }
    // Raised by the database itself while a backup is being copied, see migrations/book-4.sql.
    if (String(error.message).includes('maintenance in progress')) {
      res.set('Retry-After', '30');
      res.status(503).json({ message: 'A backup is running. Nothing was saved. Try again in a moment.', fields: {} });
      return;
    }
    // The database itself refused because another write holds it.
    if (error.kind === 'busy') {
      res.set('Retry-After', '5');
      res.status(503).json({ message: 'The system is busy. Wait a few seconds and try again.', fields: {} });
      return;
    }
    if (error.kind === 'network') {
      logger.error('The database could not be reached', { requestId: req.requestId, code: error.code ?? error.name });
      // The next request connects again. It opens the same database or none.
      if (req.user) accounts.dropBook(req.user.id).catch(() => {});
      res.status(503).json({ message: 'The database could not be reached. Check whether your change was saved before you try again.', fields: {} });
      return;
    }
    logger.error('Unexpected error', { requestId: req.requestId, error: scrub(error.message), stack: scrub(error.stack) });
    res.status(500).json({ message: `Something went wrong on the server. The log has the details under reference ${req.requestId}.`, fields: {} });
  };
}
