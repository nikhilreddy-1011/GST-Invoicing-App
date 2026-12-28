import { useEffect, useState } from 'react';
import { CircleCheck } from 'lucide-react';
import { api } from '../api.js';
import { useAction, useTitle } from '../hooks.js';
import { Brand } from '../components/Brand.jsx';
import { FormError, NewPasswordField, PasswordField } from '../components/forms.jsx';
import { AccessForm, Heading, SubmitButton } from './Access.jsx';

/** Where the link from the email leads. */
export function ResetPasswordPage({ onDone }) {
  useTitle('Reset password');
  // Read once, then taken out of the address bar and the browser history.
  const [token] = useState(() => new URLSearchParams(window.location.search).get('token') ?? '');
  const [linkError, setLinkError] = useState(null);
  const [isDone, setDone] = useState(false);
  const [password, setPassword] = useState('');
  const [again, setAgain] = useState('');
  const [mismatch, setMismatch] = useState(false);
  const save = useAction(async () => {
    if (password !== again) return setMismatch(true);
    await api.post('/reset/confirm', { token, newPassword: password });
    return setDone(true);
  });
  const fields = save.error?.fields ?? {};

  useEffect(() => {
    if (window.location.search) window.history.replaceState(window.history.state, '', window.location.pathname);
    api.post('/reset/check', { token }).catch(setLinkError);
  }, [token]);

  const ended = linkError ?? (save.error?.status === 410 ? save.error : null);

  return (
    <main className="access">
      <section className="access-card">
        <Brand large />
        {isDone && (
          <>
            <Heading title="Password Successfully Updated">You were signed out everywhere. Sign in with your new password.</Heading>
            <p className="otp-success" role="status">
              <CircleCheck aria-hidden="true" />
              The reset link can no longer be used.
            </p>
            <button type="button" className="button primary wide" onClick={() => onDone('Password updated. Sign in with your new password.')} autoFocus>
              Go to sign in
            </button>
          </>
        )}
        {!isDone && ended && (
          <>
            <Heading title="This link does not work">{ended.message}</Heading>
            <button type="button" className="button primary wide" onClick={() => onDone()}>
              Back to sign in
            </button>
          </>
        )}
        {!isDone && !ended && (
          <AccessForm action={save}>
            <Heading title="Reset Password">Choose a new password for your account.</Heading>
            <NewPasswordField
              label="New password"
              value={password}
              onChange={(value) => {
                setPassword(value);
                setMismatch(false);
                save.clearErrors(['newPassword']);
              }}
              error={fields.newPassword}
              person={{}}
            />
            <PasswordField
              label="Confirm password"
              value={again}
              onChange={(value) => {
                setAgain(value);
                setMismatch(false);
              }}
              error={mismatch ? 'The two passwords are not the same.' : undefined}
              autoComplete="new-password"
            />
            {Object.keys(fields).length === 0 && <FormError error={save.error} />}
            <SubmitButton busy={save.busy} busyLabel="Saving">
              Update password
            </SubmitButton>
          </AccessForm>
        )}
      </section>
    </main>
  );
}
