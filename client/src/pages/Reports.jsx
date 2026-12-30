import { useSearchParams } from 'react-router-dom';
import { Download, Printer } from 'lucide-react';
import { query } from '../api.js';
import { useLoad, useTitle } from '../hooks.js';
import { Empty, Loaded, PageHeader, recentYears } from '../components/display.jsx';
import { ReportTable } from '../components/ReportTable.jsx';
import { Segmented } from '../components/Segmented.jsx';
import { addDays, financialYearRange, financialYearStart, todayInIndia } from '../../../shared/dates.js';

const REPORTS = [
  { value: 'ageing', label: 'Money owed', totalled: ['notDue', 'upTo30', 'upTo60', 'upTo90', 'over90', 'owedBack', 'total'] },
  { value: 'statement', label: 'Customer statement', dates: true, customer: true, totalled: [] },
  { value: 'sales', label: 'Sales register', dates: true, totalled: ['taxable', 'igst', 'cgst', 'sgst', 'roundOff', 'total'] },
  { value: 'items', label: 'Sales by item', dates: true, totalled: ['taxable', 'tax'] },
];

export function ReportsPage() {
  useTitle('Reports');
  const [params, setParams] = useSearchParams();
  const report = REPORTS.find((entry) => entry.value === params.get('report')) ?? REPORTS[0];
  const today = todayInIndia();
  const filters = {
    from: params.get('from') || addDays(today, -30),
    to: params.get('to') || today,
    customerId: params.get('customerId') ?? '',
  };
  const change = (values) => setParams({ report: report.value, ...filters, ...values }, { replace: true });

  const asked = query({ ...(report.dates && { from: filters.from, to: filters.to }), ...(report.customer && { customerId: filters.customerId }) });
  const isReady = !report.customer || Boolean(filters.customerId);
  const data = useLoad(isReady ? `/reports/${report.value}${asked}` : null);
  const customers = useLoad('/customers');

  return (
    <>
      <PageHeader title="Reports">
        {isReady && (
          <>
            <a className="button" href={`/api/reports/${report.value}/csv${asked}`}>
              <Download aria-hidden="true" />
              Download CSV
            </a>
            <button type="button" className="button" onClick={() => window.print()}>
              <Printer aria-hidden="true" />
              Print
            </button>
          </>
        )}
      </PageHeader>
      <div className="report-choice">
        <Segmented label="Report" options={REPORTS} value={report.value} onChange={(value) => change({ report: value })} />
        {report.dates && (
          <search className="filters">
            <label>
              <span>Financial year</span>
              <select
                value={recentYears().find((year) => financialYearRange(year).from === filters.from && filters.to <= financialYearRange(year).to) ?? ''}
                onChange={(event) => {
                  if (!event.target.value) return;
                  const { from, to } = financialYearRange(event.target.value);
                  change({ from, to: to < today ? to : today });
                }}
              >
                <option value="">Own dates</option>
                {recentYears().map((year) => (
                  <option key={year} value={year}>
                    20{year}
                  </option>
                ))}
              </select>
            </label>
            {report.customer && (
              <label className="filter-search">
                <span>Customer</span>
                <select value={filters.customerId} onChange={(event) => change({ customerId: event.target.value })}>
                  <option value="">Choose a customer</option>
                  {customers.data?.map((customer) => (
                    <option key={customer.id} value={customer.id}>
                      {customer.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label>
              <span>From</span>
              <input type="date" value={filters.from} max={filters.to} onChange={(event) => event.target.value && change({ from: event.target.value })} />
            </label>
            <label>
              <span>To</span>
              <input
                type="date"
                value={filters.to}
                min={filters.from}
                max={today}
                onChange={(event) => event.target.value && change({ to: event.target.value })}
              />
            </label>
            <button type="button" className="button quiet" onClick={() => change({ from: financialYearStart(today), to: today })}>
              This financial year
            </button>
          </search>
        )}
      </div>
      {isReady ? (
        <Loaded state={data}>
          {(table) => (
            <section className="report">
              <h2>{table.title}</h2>
              <p className="muted">{table.help}</p>
              {table.rows.length ? (
                <ReportTable table={table} totalled={report.totalled} />
              ) : (
                <Empty title="Nothing to show">
                  <p>{report.dates ? 'There is no sale in these dates. Choose a longer period.' : 'No customer owes you money.'}</p>
                </Empty>
              )}
            </section>
          )}
        </Loaded>
      ) : (
        <Empty title="Choose a customer">
          <p>The statement lists their invoices, credit notes and payments with a running balance. You can print it or send it as a file.</p>
        </Empty>
      )}
    </>
  );
}
