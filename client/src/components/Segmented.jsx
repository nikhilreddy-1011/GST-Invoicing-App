import { useId } from 'react';
import { motion } from 'motion/react';

/** Two or more choices next to each other. The highlight slides to the chosen one. */
export function Segmented({ label, options, value, onChange }) {
  const id = useId();
  return (
    <div className="segmented" role="group" aria-label={label}>
      {options.map((option) => (
        <button key={option.value} type="button" aria-pressed={option.value === value} onClick={() => onChange(option.value)}>
          {option.value === value && <motion.span className="segmented-highlight" layoutId={id} />}
          <span>{option.label}</span>
        </button>
      ))}
    </div>
  );
}
