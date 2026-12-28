// Money is always held as whole paise (integers), so totals are exact.

/** Multiply two integers and divide, rounding half up. BigInt avoids overflow. */
export function mulDivRound(a, b, divisor) {
  const product = BigInt(a) * BigInt(b);
  const d = BigInt(divisor);
  return Number((product * 2n + d) / (d * 2n));
}

/** Group digits the Indian way: 1234567 becomes 12,34,567. */
function groupIndian(digits) {
  if (digits.length <= 3) return digits;
  const lastThree = digits.slice(-3);
  const rest = digits.slice(0, -3).replace(/\B(?=(\d{2})+$)/g, ',');
  return `${rest},${lastThree}`;
}

/** 123456 paise becomes "1,234.56". */
export function formatAmount(paise) {
  const sign = paise < 0 ? '-' : '';
  const absolute = Math.abs(paise);
  const rupees = groupIndian(String(Math.floor(absolute / 100)));
  return `${sign}${rupees}.${String(absolute % 100).padStart(2, '0')}`;
}

export function formatRupees(paise) {
  return paise < 0 ? `-₹${formatAmount(-paise)}` : `₹${formatAmount(paise)}`;
}

/** Plain "1234.56" without grouping, for CSV and JSON exports. */
export function toDecimal(paise) {
  return formatAmount(paise).replaceAll(',', '');
}

/**
 * Turn typed text into a scaled integer without floating point.
 * parseScaled("12.5", 2) is 1250. Returns null when the text is not a
 * plain non-negative number with at most `places` decimals.
 */
export function parseScaled(text, places) {
  const cleaned = String(text).trim().replaceAll(',', '');
  const match = /^(\d{1,12})(?:\.(\d*))?$/.exec(cleaned);
  if (!match) return null;
  const fraction = match[2] ?? '';
  if (fraction.length > places) return null;
  return Number(match[1] + fraction.padEnd(places, '0'));
}

/** Inverse of parseScaled, without trailing zeros: 1250 with 2 places is "12.5". */
export function formatScaled(value, places) {
  const digits = String(value).padStart(places + 1, '0');
  const fraction = digits.slice(-places).replace(/0+$/, '');
  const whole = digits.slice(0, -places);
  return fraction ? `${whole}.${fraction}` : whole;
}

export const parsePaise = (text) => parseScaled(text, 2);
export const parseQuantity = (text) => parseScaled(text, 3);
export const formatQuantity = (milli) => formatScaled(milli, 3);
export const formatRate = (basisPoints) => `${formatScaled(basisPoints, 2)}%`;
