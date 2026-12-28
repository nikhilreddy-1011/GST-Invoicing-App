import { useEffect, useRef } from 'react';
import { animate, useReducedMotion } from 'motion/react';
import { formatRupees } from '../../../shared/money.js';

/** An amount that counts up when it appears. Screen readers get only the final amount. */
export function CountUp({ value }) {
  const ref = useRef(null);
  const reduced = useReducedMotion();

  useEffect(() => {
    if (reduced) {
      ref.current.textContent = formatRupees(value);
      return undefined;
    }
    const controls = animate(0, value, {
      duration: 1.1,
      ease: [0.16, 1, 0.3, 1],
      onUpdate: (current) => {
        if (ref.current) ref.current.textContent = formatRupees(Math.round(current));
      },
    });
    return () => controls.stop();
  }, [value, reduced]);

  return (
    <>
      <span ref={ref} aria-hidden="true" className="money">
        {formatRupees(value)}
      </span>
      <span className="visually-hidden">{formatRupees(value)}</span>
    </>
  );
}
