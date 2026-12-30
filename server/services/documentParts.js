// Parts that invoices and quotations share.
import { createHash } from 'node:crypto';
import { invalid } from '../errors.js';
import { rateProblem } from '../../shared/gst.js';
import { assessLine, CATALOGUE_VERSION } from '../../shared/catalogue.js';
import { goodsCategory, isOverseasOrSez, UNSUPPORTED } from '../../shared/support.js';

export const toLine = (row) => ({
  id: row.id,
  itemId: row.item_id,
  description: row.description,
  hsnSac: row.hsn_sac,
  unit: row.unit,
  qtyMilli: row.qty_milli,
  pricePaise: row.price_paise,
  discountType: row.discount_type,
  discountValue: row.discount_value,
  invoiceDiscount: row.invoice_discount,
  rateBp: row.rate_bp,
  supplyClass: row.supply_class,
  ruleId: row.rule_id,
  catalogueVersion: row.catalogue_version,
  rateBasis: row.rate_basis,
  confirmReason: row.confirm_reason,
  gross: row.gross,
  discount: row.discount,
  taxable: row.taxable,
  cgst: row.cgst,
  sgst: row.sgst,
  igst: row.igst,
  total: row.total,
});

/** The details of both parties on the day of issue, stored with the document. */
export function customerSnapshot({ id: _id, archived: _archived, due: _due, ...details }) {
  return JSON.stringify(details);
}

/** Keep a copy of the logo and signature, so an old document never changes when they are replaced. */
async function keepImage(db, bytes, type) {
  if (!bytes) return '';
  const hash = createHash('sha256').update(bytes).digest('hex');
  await db.run('INSERT OR IGNORE INTO images (hash, type, bytes) VALUES (?, ?, ?)', [hash, type, bytes]);
  return hash;
}

export async function supplierSnapshot(db, { hasLogo: _hasLogo, hasSignature: _hasSignature, lockedUntil: _lockedUntil, ...details }) {
  const row = await db.get('SELECT logo, logo_type, signature, signature_type FROM business WHERE id = 1');
  return JSON.stringify({
    ...details,
    logoHash: await keepImage(db, row?.logo, row?.logo_type),
    signatureHash: await keepImage(db, row?.signature, row?.signature_type),
  });
}

/** The pictures that belong on a document: its own copies, or today's for documents made before there were copies. */
export async function documentImages(db, supplier) {
  const read = async (hash, current) => {
    if (hash === undefined) return current;
    if (!hash) return null;
    return (await db.get('SELECT bytes, type FROM images WHERE hash = ?', [hash])) ?? null;
  };
  const row = await db.get('SELECT logo, logo_type FROM business WHERE id = 1');
  return {
    logo: await read(supplier.logoHash, row?.logo ? { bytes: row.logo, type: row.logo_type } : null),
    signature: await read(supplier.signatureHash, null),
  };
}

export function checkLines(lines, hsnDigits, date) {
  const fields = {};
  lines.forEach((line, index) => {
    if (line.discountType === 'percent' && line.discountValue > 10000) {
      fields[`lines.${index}.discountValue`] = 'A discount cannot be above 100%.';
    } else if (line.taxable < 0) {
      fields[`lines.${index}.discountValue`] = 'The discount is more than the line amount.';
    }
    if (line.hsnSac.length < hsnDigits) {
      fields[`lines.${index}.hsnSac`] = `Your settings ask for at least ${hsnDigits} digits.`;
    }
    const problem = rateProblem(line.rateBp, date, line.hsnSac);
    if (problem) fields[`lines.${index}.rateBp`] = problem;
  });
  const messages = Object.values(fields);
  if (messages.length) throw invalid(messages[0], fields);
}

const MIN_REASON = 10;

/** A line that says the same as one already on the document, so what was recorded for it still holds. */
const sameAs = (line) => (before) =>
  before.hsnSac === line.hsnSac && before.description === line.description && before.rateBp === line.rateBp && before.supplyClass === line.supplyClass;

/** Refuse a document that this app does not support. Nothing may override this. */
export function checkSupported({ lines, customer, reverseCharge }) {
  const fields = {};
  if (isOverseasOrSez(customer.supplyLocation)) fields.customerId = UNSUPPORTED.exportSez;
  else if (!customer.supplyLocation) fields.customerId = 'Edit this customer and say whether they are in India, an SEZ or outside India.';
  if (reverseCharge === 'yes') fields.reverseCharge = UNSUPPORTED.reverseCharge;
  else if (reverseCharge !== 'no') fields.reverseCharge = 'Say whether reverse charge applies to this supply.';
  lines.forEach((line, index) => {
    const category = goodsCategory(line);
    if (category) fields[`lines.${index}.hsnSac`] = UNSUPPORTED[category];
  });
  const messages = Object.values(fields);
  if (messages.length) throw invalid(messages.find((message) => message.startsWith('UNSUPPORTED')) ?? messages[0], fields);
}

/**
 * Record on each line how its rate is known: from the catalogue, or confirmed by the user with a
 * reason. A line kept unchanged from the earlier version of the document keeps what it had.
 */
export function assessLines(lines, date, previous = []) {
  const fields = {};
  const assessed = lines.map((line, index) => {
    const before = previous.find(sameAs(line));
    // Entered before the catalogue existed and not changed since: left exactly as it was.
    if (before && !before.rateBasis) return { ...line, ruleId: '', catalogueVersion: '', rateBasis: '', confirmReason: '' };
    if (line.rateBp === 0 && !line.supplyClass) {
      fields[`lines.${index}.supplyClass`] = 'Choose whether this is nil rated, exempt or not under GST.';
    }
    // What the owner confirmed on an earlier version stays confirmed by the owner, also when the
    // catalogue has learned the code since.
    if (before?.rateBasis === 'confirmed' && before.confirmReason) {
      return { ...line, ruleId: '', catalogueVersion: before.catalogueVersion, rateBasis: 'confirmed', confirmReason: (line.confirmReason ?? '').trim().length >= MIN_REASON ? line.confirmReason.trim() : before.confirmReason };
    }
    const { status, rule, hint } = assessLine(line, date);
    if (status === 'verified') {
      return { ...line, ruleId: rule.id, catalogueVersion: CATALOGUE_VERSION, rateBasis: 'catalogue', confirmReason: '' };
    }
    const reason = (line.confirmReason ?? '').trim();
    if (reason.length < MIN_REASON) {
      fields[`lines.${index}.confirmReason`] =
        `This rate is not verified for code ${line.hsnSac}. ${hint} Check it with your accountant and write the reason you are using it (at least ${MIN_REASON} characters).`.replace('  ', ' ');
    }
    return { ...line, ruleId: '', catalogueVersion: CATALOGUE_VERSION, rateBasis: 'confirmed', confirmReason: reason };
  });
  const messages = Object.values(fields);
  if (messages.length) throw invalid(messages[0], fields);
  return assessed;
}

/** The permanent record of what a user confirmed by hand. Rows are only ever added. */
export async function recordConfirmations(db, document, documentId, number, lines, kind = 'rate') {
  const sql = `INSERT INTO rate_confirmations (kind, document, document_id, number, position, hsn_sac, description, rate_bp, supply_class, reason)
    VALUES (@kind, @document, @documentId, @number, @position, @hsnSac, @description, @rateBp, @supplyClass, @reason)`;
  const rows = lines
    .map((line, index) => ({ ...line, position: line.position ?? index + 1 }))
    .filter((line) => kind !== 'rate' || line.rateBasis === 'confirmed');
  if (!rows.length) return;
  await db.batch(
    rows.map((line) => ({
      sql,
      params: {
        kind,
        document,
        documentId,
        number,
        position: line.position,
        hsnSac: line.hsnSac,
        description: line.description,
        rateBp: line.rateBp,
        supplyClass: line.supplyClass ?? '',
        reason: line.confirmReason,
      },
    })),
  );
}

/** Every chosen item must exist and still be in use. `keep` are items the document already had. */
export async function checkItems(db, lines, keep = new Set()) {
  for (const [index, line] of lines.entries()) {
    if (line.itemId === null || keep.has(line.itemId)) continue;
    const item = await db.get('SELECT archived FROM items WHERE id = ?', [line.itemId]);
    if (!item || item.archived) {
      const message = item ? 'This item is archived. Restore it or choose another.' : 'This item was not found. Choose it again.';
      throw invalid(message, { [`lines.${index}.itemId`]: message });
    }
  }
}

/** A line's 0% classification means nothing on a taxed line. */
export const classified = (lines) => lines.map((line) => ({ ...line, supplyClass: line.rateBp === 0 ? (line.supplyClass ?? '') : '' }));

export function checkDiscount(discount, excess) {
  if (discount.type === 'percent' && discount.value > 10000) throw invalid('A discount cannot be above 100%.', { discountValue: 'A discount cannot be above 100%.' });
  if (excess > 0) throw invalid('The discount is more than the value of the items.', { discountValue: 'The discount is more than the value of the items.' });
}
