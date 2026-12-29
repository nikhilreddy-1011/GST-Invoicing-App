import { useEffect, useState } from 'react';
import { CircleCheck, MailCheck, Smartphone, Terminal } from 'lucide-react';
import { api } from '../api.js';
import { useAction } from '../hooks.js';
import { FormError } from './forms.jsx';
import { OtpInput } from './OtpInput.jsx';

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
 * Asks for the six digits from the email, or with `sms` from the text message. `request` is the
 * server's answer to the step before. `onConfirm` gets the code.
 */
export function CodeForm({ request, email, sms = false, onConfirm, submitLabel = 'Verify' }) {
  const [code, setCode] = useState('');
  const [secondsLeft, restart] = useCooldown(request.resendAfterSeconds);
  const [validFor, restartValidity] = useCooldown(request.expiresInSeconds);
  const confirm = useAction(() => onConfirm(code));
  const resend = useAction(async () => {
    const next = await api.post(sms ? '/sms/resend' : '/codes/resend', { challenge: request.challenge });
    restart(next.resendAfterSeconds);
    restartValidity(next.expiresInSeconds);
    setCode('');
    confirm.reset();
    return true;
  });
  const [isResent, setResent] = useState(false);
  const fields = confirm.error?.fields ?? {};
  // Only the server decides this: it is set for a test sign in on this computer.
  const development = request.delivery === 'development';
  // The public demo: the SMS step only. The email step stays real.
  const demo = request.delivery === 'demo';

  return (
    <form
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        if (code.length === 6 && !confirm.busy) confirm.run();
      }}
    >
      <p className="code-sent" role="status">
        {request.delivery === 'email' && <MailCheck aria-hidden="true" />}
        {(request.delivery === 'sms' || demo) && <Smartphone aria-hidden="true" />}
        {(request.delivery === 'terminal' || development) && <Terminal aria-hidden="true" />}
        <span>
          {request.delivery === 'sms' && (request.notice ? 'The SMS code goes to ' : 'We sent a 6-digit code by SMS to ')}
          {request.delivery === 'email' && 'We sent a 6-digit verification code to your email address '}
          {request.delivery === 'terminal' && 'Email is not set up, so the code is in the terminal where the app runs. It is for '}
          {development && !sms && 'No email is sent in development mode. Signing in as '}
          {development && sms && 'No SMS is sent in test mode. Verifying '}
          {demo && 'Verifying '}
          <strong>{sms ? request.phone : email}</strong>.
        </span>
      </p>
      {request.notice && !isResent && (
        <p className="field-error otp-error" role="alert">
          {request.notice}
        </p>
      )}
      <p className="otp-note" role="timer" aria-live="off">
        {validFor > 0 ? `The code is valid for ${Math.floor(validFor / 60)}:${String(validFor % 60).padStart(2, '0')}` : 'The code has expired. Ask for a new one.'}
      </p>
      <OtpInput
        value={code}
        invalid={Boolean(fields.code)}
        disabled={confirm.busy}
        onChange={(value) => {
          setCode(value);
          confirm.clearErrors(['code']);
        }}
      />
      {demo && <p className="otp-helper">Use OTP <span className="otp-helper-code">123456</span> to verify phone number. SMS OTP delivery is coming soon. No actual SMS will be sent.</p>}
      {development && <p className="otp-note">Development Mode: Use OTP 123456 for testing.</p>}
      {fields.code && (
        <p className="field-error otp-error" role="alert">
          {fields.code}
        </p>
      )}
      {!fields.code && <FormError error={confirm.error} />}
      <FormError error={resend.error} />
      {isResent && !resend.error && (
        <p className="otp-success" role="status">
          <CircleCheck aria-hidden="true" />
          {development && 'The test code is ready again.'}
          {demo && 'The code is still 123456.'}
          {!development && !demo && (sms ? 'The SMS was sent again.' : 'A new code was sent. The old one no longer works.')}
        </p>
      )}
      <button type="submit" className="button primary wide" disabled={confirm.busy || code.length < 6}>
        {confirm.busy && <span className="spinner" aria-hidden="true" />}
        {confirm.busy ? 'Verifying' : submitLabel}
      </button>
      <p className="code-resend">
        <button
          type="button"
          className="link"
          disabled={secondsLeft > 0 || resend.busy || confirm.busy}
          onClick={async () => {
            setResent(false);
            setResent(Boolean(await resend.run()));
          }}
        >
          {secondsLeft > 0 ? `Resend OTP in ${secondsLeft} s` : 'Resend OTP'}
        </button>
      </p>
    </form>
  );
}
