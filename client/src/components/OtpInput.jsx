import { useEffect, useRef } from 'react';

const LENGTH = 6;

/**
 * One box for each digit of a code. Typing moves on, Backspace moves back and a pasted
 * or auto-filled code fills every box. `value` is the digits from the first box on.
 */
export function OtpInput({ value, onChange, invalid, disabled }) {
  const boxes = useRef([]);
  const focus = (index) => boxes.current[Math.max(0, Math.min(index, LENGTH - 1))]?.focus();

  // Back to the first box when the code is cleared, for example after a new one was sent.
  useEffect(() => {
    if (value === '' && !disabled) focus(0);
  }, [value, disabled]);

  const put = (index, digits) => {
    const start = Math.min(index, value.length);
    const next = (value.slice(0, start) + digits + value.slice(start + digits.length)).slice(0, LENGTH);
    onChange(next);
    focus(start + digits.length);
  };

  const onKeyDown = (index, event) => {
    if (event.key === 'Backspace') {
      event.preventDefault();
      // An empty box takes the digit before it away.
      const at = index < value.length ? index : value.length - 1;
      if (at >= 0) onChange(value.slice(0, at) + value.slice(at + 1));
      focus(index < value.length ? index - 1 : at);
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      focus(index - 1);
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      focus(index + 1);
    }
  };

  return (
    <div
      className={invalid ? 'otp has-error' : 'otp'}
      role="group"
      aria-label="6-digit code"
      onPaste={(event) => {
        event.preventDefault();
        const digits = event.clipboardData.getData('text').replaceAll(/\D/g, '').slice(0, LENGTH);
        if (digits) put(0, digits);
      }}
    >
      {Array.from({ length: LENGTH }, (_, index) => (
        <input
          key={index}
          ref={(node) => {
            boxes.current[index] = node;
          }}
          aria-label={`Digit ${index + 1}`}
          aria-invalid={invalid || undefined}
          inputMode="numeric"
          autoComplete={index === 0 ? 'one-time-code' : 'off'}
          autoFocus={index === 0}
          disabled={disabled}
          value={value[index] ?? ''}
          onFocus={(event) => event.target.select()}
          onKeyDown={(event) => onKeyDown(index, event)}
          onChange={(event) => {
            let digits = event.target.value.replaceAll(/\D/g, '');
            // Typing in a filled box gives the old digit and the new one.
            if (digits.length === 2 && value[index]) digits = digits.replace(value[index], '');
            if (digits) put(index, digits);
          }}
        />
      ))}
    </div>
  );
}
