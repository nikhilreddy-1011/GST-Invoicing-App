import { addMonths, financialYearStart } from '../../shared/dates.js';
import { listInvoices } from './invoices.js';

const TREND_MONTHS = 6;

/** Sales are taxable value (before GST) minus credit notes. */
const NET_SALES = `
  SELECT invoice_date AS date, customer_id, taxable FROM invoices WHERE status = 'issued'
  UNION ALL
  SELECT c.note_date, i.customer_id, -c.taxable FROM credit_notes c JOIN invoices i ON i.id = c.invoice_id WHERE c.status = 'issued'`;

export function getDashboard(db, today) {
  const month = today.slice(0, 7);
  const yearStart = financialYearStart(today);
  const salesBetween = (from, to) => db.prepare(`SELECT COALESCE(SUM(taxable), 0) AS n FROM (${NET_SALES}) WHERE date BETWEEN ? AND ?`).get(from, to).n;

  const dues = db
    .prepare(
      `SELECT COALESCE(SUM(b.balance), 0) AS total,
         COALESCE(SUM(CASE WHEN i.due_date < @today THEN b.balance END), 0) AS overdue,
         COUNT(CASE WHEN i.due_date < @today THEN 1 END) AS overdueCount
       FROM invoices i JOIN invoice_balances b ON b.invoice_id = i.id WHERE b.balance > 0`,
    )
    .get({ today });

  const trend = [];
  for (let back = TREND_MONTHS - 1; back >= 0; back -= 1) {
    const trendMonth = addMonths(month, -back);
    trend.push({ month: trendMonth, sales: salesBetween(`${trendMonth}-01`, `${trendMonth}-31`) });
  }

  return {
    today,
    yearStart,
    salesThisMonth: trend.at(-1).sales,
    salesThisYear: salesBetween(yearStart, today),
    receivedThisMonth: db.prepare('SELECT COALESCE(SUM(amount), 0) AS n FROM payments WHERE payment_date BETWEEN ? AND ?').get(`${month}-01`, today).n,
    due: dues.total,
    overdue: dues.overdue,
    overdueCount: dues.overdueCount,
    trend,
    topCustomers: db
      .prepare(
        `SELECT c.id, c.name, SUM(s.taxable) AS sales FROM (${NET_SALES}) s JOIN customers c ON c.id = s.customer_id
         WHERE s.date BETWEEN ? AND ? GROUP BY c.id HAVING SUM(s.taxable) > 0 ORDER BY sales DESC LIMIT 5`,
      )
      .all(yearStart, today),
    overdueInvoices: db
      .prepare(
        `SELECT i.id, i.number, i.customer_name AS customerName, i.due_date AS dueDate, b.balance
         FROM invoices i JOIN invoice_balances b ON b.invoice_id = i.id
         WHERE b.balance > 0 AND i.due_date < ? ORDER BY i.due_date LIMIT 6`,
      )
      .all(today),
    recentInvoices: listInvoices(db, { page: 1 }, today).rows.slice(0, 6),
  };
}
