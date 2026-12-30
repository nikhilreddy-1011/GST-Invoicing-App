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

/**
 * Share a discount on the whole document among its lines, in proportion to their value, so that
 * each rate is charged on what was really paid for it. The shares add up to the discount exactly.
 */
export function shareDiscount(values, discount) {
  const total = values.reduce((sum, value) => sum + Math.max(0, value), 0);
  if (!discount || !total) return values.map(() => 0);
  const exact = values.map((value) => (BigInt(discount) * BigInt(Math.max(0, value))));
  const shares = exact.map((product) => Number(product / BigInt(total)));
  let left = discount - shares.reduce((sum, share) => sum + share, 0);
  const byRemainder = exact.map((product, index) => [product % BigInt(total), index]).sort((a, b) => (a[0] === b[0] ? a[1] - b[1] : a[0] > b[0] ? -1 : 1));
  for (const [, index] of byRemainder) {
    if (left <= 0) break;
    shares[index] += 1;
    left -= 1;
  }
  return shares;
}

/** Work out a whole invoice. The round-off is kept apart so the tax figures stay exact. */
export function calculateInvoice(lines, { isInterState, roundToRupee, discount }) {
  const beforeTax = lines.map((line) => calculateLine(line, isInterState).taxable);
  const sum = beforeTax.reduce((total, value) => total + Math.max(0, value), 0);
  const value = discount?.value ?? 0;
  const whole = discount?.type === 'percent' ? mulDivRound(sum, value, 10000) : value;
  const shares = shareDiscount(beforeTax, Math.min(whole, sum));
  const calculated = lines.map((line, index) => {
    const own = calculateLine(line, isInterState);
    const share = shares[index];
    // The line is worked out again with both discounts, as one amount.
    const amounts = share ? calculateLine({ ...line, discountType: 'amount', discountValue: own.discount + share }, isInterState) : own;
    return { ...line, ...amounts, invoiceDiscount: share };
  });
  const totals = sumAmounts(calculated);
  const roundOff = roundToRupee ? roundOffFor(totals.total) : 0;
  return { lines: calculated, ...totals, roundOff, total: totals.total + roundOff, excessDiscount: Math.max(0, whole - sum) };
}
