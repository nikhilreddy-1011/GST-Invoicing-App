import { useState } from 'react';
import { AnimatePresence } from 'motion/react';
import { api } from '../api.js';
import { keyedSender } from '../requestKeys.js';
import { useAction } from '../hooks.js';
import { useToast } from './Toast.jsx';
import { Dialog } from './Dialog.jsx';
import { Money, PAYMENT_MODES } from './display.jsx';
import { AmountField, FormActions, FormError, ReasonForm, SelectField, TextField } from './forms.jsx';
import { formatDate, todayInIndia } from '../../../shared/dates.js';
import { formatRupees } from '../../../shared/money.js';

/** Money that was really returned to the customer. A credit note alone returns nothing. */
export function RefundDialog({ invoice, note, onClose, onDone }) {
  const toast = useToast();
  const most = Math.min(note.unrefunded, -invoice.balance);
  const [form, setForm] = useState({ amountPaise: most, refundDate: todayInIndia(), mode: 'upi', reference: '' });
  const [keyed] = useState(() => keyedSender(`refund:${note.id}`));
  const save = useAction(async () => {
    const input = { ...form, creditNoteId: note.id };
    await keyed(input, (key) => api.post('/refunds', input, key));
    toast('Refund recorded.');
    onDone();
  });
  const change = (values) => {
    setForm({ ...form, ...values });
    save.clearErrors(Object.keys(values));
  };
  const fields = save.error?.fields ?? {};

  return (
    <Dialog title={`Record refund for ${note.number}`} onClose={onClose}>
      <form
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          save.run();
        }}
      >
        <p>Record this after you have returned the money. The app does not send any money itself.</p>
        <div className="form-grid two">
          <AmountField
            label="Amount ₹"
            value={form.amountPaise}
            onChange={(amountPaise) => change({ amountPaise })}
            error={fields.amountPaise}
            hint={`Up to ${formatRupees(most)}.`}
            autoFocus
          />
          <TextField
            label="Date"
            type="date"
            min={note.noteDate}
            max={todayInIndia()}
            value={form.refundDate}
            onChange={(refundDate) => change({ refundDate })}
            error={fields.refundDate}
          />
          <SelectField label="Returned by" value={form.mode} onChange={(mode) => change({ mode })} error={fields.mode}>
            {Object.entries(PAYMENT_MODES).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </SelectField>
          <TextField label="Reference" optional value={form.reference} onChange={(reference) => change({ reference })} error={fields.reference} />
        </div>
        {Object.keys(fields).length === 0 && <FormError error={save.error} />}
        <FormActions busy={save.busy} submitLabel="Record refund" onCancel={onClose} />
      </form>
    </Dialog>
  );
}

export function RefundList({ refunds, onVoided }) {
  const toast = useToast();
  const [voiding, setVoiding] = useState(null);
  const remove = useAction(async (reason) => {
    await api.post(`/refunds/${voiding.id}/void`, { reason });
    toast('Refund removed.');
    setVoiding(null);
    onVoided();
  });

  return (
    <section>
      <h2>Refunds</h2>
      <ul className="plain-list">
        {refunds.map((refund) => (
          <li key={refund.id}>
            <span>
              {formatDate(refund.refundDate)}
              <br />
              {[PAYMENT_MODES[refund.mode], refund.reference].filter(Boolean).join(', ')}
              <br />
              <button type="button" className="link" onClick={() => setVoiding(refund)}>
                Remove
              </button>
            </span>
            <Money value={refund.amount} />
          </li>
        ))}
      </ul>
      <AnimatePresence>
        {voiding && (
          <Dialog title="Remove refund" onClose={() => setVoiding(null)}>
            <ReasonForm
              explanation={`Remove the refund of ${formatRupees(voiding.amount)}? Do this only if it was recorded by mistake.`}
              submitLabel="Remove refund"
              busy={remove.busy}
              error={remove.error}
              onSubmit={remove.run}
              onClose={() => setVoiding(null)}
            />
          </Dialog>
        )}
      </AnimatePresence>
    </section>
  );
}
