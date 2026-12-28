import { useEffect, useState } from 'react';
import { MailCheck, Terminal } from 'lucide-react';
import { api } from '../api.js';
import { useAction } from '../hooks.js';
import { Field, FormError } from './forms.jsx';

/** Seconds until another code may be asked for. */
function useCooldown(seconds) {
  const [until, setUntil] = useState(() => Date.now() + seconds * 1000);
  const [now, setNow] = useState(Date.now);
  const left = Math.max(0, Math.ceil((until - now) / 1000));
  useEffect(() => {
    if (left === 0) return undefined;
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, [left]);
  return [
    left,
    (next) => {
      setNow(Date.now());
      setUntil(Date.now() + next * 1000);
    },
  ];
}

/**
 * Asks for the six digits from the email. `request` is the server's answer to the first step.
 * `onConfirm` gets the code. `children` can add more fields, such as a new password.
 */
export function CodeForm({ request, sentTo, onConfirm, submitLabel, children }) {
  const [code, setCode] = useState('');
  const [secondsLeft, restart] = useCooldown(request.resendAfterSeconds);
  const confirm = useAction(() => onConfirm(code));
  const resend = useAction(async () => {
    const next = await api.post('/codes/resend', { challenge: request.challenge });
    restart(next.resendAfterSeconds);
    setCode('');
    confirm.reset();
  });
  const fields = confirm.error?.fields ?? {};

  return (
    <form
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        confirm.run();
      }}
    >
      <p className="code-sent" role="status">
        {request.delivery === 'email' ? <MailCheck aria-hidden="true" /> : <Terminal aria-hidden="true" />}
        {request.delivery === 'email'
          ? `${sentTo} It works for 10 minutes. Look in the spam folder too.`
          : 'Email is not set up on this server. The code is in the terminal window where the app runs. It works for 10 minutes.'}
      </p>
      <Field label="Code" error={fields.code}>
        {(props) => (
          <input
            {...props}
            className="code-input"
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={6}
            autoFocus
            value={code}
            onChange={(event) => {
              setCode(event.target.value.replaceAll(/\D/g, ''));
              confirm.clearErrors(['code']);
            }}
          />
        )}
      </Field>
      {children?.({ fields, clearErrors: confirm.clearErrors })}
      {Object.keys(fields).length === 0 && <FormError error={confirm.error} />}
      <FormError error={resend.error} />
      <button type="submit" className="button primary wide" disabled={confirm.busy || code.length < 6}>
        {confirm.busy && <span className="spinner" aria-hidden="true" />}
        {submitLabel}
      </button>
      <p className="code-resend">
        <button type="button" className="link" disabled={secondsLeft > 0 || resend.busy} onClick={() => resend.run()}>
          {secondsLeft > 0 ? `Send a new code in ${secondsLeft} s` : 'Send a new code'}
        </button>
      </p>
    </form>
  );
}
