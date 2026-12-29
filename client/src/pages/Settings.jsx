import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { AnimatePresence, motion } from 'motion/react';
import { DatabaseBackup, Download, ImageUp, Trash2 } from 'lucide-react';
import { api } from '../api.js';
import { useAction, useLoad, useTitle } from '../hooks.js';
import { REVEAL, SWAP } from '../motion.js';
import { Segmented } from '../components/Segmented.jsx';
import { useToast } from '../components/Toast.jsx';
import { Loaded, PageHeader } from '../components/display.jsx';
import { FormActions, FormError, NewPasswordField, PasswordField, SelectField, TextField } from '../components/forms.jsx';
import { RecoveryCode } from './Access.jsx';
import { ActivityLog, DeleteAccount, Devices, EmailForm, ProfileForm } from './Account.jsx';
import { dateTime } from '../components/display.jsx';
import { gstinProblem, stateLabel } from '../../../shared/gst.js';

const EMPTY = {
  name: '',
  gstin: '',
  address: '',
  city: '',
  pincode: '',
  phone: '',
  email: '',
  bankName: '',
  bankAccountName: '',
  bankAccount: '',
  bankIfsc: '',
  upiId: '',
  invoicePrefix: 'INV',
  creditNotePrefix: 'CRN',
  quotationPrefix: 'QTN',
  hsnDigits: 4,
  roundToRupee: true,
  paymentDays: 15,
  terms: '',
};

const TABS = [
  { value: 'business', label: 'Business' },
  { value: 'backup', label: 'Backup' },
  { value: 'login', label: 'Login' },
  { value: 'activity', label: 'Activity' },
  { value: 'status', label: 'App status' },
];

export function SettingsPage() {
  useTitle('Settings');
  const [params, setParams] = useSearchParams();
  const tab = TABS.some((entry) => entry.value === params.get('tab')) ? params.get('tab') : 'business';

  return (
    <>
      <PageHeader title="Settings" />
      <Segmented label="Settings" options={TABS} value={tab} onChange={(value) => setParams({ tab: value }, { replace: true })} />
      <AnimatePresence mode="wait" initial={false}>
        <motion.div key={tab} className="settings" {...SWAP}>
          {tab === 'business' && <BusinessTab />}
          {tab === 'backup' && <BackupSection />}
          {tab === 'login' && (
            <>
              <ProfileForm />
              <EmailForm />
              <PasswordForm />
              <RecoveryCodeForm />
              <Devices />
              <DeleteAccount />
            </>
          )}
          {tab === 'activity' && <ActivityLog />}
          {tab === 'status' && <StatusSection />}
        </motion.div>
      </AnimatePresence>
    </>
  );
}

function BusinessTab() {
  const business = useLoad('/business');
  return (
    <Loaded state={business}>
      {(data) => (
        <>
          <BusinessForm key={data.business ? 'saved' : 'new'} business={data.business} onSaved={business.reload} />
          {data.business && <LogoForm hasLogo={data.business.hasLogo} onSaved={business.reload} />}
          {data.business && !data.nextInvoice.started && <FirstNumberForm nextInvoice={data.nextInvoice} onSaved={business.reload} />}
        </>
      )}
    </Loaded>
  );
}

function BusinessForm({ business, onSaved }) {
  const toast = useToast();
  const [form, setForm] = useState(() => Object.fromEntries(Object.keys(EMPTY).map((name) => [name, business?.[name] ?? EMPTY[name]])));
  const change = (values) => {
    setForm((previous) => ({ ...previous, ...values }));
    save.clearErrors(Object.keys(values));
  };
  const save = useAction(async () => {
    await api.put('/business', { ...form, paymentDays: /^\d+$/.test(form.paymentDays) ? Number(form.paymentDays) : null });
    toast('Business details saved.');
    onSaved();
  });
  const fields = save.error?.fields ?? {};
  const gstinError = form.gstin.length === 15 ? gstinProblem(form.gstin) : null;
  const text = (name) => ({ value: String(form[name]), onChange: (value) => change({ [name]: value }), error: fields[name] });

  return (
    <section className="card">
      <h2>Business details</h2>
      <form
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          save.run();
        }}
      >
        <div className="form-grid two">
          <TextField label="Business name" className="span-2" {...text('name')} />
          <TextField
            label="GSTIN"
            maxLength={15}
            {...text('gstin')}
            onChange={(value) => change({ gstin: value.toUpperCase().trim() })}
            error={gstinError ?? fields.gstin}
            hint={form.gstin.length === 15 ? `Registered in ${stateLabel(form.gstin.slice(0, 2))}` : 'Your state is taken from the first two digits.'}
          />
          <TextField label="Phone" optional type="tel" {...text('phone')} />
          <TextField label="Address" className="span-2" {...text('address')} />
          <TextField label="City" {...text('city')} />
          <TextField label="PIN code" inputMode="numeric" maxLength={6} {...text('pincode')} />
          <TextField label="Email" optional type="email" {...text('email')} />
        </div>

        <h3>How customers pay you</h3>
        <div className="form-grid two">
          <TextField label="Account name" optional {...text('bankAccountName')} />
          <TextField label="Account number" optional inputMode="numeric" {...text('bankAccount')} />
          <TextField label="IFSC" optional maxLength={11} {...text('bankIfsc')} />
          <TextField label="Bank and branch" optional {...text('bankName')} />
          <TextField label="UPI ID" optional {...text('upiId')} hint="Adds a payment QR code to unpaid invoice PDFs." />
        </div>

        <h3>Invoice rules</h3>
        <div className="form-grid two">
          <TextField label="Invoice prefix" maxLength={4} {...text('invoicePrefix')} hint={`Numbers look like ${form.invoicePrefix || 'INV'}/26-27/0001.`} />
          <TextField label="Credit note prefix" maxLength={4} {...text('creditNotePrefix')} />
          <TextField label="Quotation prefix" maxLength={4} {...text('quotationPrefix')} />
          <SelectField
            label="HSN digits"
            value={form.hsnDigits}
            onChange={(value) => change({ hsnDigits: Number(value) })}
            error={fields.hsnDigits}
            hint="Businesses above ₹5 crore turnover need 6."
          >
            <option value={4}>At least 4</option>
            <option value={6}>At least 6</option>
          </SelectField>
          <TextField label="Days to pay" inputMode="numeric" {...text('paymentDays')} hint="Sets the due date on new invoices." />
          <SelectField label="Invoice total" value={form.roundToRupee ? 'round' : 'exact'} onChange={(value) => change({ roundToRupee: value === 'round' })}>
            <option value="round">Round to the nearest rupee</option>
            <option value="exact">Keep exact paise</option>
          </SelectField>
          <TextField label="Terms printed on invoices" className="span-2" optional multiline rows={3} {...text('terms')} />
        </div>
        <FormError error={save.error} />
        <FormActions busy={save.busy} submitLabel="Save business details" />
      </form>
    </section>
  );
}

function LogoForm({ hasLogo, onSaved }) {
  const toast = useToast();
  const [version, setVersion] = useState(0);
  const save = useAction(async (file) => {
    if (file) await api.upload('PUT', '/business/logo', file);
    else await api.remove('/business/logo');
    toast(file ? 'Logo saved.' : 'Logo removed.');
    setVersion(version + 1);
    onSaved();
  });

  return (
    <section className="card">
      <h2>Logo</h2>
      <p>PNG or JPEG, up to 1 MB. It appears at the top of invoices and credit notes.</p>
      {hasLogo && <img className="logo-preview" src={`/api/business/logo?v=${version}`} alt="Your logo" />}
      <div className="form-actions">
        <label className="button file-button">
          <ImageUp aria-hidden="true" />
          {hasLogo ? 'Replace logo' : 'Choose logo'}
          <input
            type="file"
            accept="image/png,image/jpeg"
            disabled={save.busy}
            onChange={(event) => {
              const [file] = event.target.files;
              event.target.value = '';
              if (file) save.run(file);
            }}
          />
        </label>
        {hasLogo && (
          <button type="button" className="button" disabled={save.busy} onClick={() => save.run(null)}>
            <Trash2 aria-hidden="true" />
            Remove logo
          </button>
        )}
      </div>
      <FormError error={save.error} />
    </section>
  );
}

function FirstNumberForm({ nextInvoice, onSaved }) {
  const toast = useToast();
  const [number, setNumber] = useState(String(nextInvoice.seq));
  const save = useAction(async () => {
    await api.put('/business/first-number', { nextNumber: /^\d+$/.test(number) ? Number(number) : null });
    toast('First invoice number saved.');
    onSaved();
  });
  return (
    <section className="card">
      <h2>First invoice number</h2>
      <p>If you already issued invoices this financial year, continue from your last number. You can change this until the first invoice.</p>
      <form
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          save.run();
        }}
      >
        <TextField
          label="Start from"
          inputMode="numeric"
          value={number}
          onChange={setNumber}
          error={save.error?.message}
          hint={`The first invoice will be ${nextInvoice.number}.`}
        />
        <FormActions busy={save.busy} submitLabel="Save first number" />
      </form>
    </section>
  );
}

function BackupSection() {
  const toast = useToast();
  const [file, setFile] = useState(null);
  const restore = useAction(async () => {
    await api.upload('POST', '/restore', file);
    toast('Backup restored.');
    setFile(null);
  });

  return (
    <section className="card">
      <h2>Backup and restore</h2>
      <p>A backup is one file with your invoices, customers and settings. Your login is not in it. Keep it in a safe place, away from this computer.</p>
      <a className="button primary" href="/api/backup">
        <Download aria-hidden="true" />
        Download backup
      </a>
      <h3>Restore a backup</h3>
      <p>Restoring replaces everything in your book. The current data is kept on the server first, so that it can be recovered.</p>
      <label className="button file-button">
        <DatabaseBackup aria-hidden="true" />
        Choose backup file
        <input
          type="file"
          accept=".db"
          onChange={(event) => {
            setFile(event.target.files[0] ?? null);
            event.target.value = '';
          }}
        />
      </label>
      <AnimatePresence>
        {file && (
          <motion.div className="notice" {...REVEAL}>
            <p>
              Replace all current data with <strong>{file.name}</strong>?
            </p>
            <div className="form-actions">
              <button type="button" className="button danger" disabled={restore.busy} onClick={() => restore.run()}>
                {restore.busy ? 'Restoring…' : 'Restore backup'}
              </button>
              <button type="button" className="button" onClick={() => setFile(null)}>
                Keep current data
              </button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
      <FormError error={restore.error} />
    </section>
  );
}

function PasswordForm() {
  const toast = useToast();
  const [form, setForm] = useState({ currentPassword: '', newPassword: '' });
  const save = useAction(async () => {
    await api.put('/password', form);
    setForm({ currentPassword: '', newPassword: '' });
    toast('Password changed.');
  });
  const fields = save.error?.fields ?? {};
  return (
    <section className="card">
      <h2>Change password</h2>
      <form
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          save.run();
        }}
      >
        <div className="form-grid two">
          <PasswordField
            label="Current password"
            autoComplete="current-password"
            value={form.currentPassword}
            onChange={(currentPassword) => setForm({ ...form, currentPassword })}
            error={fields.currentPassword}
          />
          <NewPasswordField
            label="New password"
            value={form.newPassword}
            onChange={(newPassword) => setForm({ ...form, newPassword })}
            error={fields.newPassword}
            hint="At least 10 characters. A new password signs out your other devices."
          />
        </div>
        {Object.keys(fields).length === 0 && <FormError error={save.error} />}
        <FormActions busy={save.busy} submitLabel="Change password" />
      </form>
    </section>
  );
}

function RecoveryCodeForm() {
  const [currentPassword, setCurrentPassword] = useState('');
  const [code, setCode] = useState(null);
  const create = useAction(async () => {
    const { recoveryCode } = await api.post('/recovery-code', { currentPassword });
    setCurrentPassword('');
    setCode(recoveryCode);
  });
  const fields = create.error?.fields ?? {};
  return (
    <section className="card">
      <h2>Recovery code</h2>
      <p>With this code you can choose a new password if you forget yours. A new code replaces the old one.</p>
      <AnimatePresence>
        {code && (
          <motion.div {...REVEAL}>
            <RecoveryCode code={code} />
            <p className="muted">Save it now. It is not shown again.</p>
          </motion.div>
        )}
      </AnimatePresence>
      <form
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          create.run();
        }}
      >
        <div className="form-grid two">
          <PasswordField
            label="Current password"
            autoComplete="current-password"
            value={currentPassword}
            onChange={setCurrentPassword}
            error={fields.currentPassword}
          />
        </div>
        {Object.keys(fields).length === 0 && <FormError error={create.error} />}
        <FormActions busy={create.busy} busyLabel="Creating" submitLabel="Create new code" />
      </form>
    </section>
  );
}

function StatusSection() {
  const status = useLoad('/status');
  return (
    <section className="card">
      <h2>App status</h2>
      <Loaded state={status}>
        {(data) => (
          <dl className="totals wide">
            <StatusRow label="Version" value={data.version} />
            <StatusRow label="Database" value={data.databaseHealthy ? 'Healthy' : 'Damaged. Restore your latest backup.'} />
            <StatusRow label="Database size" value={`${(data.databaseBytes / 1024 / 1024).toFixed(2)} MB`} />
            <StatusRow label="Last backup" value={data.lastBackupAt ? dateTime(data.lastBackupAt) : 'Never. Download one under Backup.'} />
            <StatusRow label="Running since" value={dateTime(data.startedAt)} />
            <StatusRow label="Invoices" value={data.counts.invoices} />
            <StatusRow label="Quotations" value={data.counts.quotations} />
            <StatusRow label="Credit notes" value={data.counts.creditNotes} />
            <StatusRow label="Payments" value={data.counts.payments} />
          </dl>
        )}
      </Loaded>
    </section>
  );
}

function StatusRow({ label, value }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>{value}</dd>
    </div>
  );
}
