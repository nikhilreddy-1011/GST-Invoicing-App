// Rules about invoice documents that the PDF and the on-screen view share.
import { sumAmounts } from './tax.js';
import { formatDate } from './dates.js';
import { formatRupees, toDecimal } from './money.js';

export const COPY_LABELS = {
  original: 'Original for recipient',
  duplicate: 'Duplicate for transporter',
  triplicate: 'Triplicate for supplier',
};

/**
 * Only taxed items need a tax invoice, and only untaxed ones a bill of supply (rule 49).
 * A mix for a customer without a GSTIN is one "invoice-cum-bill of supply" (rule 46A).
 */
export function documentTitle(invoice) {
  const untaxed = invoice.lines.filter((line) => line.rateBp === 0).length;
  if (untaxed === invoice.lines.length) return 'Bill of supply';
  return untaxed > 0 && !invoice.customer.gstin ? 'Invoice-cum-bill of supply' : 'Tax invoice';
}

export function taxByRate(lines) {
  const rates = [...new Set(lines.map((line) => line.rateBp))].sort((a, b) => a - b);
  return rates.map((rateBp) => ({ rateBp, ...sumAmounts(lines.filter((line) => line.rateBp === rateBp)) }));
}

/** A UPI payment link for the amount still due, or null when the business has no UPI ID. */
export function upiLink(invoice) {
  if (!invoice.supplier.upiId) return null;
  const params = new URLSearchParams({
    pa: invoice.supplier.upiId,
    pn: invoice.supplier.name,
    am: toDecimal(invoice.balance),
    cu: 'INR',
    tn: invoice.number,
  });
  return `upi://pay?${params.toString().replaceAll('+', '%20')}`;
}

/** The text that goes with an invoice, by email or WhatsApp. The user can change it first. */
export function invoiceMessage(invoice) {
  const lines = [`Hello ${invoice.customer.name},`, ''];
  if (invoice.balance > 0) {
    lines.push(
      `Here is invoice ${invoice.number} of ${formatDate(invoice.invoiceDate)}. ${formatRupees(invoice.balance)} is due by ${formatDate(invoice.dueDate)}.`,
    );
    if (invoice.supplier.upiId) lines.push(`You can pay by UPI to ${invoice.supplier.upiId}.`);
  } else {
    lines.push(`Here is invoice ${invoice.number} of ${formatDate(invoice.invoiceDate)}. It is fully paid, thank you.`);
  }
  lines.push('', 'Thank you,', invoice.supplier.name);
  return lines.join('\n');
}
