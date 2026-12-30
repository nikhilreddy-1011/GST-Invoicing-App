import { Link, useParams } from 'react-router-dom';
import { ArrowRight, Check, Download, Pencil, Plus, Printer, Undo2, X } from 'lucide-react';
import { api, query } from '../api.js';
import { useAction, useFilters, useLoad, useTitle } from '../hooks.js';
import { useToast } from '../components/Toast.jsx';
import { Empty, FilterBar, Loaded, Money, PageHeader, Pager, QUOTATION_STATES, StateTag, stateLabelFor, TableScroll } from '../components/display.jsx';
import { FormError } from '../components/forms.jsx';
import { QuotationPaper } from '../components/Paper.jsx';
import { formatDate } from '../../../shared/dates.js';

export function QuotationsPage() {
  useTitle('Quotations');
  const { filters, setFilter, clear, active } = useFilters(['q', 'status', 'from', 'to', 'fy']);
  const list = useLoad(`/quotations${query(filters)}`);

  return (
    <>
      <PageHeader title="Quotations">
        <Link className="button primary" to="/quotations/new">
          <Plus aria-hidden="true" />
          New quotation
        </Link>
      </PageHeader>
      <FilterBar {...{ filters, setFilter, clear, active }} searchLabel="Number or customer">
        <label>
          <span>Status</span>
          <select value={filters.status} onChange={(event) => setFilter('status', event.target.value)}>
            <option value="">All</option>
            {QUOTATION_STATES.map((state) => (
              <option key={state} value={state}>
                {stateLabelFor(state)}
              </option>
            ))}
          </select>
        </label>
      </FilterBar>
      <Loaded state={list}>
        {(data) =>
          data.rows.length === 0 ? (
            <Empty title={active ? 'No quotation matches these filters' : 'No quotations yet'}>
              <p>Send a customer your prices first. When they agree, make the invoice from the quotation with one click.</p>
            </Empty>
          ) : (
            <>
              <TableScroll label="Quotations">
                <table className="ledger">
                  <thead>
                    <tr>
                      <th>Quotation</th>
                      <th>Date</th>
                      <th>Customer</th>
                      <th>Valid until</th>
                      <th>Status</th>
                      <th>Invoice</th>
                      <th className="num">Total</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.rows.map((quotation) => (
                      <tr key={quotation.id}>
                        <td className="nowrap">
                          <Link to={`/quotations/${quotation.id}`}>{quotation.number}</Link>
                        </td>
                        <td className="nowrap">{formatDate(quotation.quotationDate)}</td>
                        <td>{quotation.customerName}</td>
                        <td className="nowrap">{formatDate(quotation.validUntil)}</td>
                        <td>
                          <StateTag state={quotation.state} />
                        </td>
                        <td className="nowrap">{quotation.invoiceId && <Link to={`/invoices/${quotation.invoiceId}`}>{quotation.invoiceNumber}</Link>}</td>
                        <td className="num">
                          <Money value={quotation.total} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </TableScroll>
              <Pager page={data.page} pages={data.pages} onChange={(page) => setFilter('page', page)} />
            </>
          )
        }
      </Loaded>
    </>
  );
}

export function QuotationPage() {
  const { id } = useParams();
  const quotation = useLoad(`/quotations/${encodeURIComponent(id)}`);
  return <Loaded state={quotation}>{(data) => <QuotationDetails quotation={data} reload={quotation.reload} />}</Loaded>;
}

function QuotationDetails({ quotation, reload }) {
  useTitle(quotation.number);
  const toast = useToast();
  const setStatus = useAction(async (status) => {
    await api.put(`/quotations/${quotation.id}/status`, { status });
    toast(`Quotation ${status === 'open' ? 'reopened' : status}.`);
    reload();
  });
  const isInvoiced = quotation.state === 'invoiced';
  const isWaiting = ['open', 'expired'].includes(quotation.state);

  return (
    <>
      <PageHeader title={quotation.number}>
        {!isInvoiced && (
          <Link className="button primary" to={`/invoices/new?quotation=${quotation.id}`}>
            Make invoice
            <ArrowRight aria-hidden="true" />
          </Link>
        )}
        <a className="button" href={`/api/quotations/${quotation.id}/pdf`} target="_blank" rel="noreferrer">
          <Download aria-hidden="true" />
          Open PDF
        </a>
        <button type="button" className="button" onClick={() => window.print()}>
          <Printer aria-hidden="true" />
          Print
        </button>
        {!isInvoiced && (
          <Link className="button" to={`/quotations/${quotation.id}/edit`}>
            <Pencil aria-hidden="true" />
            Edit
          </Link>
        )}
      </PageHeader>
      <div className="document-layout">
        <QuotationPaper quotation={quotation} />
        <aside className="document-side card" aria-label="Status">
          <p>
            <StateTag state={quotation.state} />
          </p>
          {isInvoiced && (
            <p>
              Became invoice <Link to={`/invoices/${quotation.invoiceId}`}>{quotation.invoiceNumber}</Link>
            </p>
          )}
          {isWaiting && (
            <>
              <h2>What did the customer say?</h2>
              <div className="form-actions">
                <button type="button" className="button" disabled={setStatus.busy} onClick={() => setStatus.run('accepted')}>
                  <Check aria-hidden="true" />
                  Accepted
                </button>
                <button type="button" className="button" disabled={setStatus.busy} onClick={() => setStatus.run('declined')}>
                  <X aria-hidden="true" />
                  Declined
                </button>
              </div>
            </>
          )}
          {!isWaiting && !isInvoiced && (
            <button type="button" className="button" disabled={setStatus.busy} onClick={() => setStatus.run('open')}>
              <Undo2 aria-hidden="true" />
              Reopen
            </button>
          )}
          <FormError error={setStatus.error} />
        </aside>
      </div>
    </>
  );
}
