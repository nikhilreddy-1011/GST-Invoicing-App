import { useState } from 'react';
import { Download, Mail, MessageCircle } from 'lucide-react';
import { api } from '../api.js';
import { useAction, useLoad } from '../hooks.js';
import { invoiceMessage } from '../../../shared/documents.js';
import { Dialog } from './Dialog.jsx';
import { FormError, TextField } from './forms.jsx';
import { useToast } from './Toast.jsx';

/** WhatsApp needs the country code. A number with 10 digits is taken as Indian. */
function whatsappNumber(phone) {
  const digits = phone.replaceAll(/\D/g, '').replace(/^0+/, '');
  return digits.length === 10 ? `91${digits}` : digits;
}

/** Sends an invoice, or a reminder for it, by email or WhatsApp. */
export function ShareDialog({ invoice, onClose }) {
  const toast = useToast();
  const session = useLoad('/session');
  const [to, setTo] = useState(invoice.customer.email);
  const [message, setMessage] = useState(() => invoiceMessage(invoice));
  const send = useAction(async () => {
    await api.post(`/invoices/${invoice.id}/email`, { to, message });
    toast(`Invoice sent to ${to}.`);
    onClose();
  });
  const fields = send.error?.fields ?? {};
  const number = whatsappNumber(invoice.customer.phone);

  return (
    <Dialog title={`Send ${invoice.number}`} onClose={onClose}>
      <form
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          send.run();
        }}
      >
        <TextField label="Message" multiline rows={8} value={message} onChange={setMessage} error={fields.message} />
        {session.data?.sendsEmail && (
          <TextField
            label="Customer's email"
            type="email"
            value={to}
            onChange={setTo}
            error={fields.to}
            hint="The PDF is attached. Replies go to your business email."
          />
        )}
        {Object.keys(fields).length === 0 && <FormError error={send.error} />}
        <div className="form-actions">
          {session.data?.sendsEmail && (
            <button type="submit" className="button primary" disabled={send.busy}>
              {send.busy ? <span className="spinner" aria-hidden="true" /> : <Mail aria-hidden="true" />}
              {send.busy ? 'Sending…' : 'Send email'}
            </button>
          )}
          <a className="button" href={`https://wa.me/${number}?text=${encodeURIComponent(message)}`} target="_blank" rel="noreferrer">
            <MessageCircle aria-hidden="true" />
            Open in WhatsApp
          </a>
          <a className="button" href={`/api/invoices/${invoice.id}/pdf`} target="_blank" rel="noreferrer">
            <Download aria-hidden="true" />
            Open PDF
          </a>
          <button type="button" className="button quiet" onClick={onClose}>
            Close
          </button>
        </div>
        <p className="muted share-note">
          WhatsApp opens with this message. Attach the PDF there yourself.
          {session.data && !session.data.sendsEmail && ' To send email from here, the person who runs this server must set up email. The README explains how.'}
        </p>
      </form>
    </Dialog>
  );
}
