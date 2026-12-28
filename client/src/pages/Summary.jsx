import { useSearchParams } from 'react-router-dom';
import { CircleCheck, Download } from 'lucide-react';
import { useLoad, useTitle } from '../hooks.js';
import { Empty, Loaded, PageHeader } from '../components/display.jsx';
import { ReportTable } from '../components/ReportTable.jsx';
import { MonthLock } from '../components/MonthLock.jsx';
import { formatMonth, todayInIndia } from '../../../shared/dates.js';
import { formatAmount } from '../../../shared/money.js';

export function SummaryPage() {
  useTitle('GST summary');
  const [params, setParams] = useSearchParams();
  const thisMonth = todayInIndia().slice(0, 7);
  const month = params.get('month') || thisMonth;
  const summary = useLoad(`/summary/${encodeURIComponent(month)}`);

  return (
    <>
      <PageHeader title="GST summary">
        <label className="month-picker">
          <span>Month</span>
          <input type="month" max={thisMonth} value={month} onChange={(event) => event.target.value && setParams({ month: event.target.value })} />
        </label>
        <a className="button" href={`/api/summary/${month}/csv`}>
          <Download aria-hidden="true" />
          Download CSV
        </a>
        <a className="button" href={`/api/summary/${month}/json`}>
          <Download aria-hidden="true" />
          Download JSON
        </a>
      </PageHeader>
      <MonthLock month={month} />
      <Loaded state={summary}>
        {(data) =>
          data.totals.invoices.count + data.totals.creditNotes.count === 0 && data.tables.every((table) => table.id !== 'documents' || !table.rows.length) ? (
            <Empty title={`No invoices in ${formatMonth(data.month)}`}>
              <p>Choose another month to see its figures.</p>
            </Empty>
          ) : (
            <MonthlySummary data={data} />
          )
        }
      </Loaded>
    </>
  );
}

function MonthlySummary({ data }) {
  const { invoices, creditNotes, net } = data.totals;
  const filled = data.tables.filter((table) => table.rows.length);
  const empty = data.tables.filter((table) => !table.rows.length);

  return (
    <>
      <div className="table-scroll">
        <table className="ledger">
          <thead>
            <tr>
              <th>{formatMonth(data.month)}</th>
              <th className="num">Taxable value ₹</th>
              <th className="num">IGST ₹</th>
              <th className="num">CGST ₹</th>
              <th className="num">SGST/UTGST ₹</th>
              <th className="num">Round off ₹</th>
              <th className="num">Total ₹</th>
            </tr>
          </thead>
          <tbody>
            <TotalsRow label={`Invoices (${invoices.count})`} row={invoices} />
            <TotalsRow label={`Credit notes (${creditNotes.count})`} row={creditNotes} negative />
          </tbody>
          <tfoot>
            <TotalsRow label="Net sales" row={net} />
          </tfoot>
        </table>
      </div>
      <p className={data.reconciled ? 'check-ok' : 'form-error'} role={data.reconciled ? undefined : 'alert'}>
        {data.reconciled && <CircleCheck aria-hidden="true" />}
        {data.reconciled
          ? 'Checked: the tables below add up to the invoices and credit notes of this month.'
          : 'The tables below do not add up to the invoices of this month. Do not file with these figures. Restore a backup or ask for support.'}
      </p>

      <div className="split">
        <SplitTotals title="B2B, customers with a GSTIN" row={data.b2b} />
        <SplitTotals title="B2C, customers without a GSTIN" row={data.b2c} />
      </div>

      <nav className="jump" aria-label="Tables on this page">
        {filled.map((table) => (
          <a key={table.id} href={`#${table.id}`}>
            {table.title}
          </a>
        ))}
      </nav>
      {filled.map((table) => (
        <SummaryTable key={table.id} table={table} month={data.month} />
      ))}
      {empty.length > 0 && <p className="muted">Nothing to report this month for: {empty.map((table) => `${table.title} (${table.form})`).join(', ')}.</p>}
    </>
  );
}

function TotalsRow({ label, row, negative }) {
  return (
    <tr>
      <td>{label}</td>
      {['taxable', 'igst', 'cgst', 'sgst', 'roundOff', 'total'].map((field, index) => (
        <td key={field} className="num money">
          {/* Adding 0 turns -0 into 0. */}
          {formatAmount(negative ? -row[field] + 0 : row[field])}
        </td>
      ))}
    </tr>
  );
}

function SplitTotals({ title, row }) {
  return (
    <section className="card">
      <h2>{title}</h2>
      <dl className="totals">
        <div>
          <dt>Taxable value</dt>
          <dd>{formatAmount(row.taxable)}</dd>
        </div>
        <div>
          <dt>GST</dt>
          <dd>{formatAmount(row.tax)}</dd>
        </div>
        <div className="grand">
          <dt>Total before round-off</dt>
          <dd>{formatAmount(row.total)}</dd>
        </div>
      </dl>
    </section>
  );
}

function SummaryTable({ table, month }) {
  return (
    <section id={table.id} className="summary-table">
      <header>
        <h2>{table.title}</h2>
        <p>
          <strong>{table.form}.</strong> {table.help} <a href={`/api/summary/${month}/csv?table=${table.id}`}>Download this table</a>
        </p>
      </header>
      <ReportTable table={table} />
    </section>
  );
}
