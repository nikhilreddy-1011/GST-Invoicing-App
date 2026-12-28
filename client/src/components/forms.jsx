import { useId, useState } from 'react';
import { Eye, EyeOff } from 'lucide-react';
import { STATES } from '../../../shared/gst.js';
import { passwordStrength } from '../../../shared/password.js';
import { formatScaled, parseScaled } from '../../../shared/money.js';

/** A label, its control, and either a hint or an error below it. */
export function Field({ label, hint, error, optional, className = '', children }) {
  const id = useId();
  const noteId = `${id}-note`;
  const note = error || hint;
  return (
    <div className={`field ${error ? 'has-error' : ''} ${className}`}>
      <label htmlFor={id}>
        {label}
        {optional && <span className="optional"> (optional)</span>}
      </label>
      {children({ id, 'aria-invalid': error ? true : undefined, 'aria-describedby': note ? noteId : undefined })}
      {note && (
        <p id={noteId} className={error ? 'field-error' : 'field-hint'}>
          {note}
        </p>
      )}
    </div>
  );
}

export function TextField({ label, value, onChange, hint, error, optional, className, multiline, ...input }) {
  const Control = multiline ? 'textarea' : 'input';
  return (
    <Field {...{ label, hint, error, optional, className }}>
      {(props) => <Control {...props} {...input} value={value} onChange={(event) => onChange(event.target.value)} />}
    </Field>
  );
}

/** A password with a button to check what was typed. */
export function PasswordField({ label, value, onChange, hint, error, ...input }) {
  const [visible, setVisible] = useState(false);
  return (
    <Field {...{ label, hint, error }}>
      {(props) => (
        <span className="password">
          <input {...props} {...input} type={visible ? 'text' : 'password'} value={value} onChange={(event) => onChange(event.target.value)} />
          <button
            type="button"
            className="icon-button"
            aria-label={visible ? 'Hide password' : 'Show password'}
            aria-pressed={visible}
            onClick={() => setVisible(!visible)}
          >
            {visible ? <EyeOff /> : <Eye />}
          </button>
        </span>
      )}
    </Field>
  );
}

const STRENGTH = ['', 'Not allowed yet', 'Acceptable', 'Good', 'Strong'];

/** A password that is being chosen, with a bar that shows how strong it is. */
export function NewPasswordField({ person, hint = 'At least 10 characters. A few random words work well.', ...field }) {
  const strength = passwordStrength(field.value, person);
  return (
    <div className="new-password">
      <PasswordField {...field} autoComplete="new-password" hint={strength ? STRENGTH[strength] : hint} />
      <span className={`strength strength-${strength}`} aria-hidden="true" />
    </div>
  );
}

export function SelectField({ label, value, onChange, hint, error, optional, className, children, ...select }) {
  return (
    <Field {...{ label, hint, error, optional, className }}>
      {(props) => (
        <select {...props} {...select} value={value} onChange={(event) => onChange(event.target.value)}>
          {children}
        </select>
      )}
    </Field>
  );
}

export function StateField(props) {
  return (
    <SelectField {...props}>
      <option value="">Choose a state</option>
      {STATES.map((state) => (
        <option key={state.code} value={state.code}>
          {state.name} ({state.code})
        </option>
      ))}
    </SelectField>
  );
}

/**
 * A number typed as text and passed on as a whole number: paise with 2 places, or
 * thousandths with 3. It passes null while the text is empty or not a number, so the
 * server's message for the field can guide the user.
 */
export function ScaledInput({ value, onChange, places, ...input }) {
  const [text, setText] = useState(value === null ? '' : formatScaled(value, places));
  const [lastValue, setLastValue] = useState(value);

  // The value was changed from outside, for example by choosing another item.
  if (value !== lastValue) {
    setLastValue(value);
    if (parseScaled(text, places) !== value) setText(value === null ? '' : formatScaled(value, places));
  }

  return (
    <input
      {...input}
      inputMode="decimal"
      autoComplete="off"
      value={text}
      onChange={(event) => {
        const next = parseScaled(event.target.value, places);
        setText(event.target.value);
        setLastValue(next);
        onChange(next);
      }}
    />
  );
}

export function AmountField({ label, value, onChange, places = 2, hint, error, optional, className, ...input }) {
  return (
    <Field {...{ label, hint, error, optional, className }}>
      {(props) => <ScaledInput {...props} {...input} value={value} onChange={onChange} places={places} />}
    </Field>
  );
}

export function FormError({ error }) {
  if (!error) return null;
  return (
    <p className="form-error" role="alert">
      {error.message}
    </p>
  );
}

export function FormActions({ busy, submitLabel, busyLabel = 'Saving', onCancel }) {
  return (
    <div className="form-actions">
      <button type="submit" className="button primary" disabled={busy}>
        {busy && <span className="spinner" aria-hidden="true" />}
        {busy ? `${busyLabel}…` : submitLabel}
      </button>
      {onCancel && (
        <button type="button" className="button" onClick={onCancel}>
          Close
        </button>
      )}
    </div>
  );
}

/** Asks for a reason before something is cancelled for good. */
export function ReasonForm({ explanation, submitLabel, busy, error, onSubmit, onClose }) {
  const [reason, setReason] = useState('');
  return (
    <form
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit(reason);
      }}
    >
      <p>{explanation}</p>
      <TextField label="Reason" value={reason} onChange={setReason} error={error?.fields.reason} autoFocus />
      {!error?.fields.reason && <FormError error={error} />}
      <FormActions busy={busy} submitLabel={submitLabel} onCancel={onClose} />
    </form>
  );
}
