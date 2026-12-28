import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { creditNoteDeadline, financialYear, formatDate, isRealDate, todayInIndia, addMonths } from '../shared/dates.js';
import { gstinProblem, stateTaxName } from '../shared/gst.js';
import { formatAmount, formatScaled, mulDivRound, parsePaise, parseQuantity } from '../shared/money.js';
import { calculateInvoice, calculateLine, roundOffFor } from '../shared/tax.js';
import { amountInWords } from '../shared/words.js';
import { creditLine } from '../server/services/creditNotes.js';
import { line } from './helpers.js';

describe('GSTIN', () => {
  it('accepts a valid number', () => assert.equal(gstinProblem('27AAPFU0939F1ZV'), null));
  it('catches one wrong character through the checksum', () => assert.match(gstinProblem('27AAPFU0938F1ZV'), /typing mistake/));
  it('catches swapped digits', () => assert.match(gstinProblem('27AAPFU9039F1ZV'), /typing mistake/));
  it('explains a wrong length', () => assert.match(gstinProblem('27AAPFU'), /has 7/));
  it('rejects an unknown state code', () => assert.match(gstinProblem('99AAPFU0939F1ZV'), /not a GST state code/));
  it('rejects a wrong format', () => assert.match(gstinProblem('27AAPF10939F1ZV'), /format/));
});

describe('Money', () => {
  it('groups digits the Indian way', () => {
    assert.equal(formatAmount(1234567890), '1,23,45,678.90');
    assert.equal(formatAmount(99999), '999.99');
    assert.equal(formatAmount(-5), '-0.05');
  });
  it('reads typed amounts without floating point errors', () => {
    assert.equal(parsePaise('1,250.5'), 125050);
    assert.equal(parsePaise('0.29'), 29);
    assert.equal(parseQuantity('2.375'), 2375);
  });
  it('refuses text that is not a plain amount', () => {
    for (const text of ['', '-5', '1.234', 'abc', '1e5']) assert.equal(parsePaise(text), null, text);
  });
  it('writes a value back the way it was typed', () => assert.equal(formatScaled(1250, 2), '12.5'));
  it('rounds half up, also for numbers beyond the safe integer range', () => {
    assert.equal(mulDivRound(5, 1, 10), 1);
    assert.equal(mulDivRound(4, 1, 10), 0);
    assert.equal(mulDivRound(1_000_000_000, 1_000_000_000, 1_000_000_000), 1_000_000_000);
  });
});

describe('Tax calculation', () => {
  it('splits tax into CGST and SGST within the state', () => {
    const result = calculateLine(line({ pricePaise: 100000 }), false);
    assert.deepEqual([result.cgst, result.sgst, result.igst, result.total], [9000, 9000, 0, 118000]);
  });
  it('charges IGST between states', () => {
    const result = calculateLine(line({ pricePaise: 100000 }), true);
    assert.deepEqual([result.cgst, result.sgst, result.igst, result.total], [0, 0, 18000, 118000]);
  });
  it('takes a percent discount off before tax', () => {
    const result = calculateLine(line({ qtyMilli: 2500, pricePaise: 19999, discountValue: 750 }), false);
    // 2.5 x 199.99 = 499.975, so 499.98. 7.5% is 37.4985, so 37.50. 9% of 462.48 is 41.6232.
    assert.deepEqual([result.gross, result.discount, result.taxable, result.cgst, result.total], [49998, 3750, 46248, 4162, 54572]);
  });
  it('takes a rupee discount off before tax', () => {
    const result = calculateLine(line({ discountType: 'amount', discountValue: 1500 }), true);
    assert.deepEqual([result.taxable, result.igst], [8500, 1530]);
  });
  it('keeps CGST and SGST equal when half the tax is a fraction of a paisa', () => {
    const result = calculateLine(line({ pricePaise: 50, rateBp: 500 }), false);
    assert.deepEqual([result.cgst, result.sgst], [1, 1]);
  });
  it('handles the 0.25% rate', () => assert.equal(calculateLine(line({ pricePaise: 1000000, rateBp: 25 }), false).cgst, 1250));
  it('rounds the invoice to the nearest rupee and shows the difference', () => {
    assert.equal(roundOffFor(10050), 50);
    assert.equal(roundOffFor(10049), -49);
    const invoice = calculateInvoice([line({ pricePaise: 9999 })], { isInterState: true, roundToRupee: true });
    assert.deepEqual([invoice.taxable, invoice.igst, invoice.roundOff, invoice.total], [9999, 1800, 1, 11800]);
  });
  it('keeps exact paise when rounding is off', () => {
    const invoice = calculateInvoice([line({ pricePaise: 9999 })], { isInterState: true, roundToRupee: false });
    assert.deepEqual([invoice.roundOff, invoice.total], [0, 11799]);
  });
});

describe('Credited part of a line', () => {
  it('adds up to exactly the invoiced amounts after several parts', () => {
    const original = { qtyMilli: 3000, taxable: 10000, cgst: 901, sgst: 901, igst: 0 };
    const credited = { qtyMilli: 0, taxable: 0, cgst: 0, sgst: 0, igst: 0 };
    for (let i = 0; i < 3; i += 1) {
      const part = creditLine(original, 1000, credited);
      credited.qtyMilli += 1000;
      for (const field of ['taxable', 'cgst', 'sgst', 'igst']) credited[field] += part[field];
    }
    assert.deepEqual(credited, original);
  });
});

describe('Dates', () => {
  it('changes the financial year on 1 April', () => {
    assert.equal(financialYear('2026-03-31'), '25-26');
    assert.equal(financialYear('2026-04-01'), '26-27');
    assert.equal(financialYear('2099-12-31'), '99-00');
  });
  it('uses the Indian date, not the server date', () => {
    assert.equal(todayInIndia(new Date('2026-12-31T19:00:00Z')), '2027-01-01');
  });
  it('knows real dates', () => {
    assert.equal(isRealDate('2028-02-29'), true);
    assert.equal(isRealDate('2026-02-29'), false);
  });
  it('gives the last day to reduce tax by credit note', () => assert.equal(creditNoteDeadline('2027-02-10'), '2027-11-30'));
  it('moves across a year', () => assert.equal(addMonths('2026-01', -1), '2025-12'));
  it('writes dates for people', () => assert.equal(formatDate('2026-12-05'), '05 Dec 2026'));
});

describe('Amount in words', () => {
  const cases = {
    0: 'Rupees Zero Only',
    100: 'Rupees One Only',
    1105: 'Rupees Eleven and Five Paise Only',
    10000000: 'Rupees One Lakh Only',
    12345678905: 'Rupees Twelve Crore Thirty Four Lakh Fifty Six Thousand Seven Hundred Eighty Nine and Five Paise Only',
  };
  for (const [paise, words] of Object.entries(cases)) it(words, () => assert.equal(amountInWords(Number(paise)), words));
});

it('Union Territories without their own legislature use UTGST', () => {
  assert.equal(stateTaxName('04'), 'UTGST');
  assert.equal(stateTaxName('07'), 'SGST');
});
