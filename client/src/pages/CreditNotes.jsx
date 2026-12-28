import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { AnimatePresence } from 'motion/react';
import { Ban, Download, Printer } from 'lucide-react';
import { api, query } from '../api.js';
import { useAction, useFilters, useLoad, useTitle } from '../hooks.js';
import { useToast } from '../components/Toast.jsx';
import { Dialog } from '../components/Dialog.jsx';
import { Empty, FilterBar, Loaded, Money, PageHeader, Pager, StateTag } from '../components/display.jsx';
import { ReasonForm } from '../components/forms.jsx';
import { CreditNotePaper } from '../components/Paper.jsx';
import { formatDate } from '../../../shared/dates.js';

export function CreditNotesPage() {
  useTitle('Credit notes');
  const { filters, setFilter, clear, active } = useFilters(['q', 'from', 'to']);
  const list = useLoad(`/credit-notes${query(filters)}`);

  return (
    <>
      <PageHeader title="Credit notes" />
      <FilterBar {...{ filters, setFilter, clear, active }} searchLabel="Number, invoice or customer" />
      <Loaded state={list}>
        {(data) =>
          data.rows.length === 0 ? (
            <Empty title={active ? 'No credit note matches these filters' : 'No credit notes yet'}>
              <p>
                When goods come back or an invoice was too high, open it from the <Link to="/invoices">invoice list</Link> and create a credit note.
              </p>
            </Empty>
          ) : (
            <>
              <div className="table-scroll">
                <table className="ledger">
                  <thead>
                    <tr>
                      <th>Credit note</th>
                      <th>Date</th>
                      <th>Against invoice</th>
                      <th>Customer</th>
                      <th>Reason</th>
                      <th>Status</th>
                      <th className="num">Total</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.rows.map((note) => (
                      <tr key={note.id}>
                        <td className="nowrap">
                          <Link to={`/credit-notes/${note.id}`}>{note.number}</Link>
                        </td>
                        <td className="nowrap">{formatDate(note.noteDate)}</td>
                        <td className="nowrap">
                          <Link to={`/invoices/${note.invoiceId}`}>{note.invoiceNumber}</Link>
                        </td>
                        <td>{note.customerName}</td>
                        <td>{note.reason}</td>
                        <td>
                          <StateTag state={note.status} />
                        </td>
                        <td className="num">
                          <Money value={note.total} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr>
                      <td colSpan={6}>Total, not counting cancelled ones</td>
                      <td className="num">
                        <Money value={data.total} />
                      </td>
                    </tr>
                  </tfoot>
                </table>
              </div>
              <Pager page={data.page} pages={data.pages} onChange={(page) => setFilter('page', page)} />
            </>
          )
        }
      </Loaded>
    </>
  );
}

export function CreditNotePage() {
  const { id } = useParams();
  const note = useLoad(`/credit-notes/${encodeURIComponent(id)}`);
  return <Loaded state={note}>{(data) => <CreditNoteDetails note={data} reload={note.reload} />}</Loaded>;
}

function CreditNoteDetails({ note, reload }) {
  useTitle(note.number);
  const toast = useToast();
  const [cancelling, setCancelling] = useState(false);
  const cancel = useAction(async (reason) => {
    await api.post(`/credit-notes/${note.id}/cancel`, { reason });
    toast(`Credit note ${note.number} cancelled.`);
    setCancelling(false);
    reload();
  });

  return (
    <>
      <PageHeader title={note.number}>
        <a className="button" href={`/api/credit-notes/${note.id}/pdf`} target="_blank" rel="noreferrer">
          <Download aria-hidden="true" />
          Open PDF
        </a>
        <button type="button" className="button" onClick={() => window.print()}>
          <Printer aria-hidden="true" />
          Print
        </button>
        {note.status === 'issued' && (
          <button type="button" className="button danger" onClick={() => setCancelling(true)}>
            <Ban aria-hidden="true" />
            Cancel credit note
          </button>
        )}
      </PageHeader>
      <div className="document-layout">
        <CreditNotePaper note={note} />
        <aside className="document-side card">
          <p>
            <StateTag state={note.status} />
          </p>
          {note.status === 'cancelled' && <p>Reason: {note.cancelReason}</p>}
          <p>
            Against <Link to={`/invoices/${note.invoiceId}`}>{note.invoiceNumber}</Link>
          </p>
        </aside>
      </div>
      <AnimatePresence>
        {cancelling && (
          <Dialog title="Cancel credit note" onClose={() => setCancelling(false)}>
            <ReasonForm
              explanation={`${note.number} keeps its number but the invoice amount is owed again. This cannot be undone.`}
              submitLabel="Cancel credit note"
              busy={cancel.busy}
              error={cancel.error}
              onSubmit={cancel.run}
              onClose={() => setCancelling(false)}
            />
          </Dialog>
        )}
      </AnimatePresence>
    </>
  );
}
