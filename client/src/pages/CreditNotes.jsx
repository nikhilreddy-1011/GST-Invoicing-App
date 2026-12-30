import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { AnimatePresence } from 'motion/react';
import { Ban, Download, Printer, Wallet } from 'lucide-react';
import { api, query } from '../api.js';
import { useAction, useFilters, useLoad, useTitle } from '../hooks.js';
import { useToast } from '../components/Toast.jsx';
import { Dialog } from '../components/Dialog.jsx';
import { Empty, FilterBar, Loaded, Money, PageHeader, Pager, StateTag, TableScroll } from '../components/display.jsx';
import { ReasonForm } from '../components/forms.jsx';
import { NotePaper } from '../components/Paper.jsx';
import { RefundDialog, RefundList } from '../components/Refunds.jsx';
import { formatDate } from '../../../shared/dates.js';

const KINDS = {
  credit: {
    name: 'Credit note',
    kind: 'Credit',
    path: '/credit-notes',
    when: 'When goods come back or an invoice was too high,',
    cancelled: 'the invoice amount is owed again',
  },
  debit: {
    name: 'Debit note',
    kind: 'Debit',
    path: '/debit-notes',
    when: 'When you must charge more than an invoice said,',
    cancelled: 'the extra amount is no longer owed',
  },
};

export const CreditNotesPage = () => <NotesList type={KINDS.credit} />;
export const DebitNotesPage = () => <NotesList type={KINDS.debit} />;
export const CreditNotePage = () => <NoteScreen type={KINDS.credit} />;
export const DebitNotePage = () => <NoteScreen type={KINDS.debit} />;

function NotesList({ type }) {
  const plural = `${type.name}s`;
  useTitle(plural);
  const { filters, setFilter, clear, active } = useFilters(['q', 'from', 'to', 'fy']);
  const list = useLoad(`${type.path}${query(filters)}`);

  return (
    <>
      <PageHeader title={plural} />
      <FilterBar {...{ filters, setFilter, clear, active }} searchLabel="Number, invoice or customer" />
      <Loaded state={list}>
        {(data) =>
          data.rows.length === 0 ? (
            <Empty title={active ? `No ${type.name.toLowerCase()} matches these filters` : `No ${plural.toLowerCase()} yet`}>
              <p>
                {type.when} open it from the <Link to="/invoices">invoice list</Link> and create a {type.name.toLowerCase()}.
              </p>
            </Empty>
          ) : (
            <>
              <TableScroll label={plural}>
                <table className="ledger">
                  <thead>
                    <tr>
                      <th>{type.name}</th>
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
                          <Link to={`${type.path}/${note.id}`}>{note.number}</Link>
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
              </TableScroll>
              <Pager page={data.page} pages={data.pages} onChange={(page) => setFilter('page', page)} />
            </>
          )
        }
      </Loaded>
    </>
  );
}

function NoteScreen({ type }) {
  const { id } = useParams();
  const note = useLoad(`${type.path}/${encodeURIComponent(id)}`);
  return <Loaded state={note}>{(data) => <NoteDetails type={type} note={data} reload={note.reload} />}</Loaded>;
}

function NoteDetails({ type, note, reload }) {
  useTitle(note.number);
  const toast = useToast();
  const [cancelling, setCancelling] = useState(false);
  const [refunding, setRefunding] = useState(false);
  const cancel = useAction(async (reason) => {
    await api.post(`${type.path}/${note.id}/cancel`, { reason });
    toast(`${type.name} ${note.number} cancelled.`);
    setCancelling(false);
    reload();
  });
  const done = () => {
    setRefunding(false);
    reload();
  };

  return (
    <>
      <PageHeader title={note.number}>
        {note.refundable > 0 && (
          <button type="button" className="button primary" onClick={() => setRefunding(true)}>
            <Wallet aria-hidden="true" />
            Record refund
          </button>
        )}
        <a className="button" href={`/api${type.path}/${note.id}/pdf`} target="_blank" rel="noreferrer">
          <Download aria-hidden="true" />
          Open PDF
        </a>
        <button type="button" className="button" onClick={() => window.print()}>
          <Printer aria-hidden="true" />
          Print
        </button>
        {note.status === 'issued' && !note.refunds?.length && (
          <button type="button" className="button danger" onClick={() => setCancelling(true)}>
            <Ban aria-hidden="true" />
            Cancel {type.name.toLowerCase()}
          </button>
        )}
      </PageHeader>
      <div className="document-layout">
        <NotePaper note={note} kind={type.kind} />
        <aside className="document-side card" aria-label="Status">
          <p>
            <StateTag state={note.status} />
          </p>
          {note.status === 'cancelled' && <p>Reason: {note.cancelReason}</p>}
          <p>
            Against <Link to={`/invoices/${note.invoiceId}`}>{note.invoiceNumber}</Link>
          </p>
          {note.refunds?.length > 0 && <RefundList refunds={note.refunds} onVoided={reload} />}
        </aside>
      </div>
      <AnimatePresence>
        {refunding && (
          <RefundDialog
            key="refund"
            invoice={{ balance: -note.refundable }}
            note={{ id: note.id, number: note.number, noteDate: note.noteDate, unrefunded: note.refundable }}
            onClose={() => setRefunding(false)}
            onDone={done}
          />
        )}
        {cancelling && (
          <Dialog title={`Cancel ${type.name.toLowerCase()}`} onClose={() => setCancelling(false)}>
            <ReasonForm
              explanation={`${note.number} keeps its number but ${type.cancelled}. This cannot be undone.`}
              submitLabel={`Cancel ${type.name.toLowerCase()}`}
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
