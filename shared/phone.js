// One spelling for every phone number: "+", the country code and the digits, as in +919876543210.
// The browser and the server use the same rules.

export const PHONE_HINT = 'A 10-digit Indian mobile number, or + and the country code.';

/** The stored form of a phone number, or null if it is not one. */
export function normalizePhone(text) {
  const typed = String(text ?? '').trim();
  if (!/^\+?[\d\s().-]+$/.test(typed)) return null;
  let digits = typed.replaceAll(/\D/g, '');
  let international = typed.startsWith('+');
  if (!international && digits.startsWith('00')) {
    digits = digits.slice(2);
    international = true;
  }
  if (!international) {
    // Without a country code only Indian mobile numbers are clear enough.
    const national = /^(?:0|91)?([6-9]\d{9})$/.exec(digits)?.[1];
    return national ? `+91${national}` : null;
  }
  if (digits.startsWith('91')) return /^91[6-9]\d{9}$/.test(digits) ? `+${digits}` : null;
  return /^[1-9]\d{7,14}$/.test(digits) ? `+${digits}` : null;
}
