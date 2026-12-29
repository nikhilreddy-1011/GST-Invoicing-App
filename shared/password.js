// Rules for new passwords. The browser shows them while typing and the server enforces them.

import { normalizePhone } from './phone.js';

export const MIN_PASSWORD_LENGTH = 10;

/** Long passwords that attackers try first. Shorter ones are already refused by the length rule. */
const COMMON = [
  '1234567890',
  '12345678910',
  '0123456789',
  '9876543210',
  '0987654321',
  'password12',
  'password123',
  'password1234',
  'passw0rd123',
  'qwertyuiop',
  'qwerty12345',
  'qwerty123456',
  '1q2w3e4r5t',
  '1qaz2wsx3edc',
  'asdfghjkl1',
  'zxcvbnm123',
  'iloveyou123',
  'welcome123',
  'welcome1234',
  'admin12345',
  'admin123456',
  'administrator',
  'letmein123',
  'changeme123',
  'abcdefghij',
  'abc1234567',
  'abcd123456',
  'india12345',
  'india@12345',
  'bharat12345',
  'krishna123',
  'password@123',
  'welcome@123',
  'admin@12345',
  'qwerty@123',
  'test123456',
  'secret1234',
  'football123',
  'cricket123',
  'computer123',
];

/** Returns a message that explains the problem, or null when the password may be used. */
export function passwordProblem(password, { username = '', email = '', phone = '' } = {}) {
  const lower = password.toLowerCase();
  if (email && lower === email.trim().toLowerCase()) return 'Do not use your email address as the password.';
  // In any spelling: with spaces, hyphens, a leading 0 or the country code.
  const number = phone && normalizePhone(phone);
  if (number && normalizePhone(password) === number) return 'Do not use your phone number as the password.';
  if (password.length < MIN_PASSWORD_LENGTH) return `Use at least ${MIN_PASSWORD_LENGTH} characters.`;
  if (COMMON.includes(lower)) return 'This password is on lists that attackers try first. Choose another one.';
  if (new Set(lower).size < 5) return 'Use more different characters.';
  for (const personal of [username, email.split('@')[0]]) {
    if (personal.length >= 4 && lower.includes(personal.toLowerCase())) return 'Do not use your username or email in the password.';
  }
  return null;
}

/** 0 to 4, only as a hint for the person who is typing. Length counts most. */
export function passwordStrength(password, person) {
  if (!password) return 0;
  if (passwordProblem(password, person)) return 1;
  const kinds = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z\d]/].filter((pattern) => pattern.test(password)).length;
  if (password.length >= 16 || (password.length >= 13 && kinds >= 3)) return 4;
  return password.length >= 13 || kinds >= 3 ? 3 : 2;
}
