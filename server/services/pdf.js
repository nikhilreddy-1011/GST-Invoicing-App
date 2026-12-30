import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';
import { fileURLToPath } from 'node:url';
import { formatDate } from '../../shared/dates.js';
import { stateLabel, stateTaxName } from '../../shared/gst.js';
import { formatAmount, formatQuantity, formatRate, formatRupees } from '../../shared/money.js';
import { amountInWords } from '../../shared/words.js';
import { isSampleSupplier, SAMPLE_MARK } from '../../shared/sample.js';
import { documentTitle, taxByRate, upiLink } from '../../shared/documents.js';

const font = (name) => fileURLToPath(new URL(`../../shared/fonts/${name}.ttf`, import.meta.url));
const INK = '#0b1228';
const MUTED = '#4b5675';
const RULE = '#c9cfde';
const ACCENT = '#4338ca';
const RED = '#b4233a';

const PAGE = { left: 36, right: 559, top: 36, bottom: 790 };
const WIDTH = PAGE.right - PAGE.left;
const CELL_PADDING = 4;

/** Small helper around pdfkit that keeps track of the current height on the page. */
class Sheet {
  constructor(title) {
    this.doc = new PDFDocument({ size: 'A4', margins: { top: 0, bottom: 0, left: 0, right: 0 }, bufferPages: true, info: { Title: title } });
    this.doc.registerFont('regular', font('Mukta-Regular'));
    this.doc.registerFont('semibold', font('Mukta-SemiBold'));
    this.doc.registerFont('bold', font('Mukta-Bold'));
    this.y = PAGE.top;
  }

  /** Write text in a box and return its height. Does not move the current position. */
  text(value, x, y, width, { style = 'regular', size = 9, color = INK, align = 'left' } = {}) {
    this.doc.font(style).fontSize(size).fillColor(color);
    const options = { width, align, lineGap: -size * 0.28, features: ['tnum'] };
    this.doc.text(value, x, y, options);
    return this.doc.heightOfString(value, options);
  }

  height(value, width, { style = 'regular', size = 9 } = {}) {
    this.doc.font(style).fontSize(size);
    return this.doc.heightOfString(value, { width, lineGap: -size * 0.28 });
  }

  rule(y = this.y, color = RULE, thickness = 0.6) {
    this.doc.moveTo(PAGE.left, y).lineTo(PAGE.right, y).lineWidth(thickness).strokeColor(color).stroke();
  }

  /** Start a new page when fewer than `needed` points are left. */
  ensure(needed) {
    if (this.y + needed <= PAGE.bottom) return false;
    this.doc.addPage();
    this.y = PAGE.top;
    return true;
  }

  /** columns: [{ label, width, align, value(row) }]. The header is repeated on every page. */
  table(columns, rows) {
    const scale = WIDTH / columns.reduce((total, column) => total + column.width, 0);
    const placed = [];
    let x = PAGE.left;
    for (const column of columns) {
      placed.push({ ...column, x: x + CELL_PADDING, inner: column.width * scale - CELL_PADDING * 2 });
      x += column.width * scale;
    }
    const drawRow = (cells, options) => {
      const height = Math.max(...cells.map((cell, i) => this.height(cell, placed[i].inner, options)));
      cells.forEach((cell, i) => this.text(cell, placed[i].x, this.y + 3, placed[i].inner, { ...options, align: placed[i].align }));
      this.y += height + 6;
    };
    const header = () => {
      this.rule(this.y, INK, 0.9);
      drawRow(
        placed.map((column) => column.label),
        { style: 'semibold', size: 8 },
      );
      this.rule(this.y, INK, 0.9);
    };
    this.ensure(60);
    header();
    for (const row of rows) {
      const cells = placed.map((column) => column.value(row));
      const height = Math.max(...cells.map((cell, i) => this.height(cell, placed[i].inner, { size: 8.5 }))) + 6;
      if (this.ensure(height)) header();
      drawRow(cells, { size: 8.5 });
      this.rule();
    }
  }

  async finish(footer) {
    const { count } = this.doc.bufferedPageRange();
    for (let page = 0; page < count; page += 1) {
      this.doc.switchToPage(page);
      this.text(footer, PAGE.left, 808, WIDTH - 80, { size: 7.5, color: MUTED });
      this.text(`Page ${page + 1} of ${count}`, PAGE.right - 80, 808, 80, { size: 7.5, color: MUTED, align: 'right' });
    }
    const chunks = [];
    this.doc.on('data', (chunk) => chunks.push(chunk));
    const done = new Promise((resolve, reject) => this.doc.on('end', resolve).on('error', reject));
    this.doc.end();
    await done;
    return Buffer.concat(chunks);
  }
}

const cityLine = (party) => [party.city, party.pincode].filter(Boolean).join(' ');

function drawSupplier(sheet, supplier, logo, title, copyLabel) {
  let x = PAGE.left;
  if (logo) {
    sheet.doc.image(logo.bytes, PAGE.left, sheet.y, { fit: [64, 64] });
    x += 76;
  }
  const width = 320 - (x - PAGE.left);
  let y = sheet.y;
  y += sheet.text(supplier.name, x, y, width, { style: 'bold', size: 15 }) + 1;
  const contact = [supplier.phone, supplier.email].filter(Boolean).join(', ');
  for (const line of [supplier.address, `${cityLine(supplier)}, ${stateLabel(supplier.stateCode)}`, contact]) {
    if (line) y += sheet.text(line, x, y, width, { color: MUTED }) + 1;
  }
  y += sheet.text(`GSTIN ${supplier.gstin}`, x, y, width, { style: 'semibold' });

  const right = PAGE.right - 200;
  const titleHeight = sheet.text(title, right, sheet.y, 200, { style: 'bold', size: 15, color: ACCENT, align: 'right' });
  const labelHeight = sheet.text(copyLabel, right, sheet.y + titleHeight + 1, 200, { size: 8, color: MUTED, align: 'right' });
  if (isSampleSupplier(supplier)) sheet.text(SAMPLE_MARK, right, sheet.y + titleHeight + labelHeight + 2, 200, { style: 'semibold', size: 8, color: RED, align: 'right' });
  sheet.y = Math.max(y, sheet.y + (logo ? 64 : 0)) + 10;
}

/** Two columns: who the document is for on the left, label and value pairs on the right. */
function drawParties(sheet, customer, shipTo, facts) {
  sheet.rule(sheet.y, ACCENT, 1.2);
  sheet.y += 8;
  const half = WIDTH / 2 - 12;
  let left = sheet.y;
  const write = (value, options) => {
    if (value) left += sheet.text(value, PAGE.left, left, half, options) + 1;
  };
  write('Bill to', { size: 8, color: MUTED });
  write(customer.name, { style: 'semibold', size: 11 });
  write(customer.address);
  write([cityLine(customer), stateLabel(customer.stateCode)].filter(Boolean).join(', '));
  write(customer.phone);
  write(customer.gstin ? `GSTIN ${customer.gstin}` : 'Unregistered customer', { style: customer.gstin ? 'semibold' : 'regular' });
  if (shipTo) {
    left += 4;
    write('Deliver to', { size: 8, color: MUTED });
    write(shipTo);
  }

  let right = sheet.y;
  const factsX = PAGE.left + WIDTH / 2 + 12;
  for (const [label, value] of facts) {
    const height = Math.max(sheet.text(label, factsX, right, 95, { color: MUTED }), sheet.text(value, factsX + 95, right, half - 95, { style: 'semibold' }));
    right += height + 3;
  }
  sheet.y = Math.max(left, right) + 10;
}

function taxColumns(isInterState, stateTax) {
  const amount = (label, key) => ({ label, width: 54, align: 'right', value: (row) => formatAmount(row[key]) });
  return isInterState ? [amount('IGST ₹', 'igst')] : [amount('CGST ₹', 'cgst'), amount(`${stateTax} ₹`, 'sgst')];
}

function drawRateTable(sheet, document, stateTax) {
  sheet.y += 10;
  sheet.table(
    [
      { label: 'GST rate', width: 60, align: 'left', value: (row) => formatRate(row.rateBp) },
      { label: 'Taxable value ₹', width: 90, align: 'right', value: (row) => formatAmount(row.taxable) },
      ...taxColumns(document.isInterState, stateTax).map((column) => ({ ...column, width: 80 })),
      { label: 'Total tax ₹', width: 80, align: 'right', value: (row) => formatAmount(row.cgst + row.sgst + row.igst) },
    ],
    taxByRate(document.lines),
  );
}

function drawTotals(sheet, rows, grandLabel, grandTotal) {
  sheet.ensure(rows.length * 15 + 60);
  sheet.y += 8;
  const x = PAGE.right - 230;
  for (const [label, value] of rows) {
    sheet.text(label, x, sheet.y, 120, { color: MUTED });
    sheet.text(value, x + 120, sheet.y, 110 - CELL_PADDING, { align: 'right' });
    sheet.y += 14;
  }
  sheet.doc
    .moveTo(x, sheet.y + 1)
    .lineTo(PAGE.right, sheet.y + 1)
    .lineWidth(1)
    .strokeColor(INK)
    .stroke();
  sheet.text(grandLabel, x, sheet.y + 4, 120, { style: 'bold', size: 11 });
  sheet.text(formatRupees(grandTotal), x + 90, sheet.y + 4, 140 - CELL_PADDING, { style: 'bold', size: 11, align: 'right' });
  sheet.y += 26;
  sheet.y += sheet.text(amountInWords(grandTotal), PAGE.left, sheet.y, WIDTH, { style: 'semibold' }) + 6;
}

function totalRows(document, stateTax) {
  const rows = [];
  if (document.discount) {
    rows.push(['Amount', formatAmount(document.gross)], ['Discount', `-${formatAmount(document.discount)}`]);
  }
  rows.push(['Taxable value', formatAmount(document.taxable)]);
  if (document.isInterState) rows.push(['IGST', formatAmount(document.igst)]);
  else rows.push(['CGST', formatAmount(document.cgst)], [stateTax, formatAmount(document.sgst)]);
  rows.push(['Total tax', formatAmount(document.cgst + document.sgst + document.igst)]);
  if (document.roundOff) rows.push(['Round off', formatAmount(document.roundOff)]);
  return rows;
}

function drawSignature(sheet, supplier, y, signature) {
  sheet.text(`For ${supplier.name}`, PAGE.right - 200, y, 200, { align: 'right' });
  if (signature) sheet.doc.image(signature.bytes, PAGE.right - 140, y + 13, { fit: [140, 33], align: 'right', valign: 'center' });
  sheet.text('Authorised signatory', PAGE.right - 200, y + 48, 200, { align: 'right', color: MUTED });
}

/** The item table of an invoice or a quotation. */
function drawLines(sheet, document, stateTax) {
  const hasDiscount = document.discount > 0;
  sheet.table(
    [
      { label: 'Item', width: hasDiscount ? 138 : 178, align: 'left', value: (row) => row.description },
      { label: 'HSN/SAC', width: 48, align: 'left', value: (row) => row.hsnSac },
      { label: 'Quantity', width: 50, align: 'right', value: (row) => `${formatQuantity(row.qtyMilli)}${row.unit === 'NA' ? '' : ` ${row.unit}`}` },
      { label: 'Price ₹', width: 54, align: 'right', value: (row) => formatAmount(row.pricePaise) },
      ...(hasDiscount ? [{ label: 'Discount ₹', width: 52, align: 'right', value: (row) => formatAmount(row.discount) }] : []),
      { label: 'Taxable ₹', width: 60, align: 'right', value: (row) => formatAmount(row.taxable) },
      { label: 'GST', width: 32, align: 'right', value: (row) => `${formatRate(row.rateBp)}${row.rateBasis === 'confirmed' ? '*' : ''}` },
      ...taxColumns(document.isInterState, stateTax),
      { label: 'Total ₹', width: 64, align: 'right', value: (row) => formatAmount(row.total) },
    ],
    document.lines,
  );
  if (document.lines.some((line) => line.rateBasis === 'confirmed')) {
    drawFootnote(sheet, '* Rate entered and confirmed by the user. It has not been verified against official GST notifications.');
  }
}

function drawFootnote(sheet, value) {
  sheet.ensure(sheet.height(value, WIDTH, { size: 8 }) + 6);
  sheet.y += sheet.text(value, PAGE.left, sheet.y + 2, WIDTH, { size: 8, color: MUTED }) + 4;
}

function drawRemarks(sheet, document) {
  for (const [label, value] of [
    ['Declaration', document.supplier.declaration],
    ['Notes', document.notes],
    ['Terms', document.terms],
  ]) {
    if (!value) continue;
    sheet.ensure(sheet.height(value, WIDTH, { size: 8 }) + 16);
    sheet.y += sheet.text(label, PAGE.left, sheet.y, WIDTH, { size: 8, color: MUTED });
    sheet.y += sheet.text(value, PAGE.left, sheet.y, WIDTH, { size: 8 }) + 5;
  }
}

export async function invoicePdf(invoice, { logo, signature }, copyLabel) {
  const { supplier, customer } = invoice;
  const stateTax = stateTaxName(invoice.placeOfSupply);
  const title = documentTitle(invoice);
  const sheet = new Sheet(`${title} ${invoice.number}`);

  drawSupplier(sheet, supplier, logo, title, copyLabel);
  drawParties(sheet, customer, invoice.shipTo, [
    ['Invoice number', invoice.number],
    ['Invoice date', formatDate(invoice.invoiceDate)],
    ['Due date', formatDate(invoice.dueDate)],
    ['Place of supply', stateLabel(invoice.placeOfSupply)],
    ['Reverse charge', 'No'],
  ]);

  drawLines(sheet, invoice, stateTax);
  drawTotals(sheet, totalRows(invoice, stateTax), 'Invoice total', invoice.total);
  drawRateTable(sheet, invoice, stateTax);

  const hasBank = Boolean(supplier.bankAccount);
  const upi = invoice.balance > 0 ? upiLink(invoice) : null;
  sheet.ensure(120);
  sheet.y += 12;
  const top = sheet.y;
  let y = top;
  if (hasBank || supplier.upiId) {
    y += sheet.text('Pay to', PAGE.left, y, 200, { size: 8, color: MUTED }) + 1;
    const lines = hasBank ? [supplier.bankAccountName, `A/c ${supplier.bankAccount}`, `IFSC ${supplier.bankIfsc}`, supplier.bankName] : [];
    if (supplier.upiId) lines.push(`UPI ${supplier.upiId}`);
    for (const line of lines) if (line.trim()) y += sheet.text(line, PAGE.left, y, 200) + 1;
  }
  if (upi) {
    const qr = await QRCode.toBuffer(upi, { margin: 0, width: 220 });
    sheet.doc.image(qr, PAGE.left + 215, top, { width: 66 });
    sheet.text(`Scan to pay ${formatRupees(invoice.balance)}`, PAGE.left + 200, top + 69, 96, { size: 7.5, color: MUTED, align: 'center' });
  }
  drawSignature(sheet, supplier, top, signature);
  sheet.y = Math.max(y, top + 84) + 8;

  drawRemarks(sheet, invoice);
  if (invoice.state === 'cancelled') stampCancelled(sheet);
  return sheet.finish(`${supplier.name}, ${title.toLowerCase()} ${invoice.number}`);
}

/** A credit note or a debit note: both refer to an invoice and change what it came to. */
async function noteDocument(note, { logo, signature }, kind) {
  const { supplier, customer } = note;
  const stateTax = stateTaxName(note.placeOfSupply);
  const sheet = new Sheet(`${kind} note ${note.number}`);
  drawSupplier(sheet, supplier, logo, `${kind} note`, 'Original for recipient');
  drawParties(sheet, customer, '', [
    [`${kind} note number`, note.number],
    ['Date', formatDate(note.noteDate)],
    ['Against invoice', `${note.invoiceNumber}, ${formatDate(note.invoiceDate)}`],
    ['Place of supply', stateLabel(note.placeOfSupply)],
    ['Reason', note.reason],
  ]);
  const quantity = (row) => (row.qtyMilli ? `${formatQuantity(row.qtyMilli)}${row.unit === 'NA' ? '' : ` ${row.unit}`}` : 'Price change');
  sheet.table(
    [
      { label: 'Item', width: 180, align: 'left', value: (row) => row.description },
      { label: 'HSN/SAC', width: 50, align: 'left', value: (row) => row.hsnSac },
      { label: 'Quantity', width: 55, align: 'right', value: quantity },
      { label: 'Taxable ₹', width: 65, align: 'right', value: (row) => formatAmount(row.taxable) },
      { label: 'GST', width: 34, align: 'right', value: (row) => formatRate(row.rateBp) },
      ...taxColumns(note.isInterState, stateTax),
      { label: 'Total ₹', width: 68, align: 'right', value: (row) => formatAmount(row.total) },
    ],
    note.lines,
  );
  if (note.originalTreatmentConfirmed) {
    drawFootnote(sheet, 'Tax follows the treatment on the original invoice, as confirmed by the user. This app does not verify or support that treatment.');
  }
  drawTotals(sheet, totalRows(note, stateTax), `${kind} total`, note.total);
  sheet.ensure(80);
  drawSignature(sheet, supplier, sheet.y + 14, signature);
  if (note.status === 'cancelled') stampCancelled(sheet);
  return sheet.finish(`${supplier.name}, ${kind.toLowerCase()} note ${note.number}`);
}

export const creditNotePdf = (note, images) => noteDocument(note, images, 'Credit');
export const debitNotePdf = (note, images) => noteDocument(note, images, 'Debit');

/** Proof for the customer that money was received. It is not a tax invoice. */
export async function receiptPdf(receipt, { logo, signature }) {
  const { invoice } = receipt;
  const { supplier, customer } = invoice;
  const sheet = new Sheet(`Payment receipt ${receipt.number}`);
  drawSupplier(sheet, supplier, logo, 'Payment receipt', 'This is not a tax invoice');
  const modes = { upi: 'UPI', bank: 'Bank transfer', cash: 'Cash', cheque: 'Cheque', card: 'Card' };
  drawParties(sheet, customer, '', [
    ['Receipt number', receipt.number],
    ['Date received', formatDate(receipt.paymentDate)],
    ['Against invoice', `${invoice.number}, ${formatDate(invoice.invoiceDate)}`],
    ['Paid by', modes[receipt.mode]],
    ['Reference', receipt.reference || 'None'],
  ]);
  drawTotals(
    sheet,
    [
      ['Invoice total', formatAmount(invoice.total)],
      ['Balance on the invoice today', formatAmount(invoice.balance)],
    ],
    'Amount received',
    receipt.amount,
  );
  sheet.ensure(80);
  drawSignature(sheet, supplier, sheet.y + 14, signature);
  return sheet.finish(`${supplier.name}, receipt ${receipt.number}`);
}

export async function quotationPdf(quotation, { logo, signature }) {
  const { supplier, customer } = quotation;
  const stateTax = stateTaxName(quotation.placeOfSupply);
  const sheet = new Sheet(`Quotation ${quotation.number}`);
  drawSupplier(sheet, supplier, logo, 'Quotation', 'This is an offer, not a tax invoice');
  drawParties(sheet, customer, quotation.shipTo, [
    ['Quotation number', quotation.number],
    ['Date', formatDate(quotation.quotationDate)],
    ['Valid until', formatDate(quotation.validUntil)],
    ['Place of supply', stateLabel(quotation.placeOfSupply)],
  ]);
  drawLines(sheet, quotation, stateTax);
  drawTotals(sheet, totalRows(quotation, stateTax), 'Quotation total', quotation.total);
  sheet.ensure(80);
  drawSignature(sheet, supplier, sheet.y + 14, signature);
  sheet.y += 84;
  drawRemarks(sheet, quotation);
  return sheet.finish(`${supplier.name}, quotation ${quotation.number}`);
}

function stampCancelled(sheet) {
  const { count } = sheet.doc.bufferedPageRange();
  for (let page = 0; page < count; page += 1) {
    sheet.doc.switchToPage(page);
    sheet.doc
      .save()
      .rotate(-30, { origin: [297, 420] })
      .opacity(0.16);
    sheet.text('CANCELLED', 60, 370, 475, { style: 'bold', size: 84, color: RED, align: 'center' });
    sheet.doc.restore();
  }
}
