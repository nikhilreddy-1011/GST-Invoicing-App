import { addMonths, financialYearStart } from '../../shared/dates.js';
import { listInvoices } from './invoices.js';

const TREND_MONTHS = 6;

/** Sales are taxable value (before GST) minus credit notes. */
const NET_SALES = `
  SELECT invoice_date AS date, customer_id, taxable FROM invoices WHERE status = 'issued'
  UNION ALL
  SELECT c.note_date, i.customer_id, -c.taxable FROM credit_notes c JOIN invoices i ON i.id = c.invoice_id WHERE c.status = 'issued'
  UNION ALL
  SELECT d.note_date, i.customer_id, d.taxable FROM debit_notes d JOIN invoices i ON i.id = d.invoice_id WHERE d.status = 'issued'`;

/** `period` chooses what the sales, paid and unpaid figures and the top customers cover: by default this financial year. */
export async function getDashboard(db, today, period = {}) {
  return await db.read(async (tx) => {
    const month = today.slice(0, 7);
    const yearStart = financialYearStart(today);
    const from = period.from ?? yearStart;
    const to = period.to ?? today;
    const salesBetween = async (from, to) =>
      (await tx.get(`SELECT COALESCE(SUM(taxable), 0) AS n FROM (${NET_SALES}) WHERE date BETWEEN ? AND ?`, [from, to])).n;

    const dues = await tx.get(
      `SELECT COALESCE(SUM(b.balance), 0) AS total,
         COALESCE(SUM(CASE WHEN i.due_date < @today THEN b.balance END), 0) AS overdue,
         COUNT(CASE WHEN i.due_date < @today THEN 1 END) AS overdueCount
       FROM invoices i JOIN invoice_balances b ON b.invoice_id = i.id WHERE b.balance > 0`,
      { today },
    );

    const trend = [];
    for (let back = TREND_MONTHS - 1; back >= 0; back -= 1) {
      const trendMonth = addMonths(month, -back);
      trend.push({ month: trendMonth, sales: await salesBetween(`${trendMonth}-01`, `${trendMonth}-31`) });
    }

    // Invoices of the chosen days, by what is still to be paid on them now.
    const inPeriod = await tx.get(
      `SELECT COUNT(CASE WHEN b.balance <= 0 THEN 1 END) AS paidCount,
         COALESCE(SUM(CASE WHEN b.balance <= 0 THEN i.total + b.debited - b.credited END), 0) AS paidTotal,
         COUNT(CASE WHEN b.balance > 0 THEN 1 END) AS unpaidCount,
         COALESCE(SUM(CASE WHEN b.balance > 0 THEN b.balance END), 0) AS unpaidTotal
       FROM invoices i JOIN invoice_balances b ON b.invoice_id = i.id
       WHERE i.status = 'issued' AND i.invoice_date BETWEEN ? AND ?`,
      [from, to],
    );

    return {
      today,
      yearStart,
      period: { from, to, sales: await salesBetween(from, to), ...inPeriod },
      salesThisMonth: trend.at(-1).sales,
      salesThisYear: await salesBetween(yearStart, today),
      receivedThisMonth: (
        await tx.get("SELECT COALESCE(SUM(amount), 0) AS n FROM payments WHERE voided_at = '' AND payment_date BETWEEN ? AND ?", [`${month}-01`, today])
      ).n,
      due: dues.total,
      overdue: dues.overdue,
      overdueCount: dues.overdueCount,
      trend,
      topCustomers: await tx.all(
        `SELECT c.id, c.name, SUM(s.taxable) AS sales FROM (${NET_SALES}) s JOIN customers c ON c.id = s.customer_id
         WHERE s.date BETWEEN ? AND ? GROUP BY c.id HAVING SUM(s.taxable) > 0 ORDER BY sales DESC LIMIT 5`,
        [from, to],
      ),
      overdueInvoices: await tx.all(
        `SELECT i.id, i.number, i.customer_name AS customerName, i.due_date AS dueDate, b.balance
         FROM invoices i JOIN invoice_balances b ON b.invoice_id = i.id
         WHERE b.balance > 0 AND i.due_date < ? ORDER BY i.due_date LIMIT 6`,
        [today],
      ),
      recentInvoices: (await listInvoices(tx, { page: 1 }, today)).rows.slice(0, 6),
    };
  });
}
