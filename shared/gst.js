// Reference data and rules that come from GST law.

/** GST state codes. `territory` marks Union Territories that levy UTGST instead of SGST. */
export const STATES = [
  { code: '01', name: 'Jammu and Kashmir' },
  { code: '02', name: 'Himachal Pradesh' },
  { code: '03', name: 'Punjab' },
  { code: '04', name: 'Chandigarh', territory: true },
  { code: '05', name: 'Uttarakhand' },
  { code: '06', name: 'Haryana' },
  { code: '07', name: 'Delhi' },
  { code: '08', name: 'Rajasthan' },
  { code: '09', name: 'Uttar Pradesh' },
  { code: '10', name: 'Bihar' },
  { code: '11', name: 'Sikkim' },
  { code: '12', name: 'Arunachal Pradesh' },
  { code: '13', name: 'Nagaland' },
  { code: '14', name: 'Manipur' },
  { code: '15', name: 'Mizoram' },
  { code: '16', name: 'Tripura' },
  { code: '17', name: 'Meghalaya' },
  { code: '18', name: 'Assam' },
  { code: '19', name: 'West Bengal' },
  { code: '20', name: 'Jharkhand' },
  { code: '21', name: 'Odisha' },
  { code: '22', name: 'Chhattisgarh' },
  { code: '23', name: 'Madhya Pradesh' },
  { code: '24', name: 'Gujarat' },
  { code: '26', name: 'Dadra and Nagar Haveli and Daman and Diu', territory: true },
  { code: '27', name: 'Maharashtra' },
  { code: '29', name: 'Karnataka' },
  { code: '30', name: 'Goa' },
  { code: '31', name: 'Lakshadweep', territory: true },
  { code: '32', name: 'Kerala' },
  { code: '33', name: 'Tamil Nadu' },
  { code: '34', name: 'Puducherry' },
  { code: '35', name: 'Andaman and Nicobar Islands', territory: true },
  { code: '36', name: 'Telangana' },
  { code: '37', name: 'Andhra Pradesh' },
  { code: '38', name: 'Ladakh', territory: true },
  { code: '97', name: 'Other Territory', territory: true },
];

const STATE_BY_CODE = new Map(STATES.map((state) => [state.code, state]));

export const isStateCode = (code) => STATE_BY_CODE.has(code);
export const stateName = (code) => STATE_BY_CODE.get(code)?.name ?? '';
export const stateLabel = (code) => `${stateName(code)} (${code})`;

/** The state half of an intra-state tax is called UTGST in some Union Territories. */
export const stateTaxName = (code) => (STATE_BY_CODE.get(code)?.territory ? 'UTGST' : 'SGST');

// GST rates a document may use, in basis points (1800 is 18%). This table is the one place to
// change when the government changes a rate. A saved document keeps the rate it was made with.
// It follows the 56th GST Council changes (from 22 September 2025) and the tobacco change of
// 1 February 2026. The app does not decide which rate applies to your goods: check with your CA.
const BRICKS = ['6815', '6901', '6904', '6905'];
const PAN_MASALA_AND_TOBACCO = ['210690', '2401', '2402', '2403'];

export const RATE_RULES = [
  { rateBp: 0 },
  { rateBp: 25 },
  { rateBp: 150 },
  { rateBp: 300 },
  { rateBp: 500 },
  { rateBp: 600, hsn: BRICKS },
  { rateBp: 1200, until: '2025-09-21' },
  { rateBp: 1200, hsn: BRICKS },
  { rateBp: 1800 },
  { rateBp: 2800, until: '2025-09-21' },
  { rateBp: 2800, until: '2026-01-31', hsn: PAN_MASALA_AND_TOBACCO },
  { rateBp: 4000, from: '2025-09-22' },
];

/** The rates allowed on a document of this date, for this HSN or SAC code. */
export function ratesFor(date, hsnSac = '') {
  const allowed = RATE_RULES.filter(
    (rule) =>
      (!rule.from || date >= rule.from) && (!rule.until || date <= rule.until) && (!rule.hsn || rule.hsn.some((prefix) => hsnSac.startsWith(prefix))),
  );
  return [...new Set(allowed.map((rule) => rule.rateBp))].sort((a, b) => a - b);
}

/** Why a rate cannot be used, or '' when it can. */
export function rateProblem(rateBp, date, hsnSac) {
  const allowed = ratesFor(date, hsnSac);
  if (allowed.includes(rateBp)) return '';
  return `${rateBp / 100}% is not a GST rate for this code on this date. Choose ${allowed.map((rate) => `${rate / 100}%`).join(', ')}.`;
}

/** What a sale at 0% is. The GST returns show these apart. */
export const SUPPLY_CLASSES = [
  { code: 'nil', name: 'Nil rated' },
  { code: 'exempt', name: 'Exempt' },
  { code: 'non_gst', name: 'Not under GST' },
];

/** Unit quantity codes accepted in GSTR-1. NA is the code for services. */
export const UNITS = [
  { code: 'NOS', name: 'Numbers' },
  { code: 'PCS', name: 'Pieces' },
  { code: 'PRS', name: 'Pairs' },
  { code: 'BOX', name: 'Box' },
  { code: 'PAC', name: 'Packs' },
  { code: 'SET', name: 'Sets' },
  { code: 'DOZ', name: 'Dozens' },
  { code: 'KGS', name: 'Kilograms' },
  { code: 'GMS', name: 'Grams' },
  { code: 'LTR', name: 'Litres' },
  { code: 'MTR', name: 'Metres' },
  { code: 'SQF', name: 'Square feet' },
  { code: 'ROL', name: 'Rolls' },
  { code: 'BAG', name: 'Bags' },
  { code: 'OTH', name: 'Others' },
  { code: 'NA', name: 'Not applicable (service)' },
];

const GSTIN_CHARACTERS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const GSTIN_PATTERN = /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;

/** The 15th GSTIN character is a base-36 checksum of the first 14. */
export function gstinCheckCharacter(firstFourteen) {
  let sum = 0;
  for (let i = 0; i < 14; i += 1) {
    const product = GSTIN_CHARACTERS.indexOf(firstFourteen[i]) * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(product / 36) + (product % 36);
  }
  return GSTIN_CHARACTERS[(36 - (sum % 36)) % 36];
}

/** Returns a message that explains the problem, or null when the GSTIN is valid. */
export function gstinProblem(gstin) {
  if (gstin.length !== 15) return `A GSTIN has 15 characters. This one has ${gstin.length}.`;
  if (!GSTIN_PATTERN.test(gstin)) return 'This is not in GSTIN format, for example 27AAPFU0939F1ZV.';
  if (!isStateCode(gstin.slice(0, 2))) return `${gstin.slice(0, 2)} is not a GST state code.`;
  if (gstinCheckCharacter(gstin) !== gstin[14]) {
    return 'The last character does not match the rest. Check the GSTIN for a typing mistake.';
  }
  return null;
}

/** GSTR-1 table 5 limit: larger inter-state sales to unregistered buyers are listed one by one. */
export function largeB2cLimitPaise(invoiceDate) {
  return invoiceDate >= '2024-08-01' ? 1_00_000_00 : 2_50_000_00;
}

/** Rule 46: from this value an unregistered buyer's name and address must be on the invoice. */
export const B2C_ADDRESS_LIMIT_PAISE = 50_000_00;
