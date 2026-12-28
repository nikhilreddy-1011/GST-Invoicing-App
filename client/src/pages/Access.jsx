import { useEffect, useState } from 'react';
import { AnimatePresence, motion, useAnimate } from 'motion/react';
import { CircleCheck, Copy, KeyRound, LockKeyhole, MailCheck, Timer } from 'lucide-react';
import { api } from '../api.js';
import { useAction, useLock, useTitle } from '../hooks.js';
import { REVEAL, SWAP } from '../motion.js';
import { Brand } from '../components/Brand.jsx';
import { CodeForm } from '../components/CodeForm.jsx';
import { FormError, NewPasswordField, PasswordField, TextField } from '../components/forms.jsx';
import { Segmented } from '../components/Segmented.jsx';

const MODES = [
  { value: 'sign-in', label: 'Sign in' },
  { value: 'sign-up', label: 'Sign up' },
];

/** Everything before the app itself: sign in, sign up, a forgotten password and confirming the email. */
export function AccessPage({ session, onDone, notice }) {
  const { hasAccounts, allowSignUp } = session;
  const [mode, setMode] = useState(hasAccounts || !allowSignUp ? 'sign-in' : 'sign-up');
  // Kept here, so a name typed under Sign in is still there under Sign up or Forgot password.
  const [login, setLogin] = useState('');
  // A new recovery code comes after sign up (then the app opens) or after a password reset (then sign in).
  const [recovery, setRecovery] = useState(null);
  const [message, setMessage] = useState(notice);
  // An account from before emails were needed is signed in, but cannot open its book yet.
  const needsEmail = Boolean(session.username) && !session.emailVerified;
  let step = mode;
  if (recovery) step = 'code';
  else if (needsEmail) step = 'add-email';

  return (
    <main className="access">
      <motion.section className="access-card" layout="size">
        <motion.div layout="position">
          <Brand large />
          {allowSignUp && ['sign-in', 'sign-up', 'recover'].includes(step) && (
            <Segmented label="Sign in or sign up" options={MODES} value={mode === 'recover' ? 'sign-in' : mode} onChange={setMode} />
          )}
          <AnimatePresence mode="wait" initial={false}>
            <motion.div key={step} {...SWAP}>
              {step === 'sign-in' && <SignIn {...{ login, setLogin, onDone }} notice={message} onForgot={() => setMode('recover')} />}
              {step === 'sign-up' && <SignUp {...{ login, setLogin }} onCreated={(code) => setRecovery({ code, signedIn: true })} />}
              {step === 'recover' && (
                <Recover {...{ login, setLogin }} onRecovered={(code) => setRecovery({ code, signedIn: false })} onBack={() => setMode('sign-in')} />
              )}
              {step === 'add-email' && <AddEmail session={session} onDone={onDone} />}
              {step === 'code' && (
                <SaveCode
                  {...recovery}
                  onDone={() => {
                    if (recovery.signedIn) return onDone();
                    setRecovery(null);
                    setMode('sign-in');
                    return setMessage('Password updated. Sign in with your new password.');
                  }}
                />
              )}
            </motion.div>
          </AnimatePresence>
          <p className="access-foot">
            <LockKeyhole aria-hidden="true" />
            Secure GST-Compliant Billing
          </p>
        </motion.div>
      </motion.section>
    </main>
  );
}

export function Heading({ title, children }) {
  return (
    <header className="access-heading">
      <h1>{title}</h1>
      <p>{children}</p>
    </header>
  );
}

/** A form that shakes for a moment when the server refuses it. */
export function AccessForm({ action, children }) {
  const [scope, animate] = useAnimate();
  const { error } = action;
  useEffect(() => {
    if (error) animate(scope.current, { x: [0, -9, 8, -5, 3, 0] }, { duration: 0.4 });
  }, [error, animate, scope]);

  return (
    <form
      ref={scope}
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        action.run();
      }}
    >
      {children}
    </form>
  );
}

function SignIn({ login, setLogin, onDone, onForgot, notice }) {
  useTitle('Sign in');
  const lock = useLock('password', login);
  const [password, setPassword] = useState('');
  const [remember, setRemember] = useState(false);
  // The server's answer after a correct password. There is no session yet.
  const [next, setNext] = useState(null);
  const signIn = useAction(async () => setNext(await lock.watch(() => api.post('/login', { login, password, remember }))));
  const fields = signIn.error?.fields ?? {};
  const back = () => {
    setNext(null);
    setPassword('');
  };

  if (next?.step === 'code') {
    return (
      <>
        <Heading title="Verify Your Email">Enter the code to finish signing in.</Heading>
        <CodeForm
          request={next}
          email={next.email}
          submitLabel="Verify & Sign In"
          onConfirm={async (code) => {
            await api.post('/login/verify', { challenge: next.challenge, code });
            onDone();
          }}
        />
        <button type="button" className="link access-back" onClick={back}>
          Back
        </button>
      </>
    );
  }
  if (next?.step === 'email') return <SignInEmail request={next} onSent={setNext} onBack={back} />;

  return (
    <AccessForm action={signIn}>
      <Heading title="Sign in to your account">Welcome back! Enter your details to continue.</Heading>
      {notice && (
        <p className="otp-success" role="status">
          <CircleCheck aria-hidden="true" />
          {notice}
        </p>
      )}
      <TextField
        label="Username or email"
        placeholder="name@company.com"
        value={login}
        onChange={(value) => {
          setLogin(value);
          signIn.reset();
        }}
        error={fields.login}
        autoComplete="username"
        autoFocus
      />
      <PasswordField
        label="Password"
        value={password}
        onChange={(value) => {
          setPassword(value);
          signIn.reset();
        }}
        error={fields.password}
        autoComplete="current-password"
      />
      <div className="access-options">
        <label className="check">
          <input type="checkbox" checked={remember} onChange={(event) => setRemember(event.target.checked)} />
          <span>Keep me signed in</span>
        </label>
        <button type="button" className="link" onClick={onForgot}>
          Forgot password?
        </button>
      </div>
      <AccessNotice lock={lock} error={signIn.error} />
      <SubmitButton lock={lock} busy={signIn.busy} busyLabel="Signing in">
        Sign in
      </SubmitButton>
    </AccessForm>
  );
}

/** For an account from before emails were needed: an address to send the sign-in code to. */
function SignInEmail({ request, onSent, onBack }) {
  const [email, setEmail] = useState(request.email);
  const send = useAction(async () => onSent(await api.post('/login/email', { ticket: request.ticket, email })));
  const fields = send.error?.fields ?? {};

  return (
    <>
      <AccessForm action={send}>
        <Heading title="Add your email">Your account needs a confirmed email address before you can sign in.</Heading>
        <TextField
          label="Email"
          type="email"
          placeholder="name@company.com"
          value={email}
          onChange={(value) => {
            setEmail(value);
            send.clearErrors(['email']);
          }}
          error={fields.email}
          autoComplete="email"
          autoFocus
        />
        {Object.keys(fields).length === 0 && <FormError error={send.error} />}
        <SubmitButton busy={send.busy} busyLabel="Sending the code">
          Send code
        </SubmitButton>
      </AccessForm>
      <button type="button" className="link access-back" onClick={onBack}>
        Back
      </button>
    </>
  );
}

function SignUp({ login, setLogin, onCreated }) {
  useTitle('Sign up');
  const [form, setForm] = useState({ username: login.includes('@') ? '' : login, email: login.includes('@') ? login : '', password: '' });
  const [loadSample, setLoadSample] = useState(true);
  const [request, setRequest] = useState(null);
  const signUp = useAction(async () => setRequest(await api.post('/sign-up', { ...form, loadSample })));
  const fields = signUp.error?.fields ?? {};
  const change = (values) => {
    setForm({ ...form, ...values });
    signUp.clearErrors(Object.keys(values));
  };

  if (request) {
    return (
      <>
        <Heading title="Verify Your Email">Your account is created as soon as you enter the code.</Heading>
        <CodeForm
          request={request}
          email={form.email}
          submitLabel="Verify & Create Account"
          onConfirm={async (code) => onCreated((await api.post('/sign-up/confirm', { challenge: request.challenge, code })).recoveryCode)}
        />
        <button type="button" className="link access-back" onClick={() => setRequest(null)}>
          Back
        </button>
      </>
    );
  }

  return (
    <AccessForm action={signUp}>
      <Heading title="Create your account">Each account has its own private book.</Heading>
      <TextField
        label="Username"
        value={form.username}
        onChange={(username) => {
          change({ username });
          setLogin(username);
        }}
        error={fields.username}
        autoComplete="username"
        autoFocus
      />
      <TextField
        label="Email"
        type="email"
        placeholder="name@company.com"
        value={form.email}
        onChange={(value) => change({ email: value })}
        error={fields.email}
        hint="We send a code to this address."
        autoComplete="email"
      />
      <NewPasswordField label="Password" value={form.password} onChange={(password) => change({ password })} error={fields.password} person={form} />
      <fieldset className="choices">
        <legend>Start with</legend>
        <Choice checked={loadSample} onChange={() => setLoadSample(true)} title="A sample business">
          Invoices to try the app
        </Choice>
        <Choice checked={!loadSample} onChange={() => setLoadSample(false)} title="An empty book">
          For your own business
        </Choice>
      </fieldset>
      {Object.keys(fields).length === 0 && <FormError error={signUp.error} />}
      <SubmitButton busy={signUp.busy} busyLabel="Sending the code">
        Continue
      </SubmitButton>
    </AccessForm>
  );
}

function AddEmail({ session, onDone }) {
  useTitle('Confirm your email');
  const [email, setEmail] = useState(session.email);
  const [request, setRequest] = useState(null);
  const start = useAction(async () => setRequest(await api.post('/email', { email })));
  const fields = start.error?.fields ?? {};
  const signOut = async () => {
    await api.post('/logout').catch(() => {});
    onDone();
  };

  return (
    <>
      <Heading title="Confirm your email">Hello {session.username}. Every account now needs a confirmed email address.</Heading>
      {request ? (
        <CodeForm
          request={request}
          email={email}
          submitLabel="Verify and open my book"
          onConfirm={async (code) => {
            await api.post('/email/confirm', { challenge: request.challenge, code });
            onDone();
          }}
        />
      ) : (
        <AccessForm action={start}>
          <TextField
            label="Email"
            type="email"
            placeholder="name@company.com"
            value={email}
            onChange={(value) => {
              setEmail(value);
              start.clearErrors(['email']);
            }}
            error={fields.email}
            autoComplete="email"
            autoFocus
          />
          {Object.keys(fields).length === 0 && <FormError error={start.error} />}
          <SubmitButton busy={start.busy} busyLabel="Sending the code">
            Send code
          </SubmitButton>
        </AccessForm>
      )}
      <button type="button" className="link access-back" onClick={request ? () => setRequest(null) : signOut}>
        {request ? 'Use another email' : 'Sign out'}
      </button>
    </>
  );
}

function Choice({ checked, onChange, title, children }) {
  return (
    <label className={checked ? 'choice chosen' : 'choice'}>
      <input type="radio" name="start" checked={checked} onChange={onChange} />
      <span>
        <strong>{title}</strong>
        <small>{children}</small>
      </span>
    </label>
  );
}

const METHODS = [
  { value: 'email', label: 'Email me a link' },
  { value: 'recovery', label: 'Recovery code' },
];

function Recover({ login, setLogin, onRecovered, onBack }) {
  useTitle('Forgot password');
  const [method, setMethod] = useState('email');
  return (
    <>
      <Heading title="Choose a new password">Show that this is your account.</Heading>
      <Segmented label="How to show it" options={METHODS} value={method} onChange={setMethod} />
      <AnimatePresence mode="wait" initial={false}>
        <motion.div key={method} {...SWAP}>
          {method === 'email' ? <ResetByEmail login={login} /> : <ResetByRecoveryCode {...{ login, setLogin, onRecovered }} />}
        </motion.div>
      </AnimatePresence>
      <button type="button" className="link access-back" onClick={onBack}>
        Back to sign in
      </button>
    </>
  );
}

function ResetByEmail({ login }) {
  const [email, setEmail] = useState(login.includes('@') ? login : '');
  const [sent, setSent] = useState(null);
  const start = useAction(async () => setSent(await api.post('/reset', { email })));
  const fields = start.error?.fields ?? {};

  if (sent) {
    return (
      <div className="code-sent" role="status">
        <MailCheck aria-hidden="true" />
        <span>
          <strong>Check Your Inbox.</strong> If an account uses {email}, we sent it a link to choose a new password. The link works for {sent.expiresInMinutes}{' '}
          minutes. Look in the spam folder too.
        </span>
      </div>
    );
  }
  return (
    <AccessForm action={start}>
      <TextField
        label="Email"
        type="email"
        placeholder="name@company.com"
        value={email}
        onChange={(value) => {
          setEmail(value);
          start.clearErrors(['email']);
        }}
        error={fields.email}
        autoComplete="email"
        autoFocus
      />
      {Object.keys(fields).length === 0 && <FormError error={start.error} />}
      <SubmitButton busy={start.busy} busyLabel="Sending">
        Send reset link
      </SubmitButton>
    </AccessForm>
  );
}

function ResetByRecoveryCode({ login, setLogin, onRecovered }) {
  const lock = useLock('recovery', login);
  const [code, setCode] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const recover = useAction(async () => {
    const result = await lock.watch(() => api.post('/recover', { login, recoveryCode: code, newPassword }));
    onRecovered(result.recoveryCode);
  });
  const fields = recover.error?.fields ?? {};
  const change = (set) => (value) => {
    set(value);
    recover.reset();
  };

  return (
    <AccessForm action={recover}>
      <TextField label="Username or email" value={login} onChange={change(setLogin)} error={fields.login} autoComplete="username" />
      <TextField
        label="Recovery code"
        className="code-field"
        placeholder="XXXXX-XXXXX-XXXXX-XXXXX"
        value={code}
        onChange={change(setCode)}
        error={fields.recoveryCode}
        autoComplete="off"
        autoFocus
      />
      <NewPasswordField label="New password" value={newPassword} onChange={change(setNewPassword)} error={fields.newPassword} person={{ username: login }} />
      <AccessNotice lock={lock} error={recover.error} />
      <SubmitButton lock={lock} busy={recover.busy} busyLabel="Saving">
        Save new password
      </SubmitButton>
      <p className="muted access-help">Lost both? The person who runs this server can reset your password. The README explains how.</p>
    </AccessForm>
  );
}

/** Shown once, straight after an account gets a new recovery code. */
function SaveCode({ code, signedIn, onDone }) {
  useTitle('Your recovery code');
  return (
    <div>
      <Heading title="Save your recovery code">
        If you forget your password and cannot open your email, this code lets you choose a new one. It is shown only now.
      </Heading>
      <RecoveryCode code={code} />
      <button type="button" className="button primary wide" onClick={onDone} autoFocus>
        {signedIn ? 'I saved it, open my book' : 'I saved it, go to sign in'}
      </button>
    </div>
  );
}

export function RecoveryCode({ code }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
    } catch {
      // The browser refused. The code can still be selected and copied by hand.
      setCopied(false);
    }
  };
  return (
    <div className="recovery-code">
      <KeyRound aria-hidden="true" />
      <code>{code}</code>
      <button type="button" className="button" onClick={copy}>
        {copied ? <CircleCheck aria-hidden="true" /> : <Copy aria-hidden="true" />}
        {copied ? 'Copied' : 'Copy'}
      </button>
    </div>
  );
}

const clockTime = (seconds) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;

/** The lock with its countdown, the message that it has ended, or an ordinary error. */
function AccessNotice({ lock, error }) {
  const showError = error && error.status !== 429 && Object.keys(error.fields).length === 0;
  let content = null;
  if (lock.secondsLeft > 0) {
    content = (
      <motion.div key="locked" className="lock-notice" role="alert" {...REVEAL}>
        <Timer aria-hidden="true" />
        <p>
          <strong>Too many wrong attempts</strong>
          For your safety, this login is locked for 10 minutes.
        </p>
        <span className="lock-clock" role="timer" aria-live="off">
          {clockTime(lock.secondsLeft)}
        </span>
        <span className="lock-progress" style={{ transform: `scaleX(${lock.secondsLeft / lock.length})` }} />
      </motion.div>
    );
  } else if (lock.ended) {
    content = (
      <motion.p key="ended" className="lock-ended" role="status" {...REVEAL}>
        <CircleCheck aria-hidden="true" />
        The lock has ended. You can try again.
      </motion.p>
    );
  } else if (showError) {
    content = (
      <motion.div key="error" {...REVEAL}>
        <FormError error={error} />
      </motion.div>
    );
  }
  return <AnimatePresence mode="wait">{content}</AnimatePresence>;
}

export function SubmitButton({ lock, busy, busyLabel, children }) {
  const locked = lock?.secondsLeft > 0;
  let label = children;
  if (locked) label = `Try again in ${clockTime(lock.secondsLeft)}`;
  else if (busy) label = `${busyLabel}…`;
  return (
    <button type="submit" className="button primary wide" disabled={busy || locked}>
      {busy && <span className="spinner" aria-hidden="true" />}
      {label}
    </button>
  );
}
