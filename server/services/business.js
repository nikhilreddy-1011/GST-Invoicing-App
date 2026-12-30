import PDFDocument from 'pdfkit';
import { conflict, invalidField } from '../errors.js';
import { describeChanges, record } from './activity.js';

const lastFour = (value) => (value ? `ends in ${value.slice(-4)}` : '');
const yesNo = (value) => (value ? 'yes' : 'no');
const LOGGED_FIELDS = {
  name: ['Name'],
  gstin: ['GSTIN'],
  address: ['Address'],
  city: ['City'],
  pincode: ['PIN code'],
  phone: ['Phone'],
  email: ['Email'],
  bankName: ['Bank'],
  bankAccountName: ['Account name'],
  bankAccount: ['Account number', lastFour],
  bankIfsc: ['IFSC'],
  upiId: ['UPI ID'],
  invoicePrefix: ['Invoice prefix'],
  creditNotePrefix: ['Credit note prefix'],
  debitNotePrefix: ['Debit note prefix'],
  declaration: ['Declaration'],
  quotationPrefix: ['Quotation prefix'],
  hsnDigits: ['HSN digits'],
  roundToRupee: ['Round to rupee', yesNo],
  paymentDays: ['Days to pay'],
  terms: ['Terms'],
};

function toBusiness(row) {
  return {
    name: row.name,
    gstin: row.gstin,
    stateCode: row.state_code,
    address: row.address,
    city: row.city,
    pincode: row.pincode,
    phone: row.phone,
    email: row.email,
    bankName: row.bank_name,
    bankAccountName: row.bank_account_name,
    bankAccount: row.bank_account,
    bankIfsc: row.bank_ifsc,
    upiId: row.upi_id,
    invoicePrefix: row.invoice_prefix,
    creditNotePrefix: row.credit_note_prefix,
    debitNotePrefix: row.debit_note_prefix,
    declaration: row.declaration,
    quotationPrefix: row.quotation_prefix,
    lockedUntil: row.locked_until,
    hsnDigits: row.hsn_digits,
    roundToRupee: Boolean(row.round_to_rupee),
    paymentDays: row.payment_days,
    terms: row.terms,
    hasLogo: row.logo_type !== null,
    hasSignature: row.signature_type !== null,
  };
}

export async function getBusiness(db) {
  const row = await db.get('SELECT * FROM business WHERE id = 1');
  return row ? toBusiness(row) : null;
}

export async function requireBusiness(db) {
  const business = await getBusiness(db);
  if (!business) throw conflict('Add your business details in Settings before you create an invoice.');
  return business;
}

export async function saveBusiness(db, values) {
  return await db.transaction(async (tx) => {
    const before = await getBusiness(tx);
    // Fields a caller leaves out keep their stored value.
    const input = { debitNotePrefix: before?.debitNotePrefix || 'DBN', declaration: before?.declaration ?? '', ...values };
    // Invoices of one month must not fall under two registrations.
    if (before && before.stateCode !== input.gstin.slice(0, 2) && (await tx.get('SELECT 1 FROM invoices LIMIT 1'))) {
      throw invalidField(
        'gstin',
        'This GSTIN is registered in another state. Invoices already exist under the present one, so use a separate account for the other registration.',
      );
    }
    await tx.run(
      `INSERT INTO business (
       id, name, gstin, state_code, address, city, pincode, phone, email, bank_name, bank_account_name,
       bank_account, bank_ifsc, upi_id, invoice_prefix, credit_note_prefix, quotation_prefix, hsn_digits, round_to_rupee, payment_days, terms,
       debit_note_prefix, declaration
     ) VALUES (
       1, @name, @gstin, @stateCode, @address, @city, @pincode, @phone, @email, @bankName, @bankAccountName,
       @bankAccount, @bankIfsc, @upiId, @invoicePrefix, @creditNotePrefix, @quotationPrefix, @hsnDigits, @roundToRupee, @paymentDays, @terms,
       @debitNotePrefix, @declaration
     )
     ON CONFLICT (id) DO UPDATE SET
       name = excluded.name, gstin = excluded.gstin, state_code = excluded.state_code, address = excluded.address,
       city = excluded.city, pincode = excluded.pincode, phone = excluded.phone, email = excluded.email,
       bank_name = excluded.bank_name, bank_account_name = excluded.bank_account_name,
       bank_account = excluded.bank_account, bank_ifsc = excluded.bank_ifsc, upi_id = excluded.upi_id,
       invoice_prefix = excluded.invoice_prefix, credit_note_prefix = excluded.credit_note_prefix, quotation_prefix = excluded.quotation_prefix,
       hsn_digits = excluded.hsn_digits, round_to_rupee = excluded.round_to_rupee,
       payment_days = excluded.payment_days, terms = excluded.terms,
       debit_note_prefix = excluded.debit_note_prefix, declaration = excluded.declaration`,
      { ...input, stateCode: input.gstin.slice(0, 2), roundToRupee: input.roundToRupee ? 1 : 0 },
    );
    if (!before) await record(tx, 'Business details added', input.name);
    else {
      const changes = describeChanges(before, input, LOGGED_FIELDS);
      if (changes) await record(tx, 'Business details changed', input.name, changes);
    }
    return await getBusiness(tx);
  });
}

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff]);
// The two pictures a business can put on its documents.
const PICTURES = { logo: 'logo', signature: 'signature' };

/** The type comes from the file's own first bytes, not from its name. */
export async function savePicture(db, picture, bytes) {
  const column = PICTURES[picture];
  let type = null;
  if (bytes.subarray(0, 4).equals(PNG)) type = 'image/png';
  else if (bytes.subarray(0, 3).equals(JPEG)) type = 'image/jpeg';
  if (!type) throw invalidField(picture, 'Choose a PNG or JPEG image.');
  // A damaged file is refused now, not when a document that carries it is printed.
  try {
    const trial = new PDFDocument();
    trial.on('data', () => {});
    trial.image(bytes, 0, 0, { fit: [10, 10] });
    trial.end();
  } catch {
    throw invalidField(picture, 'This image is damaged. Choose another file.');
  }
  const saved = await db.run(`UPDATE business SET ${column} = ?, ${column}_type = ? WHERE id = 1`, [bytes, type]);
  if (saved.changes === 0) throw conflict(`Save your business details before you add a ${picture}.`);
}

export async function removePicture(db, picture) {
  const column = PICTURES[picture];
  await db.run(`UPDATE business SET ${column} = NULL, ${column}_type = NULL WHERE id = 1`);
}

export async function getPicture(db, picture) {
  const column = PICTURES[picture];
  const row = await db.get(`SELECT ${column} AS bytes, ${column}_type AS type FROM business WHERE id = 1`);
  return row?.bytes ? { bytes: row.bytes, type: row.type } : null;
}

export const saveLogo = (db, bytes) => savePicture(db, 'logo', bytes);
export const removeLogo = (db) => removePicture(db, 'logo');
export const getLogo = (db) => getPicture(db, 'logo');
