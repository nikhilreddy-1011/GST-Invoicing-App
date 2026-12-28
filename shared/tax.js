import { mulDivRound } from './money.js';

/**
 * Work out one invoice line. All amounts are paise.
 * qtyMilli is the quantity times 1000, rateBp the tax rate in basis points.
 * discountType is 'percent' (discountValue in basis points) or 'amount' (paise).
 */
export function calculateLine(line, isInterState) {
  const gross = mulDivRound(line.qtyMilli, line.pricePaise, 1000);
  const discount = line.discountType === 'percent' ? mulDivRound(gross, line.discountValue, 10000) : line.discountValue;
  const taxable = gross - discount;

  // CGST and SGST are each half the rate and are rounded separately, so they always match.
  const half = isInterState ? 0 : mulDivRound(taxable, line.rateBp, 20000);
  const igst = isInterState ? mulDivRound(taxable, line.rateBp, 10000) : 0;

  return { gross, discount, taxable, cgst: half, sgst: half, igst, total: taxable + half * 2 + igst };
}

const AMOUNT_FIELDS = ['gross', 'discount', 'taxable', 'cgst', 'sgst', 'igst', 'total'];

export function sumAmounts(rows) {
  const totals = Object.fromEntries(AMOUNT_FIELDS.map((field) => [field, 0]));
  for (const row of rows) {
    for (const field of AMOUNT_FIELDS) totals[field] += row[field];
  }
  return totals;
}

/** Adjustment that takes an amount to the nearest whole rupee (50 paise goes up). */
export const roundOffFor = (paise) => Math.floor((paise + 50) / 100) * 100 - paise;

/** Work out a whole invoice. The round-off is kept apart so the tax figures stay exact. */
export function calculateInvoice(lines, { isInterState, roundToRupee }) {
  const calculated = lines.map((line) => ({ ...line, ...calculateLine(line, isInterState) }));
  const totals = sumAmounts(calculated);
  const roundOff = roundToRupee ? roundOffFor(totals.total) : 0;
  return { lines: calculated, ...totals, roundOff, total: totals.total + roundOff };
}
