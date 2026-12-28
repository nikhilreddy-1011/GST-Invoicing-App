import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { AnimatePresence } from 'motion/react';
import { Ban, Copy, Download, FileMinus, Printer, Send, Wallet } from 'lucide-react';
import { api } from '../api.js';
import { keyedSender } from '../requestKeys.js';
import { useAction, useLoad, useTitle } from '../hooks.js';
import { useToast } from '../components/Toast.jsx';
import { Dialog } from '../components/Dialog.jsx';
import { Loaded, Money, PageHeader, PAYMENT_MODES, StateTag } from '../components/display.jsx';
import { AmountField, FormActions, FormError, ReasonForm, ScaledInput, SelectField, TextField } from '../components/forms.jsx';
import { ShareDialog } from '../components/ShareDialog.jsx';
import { InvoicePaper } from '../components/Paper.jsx';
import { formatDate, todayInIndia } from '../../../shared/dates.js';
import { formatQuantity, formatRupees } from '../../../shared/money.js';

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
  const canCancel = !isCancelled && !invoice.payments.length && !invoice.creditNotes.some((note) => note.status === 'issued');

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
        <aside className="document-side card">
          <p>
            <StateTag state={invoice.state} />
          </p>
          {isCancelled ? (
            <p>Reason: {invoice.cancelReason}</p>
          ) : (
            <dl className="totals">
              <SideRow label="Invoice total" value={invoice.total} />
              {invoice.credited > 0 && <SideRow label="Credited" value={-invoice.credited} />}
              <SideRow label="Received" value={-invoice.paid} />
              <div className="grand">
                <dt>{invoice.balance < 0 ? 'You owe back' : 'Balance due'}</dt>
                <dd>{formatRupees(Math.abs(invoice.balance))}</dd>
              </div>
            </dl>
          )}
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
                    <Money value={note.total} />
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
              Remove {formatRupees(removing.amount)} received on {formatDate(removing.paymentDate)}? The balance of the invoice goes up by this amount.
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
  const change = (values) => {
    setForm({ ...form, ...values });
    save.clearErrors(Object.keys(values));
  };
  const [keyed] = useState(() => keyedSender(`payment:${invoice.id}`));
  const save = useAction(async () => {
    const input = { ...form, invoiceId: invoice.id };
    await keyed(input, (key) => api.post('/payments', input, key));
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
        {Object.keys(fields).length === 0 && <FormError error={save.error} />}
        <FormActions busy={save.busy} submitLabel="Record payment" onCancel={onClose} />
      </form>
    </Dialog>
  );
}

function CreditNoteDialog({ invoice, onClose }) {
  const navigate = useNavigate();
  const toast = useToast();
  const available = invoice.lines.filter((line) => line.creditedMilli < line.qtyMilli);
  const [noteDate, setNoteDate] = useState(todayInIndia());
  const [reason, setReason] = useState('');
  const [quantities, setQuantities] = useState({});
  const chosen = available.filter((line) => quantities[line.id]);
  const [keyed] = useState(() => keyedSender(`credit-note:${invoice.id}`));
  const save = useAction(async () => {
    const input = {
      invoiceId: invoice.id,
      noteDate,
      reason,
      lines: chosen.map((line) => ({ invoiceLineId: line.id, qtyMilli: quantities[line.id] })),
    };
    const note = await keyed(input, (key) => api.post('/credit-notes', input, key));
    toast(`Credit note ${note.number} created.`);
    navigate(`/credit-notes/${note.id}`);
  });
  const fields = save.error?.fields ?? {};

  return (
    <Dialog title="Create credit note" onClose={onClose}>
      <form
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          save.run();
        }}
      >
        <p>Enter how much of each item to credit. Tax is reduced in the same proportion.</p>
        <table className="ledger">
          <thead>
            <tr>
              <th>Item</th>
              <th className="num">Available</th>
              <th className="num">Credit</th>
            </tr>
          </thead>
          <tbody>
            {available.map((line) => (
              <tr key={line.id}>
                <td>{line.description}</td>
                <td className="num">{formatQuantity(line.qtyMilli - line.creditedMilli)}</td>
                <td className="num">
                  <ScaledInput
                    className="w-number"
                    places={3}
                    aria-label={`Quantity of ${line.description} to credit`}
                    value={quantities[line.id] ?? null}
                    onChange={(value) => setQuantities((previous) => ({ ...previous, [line.id]: value }))}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <button
          type="button"
          className="link"
          onClick={() => setQuantities(Object.fromEntries(available.map((line) => [line.id, line.qtyMilli - line.creditedMilli])))}
        >
          Credit everything
        </button>
        <div className="form-grid two">
          <TextField label="Date" type="date" min={invoice.invoiceDate} max={todayInIndia()} value={noteDate} onChange={setNoteDate} error={fields.noteDate} />
          <TextField label="Reason" value={reason} onChange={setReason} error={fields.reason} hint="For example: goods returned." />
        </div>
        <FormError error={save.error} />
        <FormActions busy={save.busy} busyLabel="Creating" submitLabel="Create credit note" onCancel={onClose} />
      </form>
    </Dialog>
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
