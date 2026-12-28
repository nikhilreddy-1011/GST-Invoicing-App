import { useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { formatMonth } from '../../../shared/dates.js';
import { formatRupees } from '../../../shared/money.js';

const LAKH = 1_00_000_00;
const CRORE = 100 * LAKH;

/** A short form for the axis: 5,00,000 rupees is "₹5 L". */
function shortRupees(paise) {
  if (paise >= CRORE) return `₹${paise / CRORE} Cr`;
  if (paise >= LAKH) return `₹${paise / LAKH} L`;
  return paise >= 1000_00 ? `₹${paise / 1000_00} K` : `₹${paise / 100}`;
}

/** The smallest of 1, 2, 4, 6, 8 or 10 times a power of ten that is at least `value`. */
function niceMaximum(value) {
  const power = 10 ** Math.floor(Math.log10(Math.max(value, 1000_00)));
  return power * [1, 2, 4, 6, 8, 10].find((step) => step * power >= value);
}

/** Monthly sales as columns. Point at a month, or move to it with Tab, to read the exact amount. */
export function SalesChart({ trend }) {
  const [active, setActive] = useState(null);
  const maximum = niceMaximum(Math.max(...trend.map((entry) => entry.sales)));
  const ticks = [maximum, maximum / 2, 0];

  return (
    <div className="chart" onPointerLeave={() => setActive(null)}>
      <div className="chart-axis" aria-hidden="true">
        {ticks.map((tick) => (
          <span key={tick}>{shortRupees(tick)}</span>
        ))}
      </div>
      <ul className="chart-plot">
        {trend.map((entry, index) => {
          const share = Math.max(entry.sales, 0) / maximum;
          return (
            <li key={entry.month}>
              <button
                type="button"
                className={active !== null && active !== index ? 'column dimmed' : 'column'}
                aria-label={`${formatMonth(entry.month)}: ${formatRupees(entry.sales)}`}
                onPointerEnter={() => setActive(index)}
                onFocus={() => setActive(index)}
                onBlur={() => setActive(null)}
              >
                <motion.span
                  className="bar"
                  initial={{ height: 0 }}
                  animate={{ height: `${share * 100}%` }}
                  transition={{ duration: 0.8, delay: 0.15 + index * 0.06, ease: [0.22, 1, 0.36, 1] }}
                />
                <AnimatePresence>
                  {active === index && (
                    <motion.span
                      className="chart-tip"
                      style={{ bottom: `calc(${share * 100}% + 0.6rem)` }}
                      initial={{ opacity: 0, y: 8, x: '-50%' }}
                      animate={{ opacity: 1, y: 0, x: '-50%' }}
                      exit={{ opacity: 0, x: '-50%' }}
                      transition={{ duration: 0.16 }}
                    >
                      <strong>{formatRupees(entry.sales)}</strong>
                      {formatMonth(entry.month)}
                    </motion.span>
                  )}
                </AnimatePresence>
              </button>
              <span className="chart-month" aria-hidden="true">
                {formatMonth(entry.month).slice(0, 3)}
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
