import { z } from 'zod';
import { financialYearRange, isRealDate, PERIOD } from '../shared/dates.js';
import { gstinProblem, isStateCode, UNITS } from '../shared/gst.js';
import { MIN_PASSWORD_LENGTH, passwordProblem } from '../shared/password.js';
import { normalizePhone } from '../shared/phone.js';
import { AppError, invalidField } from './errors.js';

const MAX_PAISE = 10_00_00_000_00; // Rs 10 crore for a single price, discount or payment
const MAX_LINES = 200;

const required = (label, max = 200) =>
  z
    .string({ error: `Enter ${label}.` })
    .trim()
    .min(1, `Enter ${label}.`)
    .max(max, `Use at most ${max} characters.`);
const optional = (max = 200) => z.string().trim().max(max, `Use at most ${max} characters.`).default('');
const optionalPattern = (pattern, message) => optional().refine((text) => text === '' || pattern.test(text), message);

const id = (label) =>
  z
    .number({ error: `Choose ${label}.` })
    .int()
    .positive(`Choose ${label}.`);
const paise = (label) =>
  z
    .number({ error: `Enter ${label}.` })
    .int(`Enter ${label}.`)
    .min(0, `Enter ${label}.`)
    .max(MAX_PAISE, 'This amount is too large.');
const quantity = z.number({ error: 'Enter a quantity.' }).int().positive('Enter a quantity above 0.').max(1_000_000_000, 'This quantity is too large.');
const rate = z.number({ error: 'Choose a tax rate.' }).int().min(0).max(10000, 'The tax rate cannot be above 100%.');
const date = (label) => z.string({ error: `Choose ${label}.` }).refine(isRealDate, `Choose ${label}.`);
const stateCode = z.string({ error: 'Choose a state.' }).refine(isStateCode, 'Choose a state.');
const hsn = z
  .string({ error: 'Enter an HSN or SAC code.' })
  .trim()
  .regex(/^(\d{4}|\d{6}|\d{8})$/, 'An HSN or SAC code has 4, 6 or 8 digits.');
const supplyClass = z.enum(['', 'nil', 'exempt', 'non_gst'], { error: 'Choose the 0% type.' }).default('');

const unit = z.enum(
  UNITS.map((entry) => entry.code),
  { error: 'Choose a unit.' },
);

const checkGstin = (value, context) => {
  const problem = gstinProblem(value);
  if (problem) context.addIssue({ code: 'custom', message: problem });
};
const gstin = z.string({ error: 'Enter the GSTIN.' }).trim().toUpperCase().superRefine(checkGstin);
const optionalGstin = z
  .string()
  .trim()
  .toUpperCase()
  .default('')
  .superRefine((value, context) => {
    if (value) checkGstin(value, context);
  });

const pincode = /^[1-9]\d{5}$/;
const phone = /^\+?[\d\s-]{8,16}$/;
const email = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const contact = {
  phone: optionalPattern(phone, 'Enter a valid phone number.'),
  email: optionalPattern(email, 'Enter a valid email address.'),
};
const prefix = (label) =>
  z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z0-9-]{1,4}$/, `The ${label} prefix has 1 to 4 letters, digits or hyphens.`)
    // Kept for the new number series that a data recovery starts.
    .refine((value) => !/^[RCQD]-/.test(value), `The ${label} prefix cannot start with R-, C-, Q- or D-.`);

const emailAddress = z
  .string({ error: 'Enter your email address.' })
  .trim()
  .toLowerCase()
  .max(254, 'This email address is too long.')
  .pipe(z.email('Enter a valid email address, for example name@company.com.'));
const newPassword = z
  .string({ error: 'Enter a password.' })
  .min(MIN_PASSWORD_LENGTH, `Use at least ${MIN_PASSWORD_LENGTH} characters.`)
  .max(200, 'Use at most 200 characters.');
const username = z
  .string({ error: 'Enter a username.' })
  .trim()
  .regex(/^[\p{L}\p{M}\d._-]{3,40}$/u, 'Use 3 to 40 letters, digits, dots, hyphens or underscores, without spaces.');
const login = required('your email address or phone number', 254);
const fullName = required('your full name', 100);
const phoneNumber = required('your phone number', 30).transform((text, context) => {
  const stored = normalizePhone(text);
  if (stored) return stored;
  context.addIssue({ code: 'custom', message: 'Enter a 10-digit mobile number, or start with + and the country code.' });
  return z.NEVER;
});
// Fast2SMS sends to Indian mobile numbers only.
const smsPhone = phoneNumber.refine((phone) => phone.startsWith('+91'), 'SMS codes can only be sent to Indian mobile numbers (+91).');
const challenge = z.string().max(100);
const code = z
  .string({ error: 'Enter the code.' })
  .trim()
  .regex(/^\d{6}$/, 'The code has 6 digits.');

const checkPassword = (value, context) => {
  const problem = passwordProblem(value.password, value);
  if (problem) context.addIssue({ code: 'custom', path: ['password'], message: problem });
};
export const signUpSchema = z
  .object({
    fullName,
    email: emailAddress,
    phone: smsPhone,
    password: newPassword,
    confirmPassword: z.string({ error: 'Enter the password again.' }).min(1, 'Enter the password again.').max(200),
    loadSample: z.boolean().default(false),
  })
  .superRefine(checkPassword)
  // `when` makes this run even while other fields are still wrong, so every problem is shown at once.
  .refine((value) => value.password === value.confirmPassword, {
    path: ['confirmPassword'],
    message: 'The two passwords do not match.',
    when: () => true,
  });
/** The first account made from ADMIN_* settings. It adds its name and phone after signing in. */
export const adminSchema = z
  .object({ username, email: emailAddress, password: newPassword })
  .superRefine(checkPassword);
export const profileSchema = z.object({ fullName });
export const codeSchema = z.object({ challenge, code });
export const resendSchema = z.object({ challenge });

export const loginSchema = z.object({
  login,
  password: z.string({ error: 'Enter your password.' }).min(1, 'Enter your password.').max(200),
  remember: z.boolean().default(false),
});

export const recoverSchema = z.object({ login, recoveryCode: required('your recovery code', 60), newPassword });
const token = z.string({ error: 'This link is not complete.' }).max(100);
export const resetRequestSchema = z.object({ email: emailAddress });
export const resetTokenSchema = z.object({ token });
export const resetSchema = z.object({ token, newPassword });
// Asked for only when an old account gets an address that it did not have.
const optionalRecoveryCode = z.string().trim().max(60).default('');
export const loginEmailSchema = z.object({ ticket: challenge, email: emailAddress, recoveryCode: optionalRecoveryCode });

const currentPassword = z.string({ error: 'Enter your current password.' }).min(1, 'Enter your current password.').max(200);
export const passwordSchema = z.object({ currentPassword, newPassword });
export const confirmSchema = z.object({ currentPassword });
export const emailSchema = z.object({ email: emailAddress, currentPassword, recoveryCode: optionalRecoveryCode });
export const phoneSchema = z.object({ phone: smsPhone, currentPassword });
export const sendInvoiceSchema = z.object({ to: emailAddress, message: optional(1000) });

/** Throws when a new password breaks a rule that also depends on whose password it is. */
export function checkNewPassword(password, person) {
  const problem = passwordProblem(password, person);
  if (problem) throw invalidField('newPassword', problem);
}

export const businessSchema = z
  .object({
    name: required('the business name'),
    gstin,
    address: required('the address', 300),
    city: required('the city', 100),
    pincode: z.string({ error: 'Enter the PIN code.' }).trim().regex(pincode, 'A PIN code has 6 digits.'),
    ...contact,
    bankName: optional(100),
    bankAccountName: optional(100),
    bankAccount: optionalPattern(/^\d{6,18}$/, 'An account number has 6 to 18 digits.'),
    bankIfsc: z
      .string()
      .trim()
      .toUpperCase()
      .default('')
      .refine((text) => text === '' || /^[A-Z]{4}0[A-Z0-9]{6}$/.test(text), 'An IFSC looks like HDFC0001234.'),
    upiId: optionalPattern(/^[\w.-]{2,}@[A-Za-z][\w.-]+$/, 'A UPI ID looks like name@bank.'),
    invoicePrefix: prefix('invoice'),
    creditNotePrefix: prefix('credit note'),
    debitNotePrefix: prefix('debit note').default('DBN'),
    declaration: optional(500),
    quotationPrefix: prefix('quotation').default('QTN'),
    hsnDigits: z.union([z.literal(4), z.literal(6)], { error: 'Choose 4 or 6 digits.' }),
    roundToRupee: z.boolean(),
    paymentDays: z.number({ error: 'Enter the number of days.' }).int().min(0, 'Enter 0 to 365 days.').max(365, 'Enter 0 to 365 days.'),
    terms: optional(1000),
  })
  .refine((value) => value.invoicePrefix !== value.creditNotePrefix, {
    path: ['creditNotePrefix'],
    message: 'Use a different prefix from invoices.',
  })
  .refine((value) => ![value.invoicePrefix, value.creditNotePrefix, value.quotationPrefix].includes(value.debitNotePrefix), {
    path: ['debitNotePrefix'],
    message: 'Use a different prefix from the other documents.',
  })
  .refine((value) => ![value.invoicePrefix, value.creditNotePrefix].includes(value.quotationPrefix), {
    path: ['quotationPrefix'],
    message: 'Use a different prefix from invoices and credit notes.',
  });

export const customerSchema = z
  .object({
    name: required('the customer name'),
    gstin: optionalGstin,
    stateCode,
    address: optional(300),
    city: optional(100),
    pincode: optionalPattern(pincode, 'A PIN code has 6 digits.'),
    ...contact,
    // Left undefined by an older screen, so that saving a customer never clears it.
    supplyLocation: z.enum(['', 'india', 'sez', 'overseas'], { error: 'Choose where this customer is.' }).optional(),
  })
  .refine((value) => !value.gstin || value.gstin.slice(0, 2) === value.stateCode, {
    path: ['stateCode'],
    message: 'The state must match the first two digits of the GSTIN.',
  })
  .refine((value) => !value.gstin || value.address, {
    path: ['address'],
    message: 'A customer with a GSTIN needs an address, because it must appear on the invoice.',
  });

export const itemSchema = z
  .object({
    name: required('the item name'),
    kind: z.enum(['goods', 'service'], { error: 'Choose goods or service.' }),
    hsnSac: hsn,
    unit,
    pricePaise: paise('a price'),
    rateBp: rate,
    description: optional(300),
    supplyClass,
  })
  .refine((value) => value.kind === 'goods' || value.hsnSac.startsWith('99'), {
    path: ['hsnSac'],
    message: 'A SAC code for a service starts with 99.',
  })
  .refine((value) => value.kind === 'service' || !value.hsnSac.startsWith('99'), {
    path: ['hsnSac'],
    message: 'Codes starting with 99 are for services. Enter the HSN code of the goods.',
  })
  .refine((value) => value.kind === 'service' || value.unit !== 'NA', { path: ['unit'], message: 'Choose a unit for goods.' });

const invoiceLine = z.object({
  itemId: z.number().int().positive().nullable().default(null),
  description: required('a description', 300),
  hsnSac: hsn,
  unit,
  qtyMilli: quantity,
  pricePaise: paise('a price'),
  discountType: z.enum(['percent', 'amount']),
  discountValue: paise('a discount'),
  rateBp: rate,
  supplyClass,
  // Why the user confirms a rate that the app could not verify. Required only for such a rate.
  confirmReason: optional(300),
});

const documentFields = {
  // Empty means the question was not answered, which stops the document from being saved.
  reverseCharge: z.enum(['', 'no', 'yes'], { error: 'Say whether reverse charge applies.' }).default(''),
  // A discount on the whole document, shared among its lines before tax.
  discountType: z.enum(['percent', 'amount']).default('amount'),
  discountValue: paise('a discount').default(0),
  customerId: id('a customer'),
  placeOfSupply: stateCode,
  shipTo: optional(300),
  notes: optional(500),
  terms: optional(1000),
  lines: z.array(invoiceLine).min(1, 'Add at least one item.').max(MAX_LINES, `A document can have at most ${MAX_LINES} lines.`),
};
export const invoiceSchema = z.object({
  ...documentFields,
  invoiceDate: date('an invoice date'),
  dueDate: date('a due date'),
  quotationId: z.number().int().positive().nullable().default(null),
});
export const invoiceDateSchema = z.object({ date: date('an invoice date'), except: z.coerce.number().int().min(0).default(0) });
export const invoiceUpdateSchema = invoiceSchema.extend({
  reason: required('a reason for the change', 300),
  revision: z.number().int().min(0),
});
export const quotationSchema = z.object({ ...documentFields, quotationDate: date('a quotation date'), validUntil: date('a last day') });
export const quotationStatusSchema = z.object({ status: z.enum(['open', 'accepted', 'declined']) });
export const lockSchema = z.object({ lockedUntil: z.union([z.literal(''), date('a day')]) });

export const cancelSchema = z.object({ reason: required('a reason', 300) });

const onceEach = (lines) => new Set(lines.map((line) => line.invoiceLineId)).size === lines.length;
const lineId = z.number().int().positive();
const extraAmount = paise('an amount').min(1, 'Enter an amount above 0.');

export const creditNoteSchema = z.object({
  invoiceId: id('an invoice'),
  noteDate: date('a date'),
  reason: required('a reason', 300),
  // 'return' credits a quantity, 'value' takes an amount off the price.
  kind: z.enum(['return', 'value']).default('return'),
  lines: z
    .array(z.object({ invoiceLineId: lineId, qtyMilli: quantity.optional(), amountPaise: extraAmount.optional() }))
    .min(1, 'Enter a quantity or an amount for at least one item.')
    .max(MAX_LINES)
    .refine(onceEach, 'List each item only once.'),
});

export const debitNoteSchema = z.object({
  invoiceId: id('an invoice'),
  noteDate: date('a date'),
  reason: required('a reason', 300),
  lines: z
    .array(z.object({ invoiceLineId: lineId, amountPaise: extraAmount }))
    .min(1, 'Enter an amount for at least one item.')
    .max(MAX_LINES)
    .refine(onceEach, 'List each item only once.'),
  // Needed only when the invoice is one this app no longer supports.
  originalTreatmentConfirmed: z.boolean().default(false),
});

export const paymentSchema = z.object({
  invoiceId: id('an invoice'),
  paymentDate: date('a payment date'),
  amountPaise: paise('an amount').min(1, 'Enter an amount above 0.'),
  mode: z.enum(['upi', 'bank', 'cash', 'cheque', 'card'], { error: 'Choose how the money was received.' }),
  reference: optional(100),
  // Set when the user confirms that a repeated reference is a different payment.
  allowDuplicate: z.boolean().default(false),
});

export const refundSchema = z.object({
  creditNoteId: id('a credit note'),
  refundDate: date('a refund date'),
  amountPaise: paise('an amount').min(1, 'Enter an amount above 0.'),
  mode: z.enum(['upi', 'bank', 'cash', 'cheque', 'card'], { error: 'Choose how the money was returned.' }),
  reference: optional(100),
});

export const issuedNumbersSchema = z
  .array(
    z.object({
      document: z.enum(['invoice', 'credit_note', 'debit_note']),
      fy: z.string().regex(/^\d{2}-\d{2}$/),
      last: z.number({ error: 'Enter a number.' }).int('Enter a whole number.').min(0).max(99999, 'Enter at most 99999.'),
    }),
  )
  .max(100);

export const nextNumberSchema = z.object({
  nextNumber: z.number({ error: 'Enter a number.' }).int('Enter a whole number.').min(1, 'Enter 1 or more.').max(99999, 'Enter at most 99999.'),
});

const filterDate = z.string().refine(isRealDate, 'This date is not valid.').optional();
const fy = z.union([z.literal(''), z.string().regex(/^\d{2}-\d{2}$/, 'Choose a financial year.')]).optional();
/** A chosen financial year narrows the date range to it. */
const withYear = ({ fy: year, ...filters }) => {
  if (!year) return filters;
  const range = financialYearRange(year);
  return {
    ...filters,
    from: filters.from && filters.from > range.from ? filters.from : range.from,
    to: filters.to && filters.to < range.to ? filters.to : range.to,
  };
};
const page = z.coerce.number().int().min(1).default(1);
const text = z.string().trim().max(100).default('');

export const invoiceFilterSchema = z
  .object({
    q: text,
    status: z.enum(['', 'unpaid', 'part-paid', 'overdue', 'paid', 'credited', 'refund-due', 'cancelled']).default(''),
    from: filterDate,
    to: filterDate,
    fy,
    customerId: z.coerce.number().int().positive().optional(),
    page,
  })
  .transform(withYear);
export const quotationFilterSchema = z
  .object({
    q: text,
    status: z.enum(['', 'open', 'accepted', 'declined', 'expired', 'invoiced']).default(''),
    from: filterDate,
    to: filterDate,
    fy,
    page,
  })
  .transform(withYear);
export const pageSchema = z.object({ page });
export const documentFilterSchema = z.object({ q: text, from: filterDate, to: filterDate, fy, page }).transform(withYear);
export const dashboardSchema = z.object({ from: filterDate, to: filterDate, fy }).transform(withYear);
export const listFilterSchema = z.object({
  q: text,
  archived: z.enum(['0', '1']).default('0'),
  state: z.string().max(2).default(''),
  registration: z.enum(['', 'registered', 'unregistered']).default(''),
});
export const monthSchema = z.string({ error: 'Choose a month.' }).regex(PERIOD, 'Choose a month, a quarter or a financial year.');
export const reportSchema = z.object({ from: filterDate, to: filterDate, fy, customerId: z.coerce.number().int().positive().optional() }).transform(withYear);
export const idSchema = z
  .string()
  .regex(/^[1-9]\d{0,14}$/)
  .transform(Number);

/** Parse input or throw an AppError with one message for each wrong field. */
export function parse(schema, input) {
  const result = schema.safeParse(input);
  if (result.success) return result.data;
  const fields = {};
  for (const issue of result.error.issues) {
    fields[issue.path.join('.')] ??= issue.message;
  }
  const messages = Object.values(fields);
  const summary = messages.length === 1 ? messages[0] : `${messages.length} fields need attention.`;
  throw new AppError(400, summary, fields);
}


