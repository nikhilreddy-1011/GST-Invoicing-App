// Parts that invoices and quotations share.
import { invalid } from '../errors.js';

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
  rateBp: row.rate_bp,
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

export function supplierSnapshot({ hasLogo: _hasLogo, lockedUntil: _lockedUntil, ...details }) {
  return JSON.stringify(details);
}

export function checkLines(lines, hsnDigits) {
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
  });
  const messages = Object.values(fields);
  if (messages.length) throw invalid(messages[0], fields);
}
