import { useState } from 'react';
import { AnimatePresence } from 'motion/react';
import { Laptop, Smartphone } from 'lucide-react';
import { api, SIGNED_OUT } from '../api.js';
import { useAction, useLoad } from '../hooks.js';
import { CodeForm } from '../components/CodeForm.jsx';
import { Dialog } from '../components/Dialog.jsx';
import { dateTime, Loaded, Pager } from '../components/display.jsx';
import { FormActions, FormError, PasswordField, TextField } from '../components/forms.jsx';
import { useToast } from '../components/Toast.jsx';

export function EmailForm() {
  const toast = useToast();
  const session = useLoad('/session');
  const [form, setForm] = useState({ email: '', currentPassword: '' });
  const [request, setRequest] = useState(null);
  const start = useAction(async () => setRequest(await api.post('/email', form)));
  const fields = start.error?.fields ?? {};
  const change = (values) => {
    setForm({ ...form, ...values });
    start.clearErrors(Object.keys(values));
  };

  return (
    <section className="card">
      <h2>Email</h2>
      <p>
        Your confirmed address is <strong>{session.data?.email}</strong>. Codes for a new password go there.
      </p>
      <form
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          start.run();
        }}
      >
        <div className="form-grid two">
          <TextField label="New email" type="email" value={form.email} onChange={(email) => change({ email })} error={fields.email} autoComplete="email" />
          <PasswordField
            label="Current password"
            value={form.currentPassword}
            onChange={(currentPassword) => change({ currentPassword })}
            error={fields.currentPassword}
            autoComplete="current-password"
          />
        </div>
        {Object.keys(fields).length === 0 && <FormError error={start.error} />}
        <FormActions busy={start.busy} busyLabel="Sending" submitLabel="Change email" />
      </form>
      <AnimatePresence>
        {request && (
          <Dialog title="Confirm your new email" onClose={() => setRequest(null)}>
            <CodeForm
              request={request}
              sentTo={`We sent a code to ${form.email}.`}
              submitLabel="Confirm email"
              onConfirm={async (code) => {
                await api.post('/email/confirm', { challenge: request.challenge, code });
                setRequest(null);
                setForm({ email: '', currentPassword: '' });
                toast('Email changed.');
                session.reload();
              }}
            />
          </Dialog>
        )}
      </AnimatePresence>
    </section>
  );
}

/** "Chrome on Windows" from what the browser says about itself. */
function deviceName(userAgent) {
  const find = (names) => names.find(([pattern]) => pattern.test(userAgent))?.[1];
  const browser = find([
    [/Edg\//, 'Edge'],
    [/OPR\//, 'Opera'],
    [/Firefox\//, 'Firefox'],
    [/Chrome\//, 'Chrome'],
    [/Safari\//, 'Safari'],
  ]);
  const system = find([
    [/Android/, 'Android'],
    [/iPhone|iPad/, 'iPhone or iPad'],
    [/Windows/, 'Windows'],
    [/Mac OS/, 'Mac'],
    [/Linux/, 'Linux'],
  ]);
  return [browser ?? 'Unknown browser', system].filter(Boolean).join(' on ');
}

export function Devices() {
  const toast = useToast();
  const devices = useLoad('/sessions');
  const end = useAction(async () => {
    await api.post('/sessions/end-others');
    toast('Other devices are signed out.');
    devices.reload();
  });
  return (
    <section className="card">
      <h2>Signed-in devices</h2>
      <Loaded state={devices}>
        {(list) => (
          <>
            <ul className="devices">
              {list.map((device) => (
                <li key={device.id}>
                  {/Android|iPhone/.test(device.userAgent) ? <Smartphone aria-hidden="true" /> : <Laptop aria-hidden="true" />}
                  <span>
                    <strong>{deviceName(device.userAgent)}</strong>
                    <small>{device.current ? 'This device' : `Last used ${dateTime(device.lastSeenAt)}`}</small>
                  </span>
                </li>
              ))}
            </ul>
            <FormError error={end.error} />
            {list.length > 1 && (
              <button type="button" className="button" disabled={end.busy} onClick={() => end.run()}>
                Sign out other devices
              </button>
            )}
          </>
        )}
      </Loaded>
    </section>
  );
}

export function DeleteAccount() {
  const [open, setOpen] = useState(false);
  const [currentPassword, setCurrentPassword] = useState('');
  const remove = useAction(async () => {
    await api.remove('/account', { currentPassword });
    window.dispatchEvent(new Event(SIGNED_OUT));
  });
  const fields = remove.error?.fields ?? {};
  return (
    <section className="card">
      <h2>Delete account</h2>
      <p>
        This removes your login, invoices, customers and all other data from this server. GST law asks businesses to keep their records for 72 months after the
        annual return is due, so download a backup first.
      </p>
      <button type="button" className="button danger" onClick={() => setOpen(true)}>
        Delete account
      </button>
      <AnimatePresence>
        {open && (
          <Dialog title="Delete account" onClose={() => setOpen(false)}>
            <form
              noValidate
              onSubmit={(event) => {
                event.preventDefault();
                remove.run();
              }}
            >
              <p>All data of this account is deleted at once. This cannot be undone.</p>
              <PasswordField
                label="Current password"
                value={currentPassword}
                onChange={setCurrentPassword}
                error={fields.currentPassword}
                autoComplete="current-password"
                autoFocus
              />
              {Object.keys(fields).length === 0 && <FormError error={remove.error} />}
              <div className="form-actions">
                <button type="submit" className="button danger" disabled={remove.busy}>
                  Delete everything
                </button>
                <button type="button" className="button" onClick={() => setOpen(false)}>
                  Keep my account
                </button>
              </div>
            </form>
          </Dialog>
        )}
      </AnimatePresence>
    </section>
  );
}

export function ActivityLog() {
  const [page, setPage] = useState(1);
  const activity = useLoad(`/activity?page=${page}`);
  return (
    <section className="card">
      <h2>Activity</h2>
      <p>Every change in your book, newest first. Nobody can edit or remove these entries, not even you.</p>
      <Loaded state={activity}>
        {(data) => (
          <>
            <ol className="activity">
              {data.rows.map((entry) => (
                <li key={entry.id}>
                  <p>
                    <strong>{entry.action}</strong> {entry.subject}
                  </p>
                  {entry.detail && <p className="keep-lines">{entry.detail}</p>}
                  <time dateTime={entry.at}>{dateTime(entry.at)}</time>
                </li>
              ))}
            </ol>
            <Pager page={data.page} pages={data.pages} onChange={(next) => setPage(Number(next))} />
          </>
        )}
      </Loaded>
    </section>
  );
}
