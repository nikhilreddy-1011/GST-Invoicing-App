// Dates are 'YYYY-MM-DD' strings and months 'YYYY-MM', so they sort and compare as text.

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** Today in India, whatever time zone the server runs in. */
export function todayInIndia(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(now);
}

export function isRealDate(text) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const date = new Date(`${text}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(text);
}

export function addDays(date, days) {
  const result = new Date(`${date}T00:00:00Z`);
  result.setUTCDate(result.getUTCDate() + days);
  return result.toISOString().slice(0, 10);
}

export function addMonths(month, count) {
  const [year, number] = month.split('-').map(Number);
  return new Date(Date.UTC(year, number - 1 + count, 1)).toISOString().slice(0, 7);
}

/** The financial year runs from 1 April to 31 March: 2026-12-25 falls in '26-27'. */
export function financialYear(date) {
  const start = financialYearStart(date);
  return `${start.slice(2, 4)}-${String(Number(start.slice(0, 4)) + 1).slice(2)}`;
}

export function financialYearStart(date) {
  const [year, month] = date.split('-').map(Number);
  return `${month >= 4 ? year : year - 1}-04-01`;
}

/** '26-27' runs from 2026-04-01 to 2027-03-31. */
export function financialYearRange(fy) {
  const start = 2000 + Number(fy.slice(0, 2));
  return { from: `${start}-04-01`, to: `${start + 1}-03-31` };
}

export const PERIOD = /^(20\d{2}-(0[1-9]|1[0-2])|\d{2}-\d{2}(-Q[1-4])?)$/;

/** A month '2026-12', a financial year '26-27' or a quarter of one '26-27-Q3'. */
export function periodRange(period) {
  if (/^20\d{2}-/.test(period)) return { from: `${period}-01`, to: `${period}-31`, label: formatMonth(period) };
  const [, fy, quarter] = /^(\d{2}-\d{2})(?:-Q([1-4]))?$/.exec(period);
  const year = financialYearRange(fy);
  if (!quarter) return { ...year, label: `Financial year 20${fy}` };
  const first = addMonths(year.from.slice(0, 7), (Number(quarter) - 1) * 3);
  const last = addMonths(first, 2);
  return { from: `${first}-01`, to: `${last}-31`, label: `Quarter ${quarter} of 20${fy} (${formatMonth(first)} to ${formatMonth(last)})` };
}

/**
 * Section 34 of the CGST Act: tax can be reduced by a credit note until
 * 30 November after the end of the financial year of the sale.
 */
export function creditNoteDeadline(invoiceDate) {
  return `${Number(financialYearStart(invoiceDate).slice(0, 4)) + 1}-11-30`;
}

/** 2026-12-25 becomes "25 Dec 2026". */
export function formatDate(date) {
  const [year, month, day] = date.split('-');
  return `${day} ${MONTHS[Number(month) - 1].slice(0, 3)} ${year}`;
}

/** 2026-12 becomes "December 2026". */
export function formatMonth(month) {
  const [year, number] = month.split('-');
  return `${MONTHS[Number(number) - 1]} ${year}`;
}
