import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { AnimatePresence } from 'motion/react';
import { Ban, Copy, Download, FileMinus, FilePlus, PencilLine, Printer, Send, Wallet } from 'lucide-react';
import { api } from '../api.js';
import { keyedSender } from '../requestKeys.js';
import { useAction, useLoad, useTitle } from '../hooks.js';
import { useToast } from '../components/Toast.jsx';
import { Dialog } from '../components/Dialog.jsx';
import { dateTime, Loaded, Money, PageHeader, PAYMENT_MODES, StateTag } from '../components/display.jsx';
import { RefundDialog, RefundList } from '../components/Refunds.jsx';
import { AmountField, FormActions, FormError, ReasonForm, ScaledInput, SelectField, TextField } from '../components/forms.jsx';
import { ShareDialog } from '../components/ShareDialog.jsx';
import { InvoicePaper } from '../components/Paper.jsx';
import { formatDate, todayInIndia } from '../../../shared/dates.js';
import { formatAmount, formatQuantity, formatRupees } from '../../../shared/money.js';

export function InvoicePage() {
  const { id } = useParams();
  const invoice = useLoad(`/invoices/${encodeURIComponent(id)}`);
  return <Loaded state={invoice}>{(data) => <InvoiceDetails invoice={data} reload={invoice.reload} />}</Loaded>;
}

function InvoiceDetails({ invoice, reload }) {
  useTitle(invoice.number);
  const [open, setOpen] = useState(null);
  const close = () => setOpen(null);
  const done = () => {
    close();
    reload();
  };

  const isCancelled = invoice.state === 'cancelled';
  const canCredit = !isCancelled && invoice.lines.some((line) => line.creditedMilli < line.qtyMilli);
  const hasNote = [...invoice.creditNotes, ...invoice.debitNotes].some((note) => note.status === 'issued');
  const canCancel = !isCancelled && !invoice.payments.length && !hasNote;

  return (
    <>
      <PageHeader title={invoice.number}>
        {invoice.balance > 0 && (
          <button type="button" className="button primary" onClick={() => setOpen('payment')}>
            <Wallet aria-hidden="true" />
            Record payment
          </button>
        )}
        {!isCancelled && (
          <button type="button" className="button" onClick={() => setOpen('share')}>
            <Send aria-hidden="true" />
            Send
          </button>
        )}
        <a className="button" href={`/api/invoices/${invoice.id}/pdf`} target="_blank" rel="noreferrer">
          <Download aria-hidden="true" />
          Open PDF
        </a>
        <button type="button" className="button" onClick={() => window.print()}>
          <Printer aria-hidden="true" />
          Print
        </button>
        <Link className="button" to={`/invoices/new?copy=${invoice.id}`}>
          <Copy aria-hidden="true" />
          Copy to new invoice
        </Link>
        {!invoice.editBlock && (
          <Link className="button" to={`/invoices/${invoice.id}/edit`}>
            <PencilLine aria-hidden="true" />
            Edit invoice
          </Link>
        )}
        {!isCancelled && (
          <button type="button" className="button" onClick={() => setOpen('debit')}>
            <FilePlus aria-hidden="true" />
            Create debit note
          </button>
        )}
        {canCredit && (
          <button type="button" className="button" onClick={() => setOpen('credit')}>
            <FileMinus aria-hidden="true" />
            Create credit note
          </button>
        )}
        {canCancel && (
          <button type="button" className="button danger" onClick={() => setOpen('cancel')}>
            <Ban aria-hidden="true" />
            Cancel invoice
          </button>
        )}
      </PageHeader>

      <div className="document-layout">
        <InvoicePaper invoice={invoice} />
        <aside className="document-side card" aria-label="Status and payments">
          <p>
            <StateTag state={invoice.state} />
          </p>
          {isCancelled ? (
            <p>Reason: {invoice.cancelReason}</p>
          ) : (
            <dl className="totals">
              <SideRow label="Invoice total" value={invoice.total} />
              {invoice.debited > 0 && <SideRow label="Debit notes" value={invoice.debited} />}
              {invoice.credited > 0 && <SideRow label="Credited" value={-invoice.credited} />}
              <SideRow label="Received" value={-invoice.paid} />
              {invoice.refunded > 0 && <SideRow label="Refunded" value={invoice.refunded} />}
              <div className="grand">
                <dt>{invoice.balance < 0 ? 'You owe back' : 'Balance due'}</dt>
                <dd>{formatRupees(Math.abs(invoice.balance))}</dd>
              </div>
            </dl>
          )}
          {!isCancelled && invoice.editBlock && <p className="muted">{invoice.editBlock}</p>}
          {invoice.payments.length > 0 && <PaymentList payments={invoice.payments} onRemoved={reload} />}
          {invoice.creditNotes.length > 0 && (
            <section>
              <h2>Credit notes</h2>
              <ul className="plain-list">
                {invoice.creditNotes.map((note) => (
                  <li key={note.id}>
                    <span>
                      <Link to={`/credit-notes/${note.id}`}>{note.number}</Link>
                      <br />
                      {note.status === 'cancelled' ? 'Cancelled' : formatDate(note.noteDate)}
                    </span>
                    <span className="amount-action">
                      <Money value={note.total} />
                      {note.status === 'issued' && invoice.balance < 0 && note.unrefunded > 0 && (
                        <button type="button" className="link" onClick={() => setOpen({ refund: note })}>
                          Record refund
                        </button>
                      )}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          )}
          {invoice.debitNotes.length > 0 && (
            <section>
              <h2>Debit notes</h2>
              <ul className="plain-list">
                {invoice.debitNotes.map((note) => (
                  <li key={note.id}>
                    <span>
                      <Link to={`/debit-notes/${note.id}`}>{note.number}</Link>
                      <br />
                      {note.status === 'cancelled' ? 'Cancelled' : formatDate(note.noteDate)}
                    </span>
                    <Money value={note.total} />
                  </li>
                ))}
              </ul>
            </section>
          )}
          {invoice.refunds.length > 0 && <RefundList refunds={invoice.refunds} onVoided={reload} />}
          {invoice.revisions.length > 0 && (
            <section>
              <h2>Changes made</h2>
              <ul className="plain-list">
                {invoice.revisions.map((entry) => (
                  <li key={entry.revision}>
                    <span>
                      {dateTime(entry.at)}
                      <br />
                      {entry.reason}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          )}
          <p className="muted">
            Copies:{' '}
            <a href={`/api/invoices/${invoice.id}/pdf?copy=duplicate`} target="_blank" rel="noreferrer">
              for the transporter
            </a>
            ,{' '}
            <a href={`/api/invoices/${invoice.id}/pdf?copy=triplicate`} target="_blank" rel="noreferrer">
              for your records
            </a>
          </p>
        </aside>
      </div>

      <AnimatePresence>
        {open === 'share' && <ShareDialog key="share" invoice={invoice} onClose={close} />}
        {open === 'payment' && <PaymentDialog key="payment" invoice={invoice} onClose={close} onDone={done} />}
        {open === 'credit' && <CreditNoteDialog key="credit" invoice={invoice} onClose={close} />}
        {open === 'debit' && <DebitNoteDialog key="debit" invoice={invoice} onClose={close} />}
        {open?.refund && <RefundDialog key="refund" invoice={invoice} note={open.refund} onClose={close} onDone={done} />}
        {open === 'cancel' && <CancelDialog key="cancel" invoice={invoice} onClose={close} onDone={done} />}
      </AnimatePresence>
    </>
  );
}

function SideRow({ label, value }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>{formatRupees(value)}</dd>
    </div>
  );
}

function PaymentList({ payments, onRemoved }) {
  const toast = useToast();
  const [removing, setRemoving] = useState(null);
  const remove = useAction(async (payment) => {
    await api.remove(`/payments/${payment.id}`);
    toast('Payment removed.');
    setRemoving(null);
    onRemoved();
  });

  return (
    <section>
      <h2>Payments</h2>
      <ul className="plain-list">
        {payments.map((payment) => (
          <li key={payment.id}>
            <span>
              {formatDate(payment.paymentDate)}
              <br />
              {[PAYMENT_MODES[payment.mode], payment.reference].filter(Boolean).join(', ')}
              <br />
              <a href={`/api/payments/${payment.id}/receipt`} target="_blank" rel="noreferrer">
                Receipt
              </a>{' '}
              <button type="button" className="link" onClick={() => setRemoving(payment)}>
                Remove
              </button>
            </span>
            <Money value={payment.amount} />
          </li>
        ))}
      </ul>
      <AnimatePresence>
        {removing && (
          <Dialog title="Remove payment" onClose={() => setRemoving(null)}>
            <p>
              Remove {formatRupees(removing.amount)} received on {formatDate(removing.paymentDate)}? The balance of the invoice goes up by this amount. The activity log keeps a record of it.
            </p>
            <FormError error={remove.error} />
            <div className="form-actions">
              <button type="button" className="button danger" disabled={remove.busy} onClick={() => remove.run(removing)}>
                Remove payment
              </button>
              <button type="button" className="button" onClick={() => setRemoving(null)}>
                Close
              </button>
            </div>
          </Dialog>
        )}
      </AnimatePresence>
    </section>
  );
}

function PaymentDialog({ invoice, onClose, onDone }) {
  const toast = useToast();
  const [form, setForm] = useState({ amountPaise: invoice.balance, paymentDate: todayInIndia(), mode: 'upi', reference: '' });
  // Offered only after the server has said that this reference is already on another payment.
  const [repeated, setRepeated] = useState(false);
  const [allowDuplicate, setAllowDuplicate] = useState(false);
  const change = (values) => {
    setForm({ ...form, ...values });
    save.clearErrors(Object.keys(values));
  };
  const [keyed] = useState(() => keyedSender(`payment:${invoice.id}`));
  const save = useAction(async () => {
    const input = { ...form, invoiceId: invoice.id, allowDuplicate };
    await keyed(input, (key) => api.post('/payments', input, key)).catch((error) => {
      if (error.status === 409 && error.fields.reference) setRepeated(true);
      throw error;
    });
    toast('Payment recorded.');
    onDone();
  });
  const fields = save.error?.fields ?? {};

  return (
    <Dialog title="Record payment" onClose={onClose}>
      <form
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          save.run();
        }}
      >
        <div className="form-grid two">
          <AmountField
            label="Amount ₹"
            value={form.amountPaise}
            onChange={(amountPaise) => change({ amountPaise })}
            error={fields.amountPaise}
            hint={`${formatRupees(invoice.balance)} is due.`}
            autoFocus
          />
          <TextField
            label="Date"
            type="date"
            min={invoice.invoiceDate}
            max={todayInIndia()}
            value={form.paymentDate}
            onChange={(paymentDate) => change({ paymentDate })}
            error={fields.paymentDate}
          />
          <SelectField label="Received by" value={form.mode} onChange={(mode) => change({ mode })} error={fields.mode}>
            {Object.entries(PAYMENT_MODES).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </SelectField>
          <TextField
            label="Reference"
            optional
            value={form.reference}
            onChange={(reference) => change({ reference })}
            error={fields.reference}
            hint="UTR or cheque number."
          />
        </div>
        {repeated && (
          <label className="check">
            <input type="checkbox" checked={allowDuplicate} onChange={(event) => setAllowDuplicate(event.target.checked)} />
            This is a separate payment with the same reference
          </label>
        )}
        {Object.keys(fields).length === 0 && <FormError error={save.error} />}
        <FormActions busy={save.busy} submitLabel="Record payment" onCancel={onClose} />
      </form>
    </Dialog>
  );
}

function CreditNoteDialog({ invoice, onClose }) {
  const [kind, setKind] = useState('return');
  return (
    <Dialog title="Create credit note" onClose={onClose}>
      <fieldset className="kinds">
        <legend>What happened?</legend>
        <label className="check">
          <input type="radio" name="kind" checked={kind === 'return'} onChange={() => setKind('return')} />
          Goods returned or quantity charged too high
        </label>
        <label className="check">
          <input type="radio" name="kind" checked={kind === 'value'} onChange={() => setKind('value')} />
          Price reduced after the invoice
        </label>
      </fieldset>
      <NoteForm key={kind} invoice={invoice} type="credit" kind={kind} onClose={onClose} />
    </Dialog>
  );
}

function DebitNoteDialog({ invoice, onClose }) {
  return (
    <Dialog title="Create debit note" onClose={onClose}>
      <NoteForm invoice={invoice} type="debit" kind="value" onClose={onClose} />
    </Dialog>
  );
}

/** Lines of a credit or debit note: a quantity to take back, or an amount before tax. */
function NoteForm({ invoice, type, kind, onClose }) {
  const navigate = useNavigate();
  const toast = useToast();
  const byQuantity = kind === 'return';
  const name = type === 'credit' ? 'Credit note' : 'Debit note';
  const available = byQuantity ? invoice.lines.filter((line) => line.creditedMilli < line.qtyMilli) : invoice.lines;
  const [noteDate, setNoteDate] = useState(todayInIndia());
  const [reason, setReason] = useState('');
  const [values, setValues] = useState({});
  const [originalTreatmentConfirmed, setConfirmed] = useState(false);
  const chosen = available.filter((line) => values[line.id]);
  const [keyed] = useState(() => keyedSender(`${type}-note:${invoice.id}`));
  const save = useAction(async () => {
    const input = {
      invoiceId: invoice.id,
      noteDate,
      reason,
      ...(type === 'credit' && { kind }),
      ...(type === 'debit' && { originalTreatmentConfirmed }),
      lines: chosen.map((line) => ({ invoiceLineId: line.id, [byQuantity ? 'qtyMilli' : 'amountPaise']: values[line.id] })),
    };
    const note = await keyed(input, (key) => api.post(`/${type}-notes`, input, key));
    toast(`${name} ${note.number} created.`);
    navigate(`/${type}-notes/${note.id}`);
  });
  const fields = save.error?.fields ?? {};
  let explanation = 'Enter how much of each item to credit. Tax is reduced in the same proportion.';
  if (type === 'debit') explanation = 'Enter the extra amount to charge for each item, before tax. GST is added at the rate on the invoice.';
  else if (!byQuantity) explanation = 'Enter the amount to take off each item, before tax. GST is reduced at the rate on the invoice.';

  return (
    <form
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        save.run();
      }}
    >
      <p>{explanation}</p>
      <table className="ledger">
        <thead>
          <tr>
            <th>Item</th>
            <th className="num">{byQuantity ? 'Available' : 'Taxable ₹'}</th>
            <th className="num">{byQuantity ? 'Credit' : 'Amount ₹'}</th>
          </tr>
        </thead>
        <tbody>
          {available.map((line) => (
            <tr key={line.id}>
              <td>{line.description}</td>
              <td className="num">{byQuantity ? formatQuantity(line.qtyMilli - line.creditedMilli) : formatAmount(line.taxable)}</td>
              <td className="num">
                <ScaledInput
                  className="w-number"
                  places={byQuantity ? 3 : 2}
                  aria-label={`${byQuantity ? 'Quantity' : 'Amount'} for ${line.description}`}
                  value={values[line.id] ?? null}
                  onChange={(value) => setValues((previous) => ({ ...previous, [line.id]: value }))}
                />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {byQuantity && (
        <button
          type="button"
          className="link"
          onClick={() => setValues(Object.fromEntries(available.map((line) => [line.id, line.qtyMilli - line.creditedMilli])))}
        >
          Credit everything
        </button>
      )}
      <div className="form-grid two">
        <TextField label="Date" type="date" min={invoice.invoiceDate} max={todayInIndia()} value={noteDate} onChange={setNoteDate} error={fields.noteDate} />
        <TextField label="Reason" value={reason} onChange={setReason} error={fields.reason} />
      </div>
      {type === 'debit' && invoice.unsupported && (
        <>
          <p>{invoice.unsupported}</p>
          <label className="check">
            <input type="checkbox" checked={originalTreatmentConfirmed} onChange={(event) => setConfirmed(event.target.checked)} />
            My accountant confirmed that the tax treatment on the original invoice is correct. Write why in the reason.
          </label>
        </>
      )}
      <FormError error={save.error} />
      <FormActions busy={save.busy} busyLabel="Creating" submitLabel={`Create ${name.toLowerCase()}`} onCancel={onClose} />
    </form>
  );
}

function CancelDialog({ invoice, onClose, onDone }) {
  const toast = useToast();
  const cancel = useAction(async (reason) => {
    await api.post(`/invoices/${invoice.id}/cancel`, { reason });
    toast(`Invoice ${invoice.number} cancelled.`);
    onDone();
  });
  return (
    <Dialog title="Cancel invoice" onClose={onClose}>
      <ReasonForm
        explanation={`${invoice.number} keeps its number but no longer counts in sales or tax. This cannot be undone. If it is already in a filed return, create a credit note instead.`}
        submitLabel="Cancel invoice"
        busy={cancel.busy}
        error={cancel.error}
        onSubmit={cancel.run}
        onClose={onClose}
      />
    </Dialog>
  );
}
