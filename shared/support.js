// Transactions this app does not support. It refuses to work out tax for them, because their GST
// depends on facts it does not record. Matching errs towards refusing.

export const UNSUPPORTED = {
  realEstate:
    'UNSUPPORTED: real-estate and construction supplies (service codes starting 9954 or 9972). Their tax depends on the project and on the value of land, which this app does not record. Ask your accountant to prepare this document.',
  tobacco:
    'UNSUPPORTED: tobacco and pan masala, including tax on the retail sale price. This app cannot work out their tax. Ask your accountant to prepare this document.',
  tobaccoCode:
    'UNSUPPORTED as entered: code 2106 includes pan masala. Enter the full 8-digit code, so the app can tell whether this is pan masala.',
  exportSez:
    'UNSUPPORTED: exports and supplies to SEZ units or developers. They are zero-rated and need declarations this app does not produce. Ask your accountant to prepare this document.',
  reverseCharge:
    'UNSUPPORTED: supplies under reverse charge, where the buyer pays the tax. Ask your accountant to prepare this document.',
};

export const SUPPLY_LOCATIONS = [
  { code: 'india', name: 'In India (not an SEZ)' },
  { code: 'sez', name: 'SEZ unit or developer' },
  { code: 'overseas', name: 'Outside India' },
];

const TOBACCO_WORDS = /\b(pan[\s-]*masala|gutkh?a|tobacco|cigarettes?|cigars?|cigarillos?|bee?dis?|biris?|zarda|khaini|hookah|snuff)\b/i;

/** The unsupported category of an item or line, or '' when there is none. */
export function goodsCategory({ hsnSac = '', description = '', name = '' }) {
  if (/^99(54|72)/.test(hsnSac)) return 'realEstate';
  if (hsnSac.startsWith('24') || hsnSac === '21069020') return 'tobacco';
  if (!hsnSac.startsWith('99') && TOBACCO_WORDS.test(`${name} ${description}`)) return 'tobacco';
  if (hsnSac === '2106' || hsnSac === '210690') return 'tobaccoCode';
  return '';
}

export const isOverseasOrSez = (supplyLocation) => supplyLocation === 'sez' || supplyLocation === 'overseas';

/**
 * Tax on pan masala and most tobacco follows the retail sale price from 1 February 2026, so an
 * extra amount on the selling price says nothing about the extra tax. Biris are not covered.
 */
export const taxedOnRetailPrice = (line, invoiceDate) =>
  invoiceDate >= '2026-02-01' && goodsCategory(line) === 'tobacco' && !/^240319(21|29)$/.test(line.hsnSac);
