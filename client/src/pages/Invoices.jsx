import { Link } from 'react-router-dom';
import { Plus } from 'lucide-react';
import { query } from '../api.js';
import { useFilters, useLoad, useTitle } from '../hooks.js';
import { Empty, FilterBar, INVOICE_STATES, Loaded, Money, PageHeader, Pager, StateTag, stateLabelFor, TableScroll } from '../components/display.jsx';
import { formatDate } from '../../../shared/dates.js';

export function InvoicesPage() {
  useTitle('Invoices');
  const { filters, setFilter, clear, active } = useFilters(['q', 'status', 'from', 'to', 'fy', 'customerId']);
  const list = useLoad(`/invoices${query(filters)}`);

  return (
    <>
      <PageHeader title="Invoices">
        <Link className="button primary" to="/invoices/new">
          <Plus aria-hidden="true" />
          New invoice
        </Link>
      </PageHeader>
      <FilterBar {...{ filters, setFilter, clear, active }} searchLabel="Number, customer or GSTIN">
        <label>
          <span>Status</span>
          <select value={filters.status} onChange={(event) => setFilter('status', event.target.value)}>
            <option value="">All</option>
            {INVOICE_STATES.map((state) => (
              <option key={state} value={state}>
                {stateLabelFor(state)}
              </option>
            ))}
          </select>
        </label>
      </FilterBar>
      <Loaded state={list}>
        {(data) =>
          data.rows.length ? <InvoiceTable data={data} onPage={(page) => setFilter('page', page)} /> : <NoInvoices filtered={active} clear={clear} />
        }
      </Loaded>
    </>
  );
}

function NoInvoices({ filtered, clear }) {
  return filtered ? (
    <Empty title="No invoice matches these filters">
      <button type="button" className="button" onClick={clear}>
        Clear filters
      </button>
    </Empty>
  ) : (
    <Empty title="No invoices yet">
      <p>
        <Link to="/invoices/new">Create your first invoice</Link>
      </p>
    </Empty>
  );
}

function InvoiceTable({ data, onPage }) {
  return (
    <>
      <TableScroll label="Invoices">
        <table className="ledger">
          <thead>
            <tr>
              <th>Invoice</th>
              <th>Date</th>
              <th>Customer</th>
              <th>Due date</th>
              <th>Status</th>
              <th className="num">Total</th>
              <th className="num">Balance</th>
            </tr>
          </thead>
          <tbody>
            {data.rows.map((invoice) => (
              <tr key={invoice.id}>
                <td className="nowrap">
                  <Link to={`/invoices/${invoice.id}`}>{invoice.number}</Link>
                </td>
                <td className="nowrap">{formatDate(invoice.invoiceDate)}</td>
                <td>{invoice.customerName}</td>
                <td className="nowrap">{formatDate(invoice.dueDate)}</td>
                <td>
                  <StateTag state={invoice.state} />
                </td>
                <td className="num">
                  <Money value={invoice.total} />
                </td>
                <td className="num">
                  <Money value={invoice.balance} />
                </td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <td colSpan={5}>
                {data.count} {data.count === 1 ? 'invoice' : 'invoices'}, not counting cancelled ones in the total
              </td>
              <td className="num">
                <Money value={data.total} />
              </td>
              <td className="num">
                <Money value={data.balance} />
              </td>
            </tr>
          </tfoot>
        </table>
      </TableScroll>
      <Pager page={data.page} pages={data.pages} onChange={onPage} />
    </>
  );
}
