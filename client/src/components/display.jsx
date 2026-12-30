import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ChevronLeft, ChevronRight, FileSearch, X } from 'lucide-react';
import { formatRupees } from '../../../shared/money.js';
import { financialYear, todayInIndia } from '../../../shared/dates.js';

const STATE_LABELS = {
  unpaid: 'Unpaid',
  'part-paid': 'Part paid',
  overdue: 'Overdue',
  paid: 'Paid',
  credited: 'Credited',
  'refund-due': 'Refund due',
  cancelled: 'Cancelled',
  issued: 'Issued',
  open: 'Open',
  accepted: 'Accepted',
  declined: 'Declined',
  expired: 'Expired',
  invoiced: 'Invoiced',
};

export const INVOICE_STATES = ['unpaid', 'part-paid', 'overdue', 'paid', 'credited', 'refund-due', 'cancelled'];
export const QUOTATION_STATES = ['open', 'accepted', 'declined', 'expired', 'invoiced'];
export const stateLabelFor = (state) => STATE_LABELS[state];

export const PAYMENT_MODES = { upi: 'UPI', bank: 'Bank transfer', cash: 'Cash', cheque: 'Cheque', card: 'Card' };

export function StateTag({ state }) {
  return <span className={`tag tag-${state}`}>{STATE_LABELS[state]}</span>;
}

export const dateTime = (value) => new Date(value).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' });

export const Money = ({ value }) => <span className="money">{formatRupees(value)}</span>;

export function PageHeader({ title, children }) {
  return (
    <header className="page-header">
      <h1>{title}</h1>
      {children && <div className="actions">{children}</div>}
    </header>
  );
}

/** Holds a wide table. When it has to scroll sideways, the arrow keys can scroll it too. */
export function TableScroll({ label, className = '', children }) {
  const box = useRef(null);
  const [scrolls, setScrolls] = useState(false);
  useEffect(() => {
    // Kept here, because the last measurement can come just after the screen has gone.
    const element = box.current;
    const measure = () => setScrolls(element.scrollWidth > element.clientWidth + 1);
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    observer.observe(element.firstElementChild);
    return () => observer.disconnect();
  }, []);
  return (
    <div ref={box} className={`table-scroll ${className}`} {...(scrolls && { tabIndex: 0, role: 'region', 'aria-label': label })}>
      {children}
    </div>
  );
}

/** Grey shapes in place of the content. They stay invisible for a moment, so quick loads do not flicker. */
export function Skeleton() {
  return (
    <div className="skeleton" role="status" aria-label="Loading">
      <span />
      <span />
      <span />
    </div>
  );
}

/** A server that was asleep. Loading goes on by itself as soon as it answers. */
function Starting() {
  return (
    <div className="empty starting" role="status">
      <span className="spinner" aria-hidden="true" />
      <h2>Starting the server</h2>
      <p>It rests when nobody uses it. This takes about a minute, and the page opens by itself.</p>
    </div>
  );
}

/** Shows the right thing while data loads or when loading fails. */
export function Loaded({ state, children }) {
  if (state.error?.status === 404) {
    return (
      <Empty title={state.error.message}>
        <p>
          The link may be old. <Link to="/">Go to the dashboard</Link>
        </p>
      </Empty>
    );
  }
  if (state.error) {
    return (
      <div className="notice" role="alert">
        <p>{state.error.message}</p>
        <button type="button" className="button" onClick={state.reload}>
          Try again
        </button>
      </div>
    );
  }
  if (!state.data) return state.starting ? <Starting /> : <Skeleton />;
  return children(state.data);
}

export function Empty({ title, children }) {
  return (
    <div className="empty">
      <FileSearch aria-hidden="true" />
      <h2>{title}</h2>
      {children}
    </div>
  );
}

export function Pager({ page, pages, onChange }) {
  if (pages <= 1) return null;
  return (
    <nav className="pager" aria-label="Pages">
      <button type="button" className="button" disabled={page <= 1} onClick={() => onChange(String(page - 1))}>
        <ChevronLeft aria-hidden="true" />
        Previous
      </button>
      <span>
        Page {page} of {pages}
      </span>
      <button type="button" className="button" disabled={page >= pages} onClick={() => onChange(String(page + 1))}>
        Next
        <ChevronRight aria-hidden="true" />
      </button>
    </nav>
  );
}

/** The search box and date range that the list screens share. */
/** This financial year and the five before it. */
export function recentYears() {
  const current = Number(financialYear(todayInIndia()).slice(0, 2));
  return Array.from({ length: 6 }, (_, back) => `${current - back}-${current - back + 1}`);
}

export function FilterBar({ filters, setFilter, clear, active, searchLabel, dates = true, children }) {
  return (
    <search className="filters">
      <label className="filter-search">
        <span>Search</span>
        <input type="search" placeholder={searchLabel} value={filters.q} onChange={(event) => setFilter('q', event.target.value)} />
      </label>
      {children}
      {dates && (
        <>
          <label>
            <span>Financial year</span>
            <select value={filters.fy ?? ''} onChange={(event) => setFilter('fy', event.target.value)}>
              <option value="">All years</option>
              {recentYears().map((year) => (
                <option key={year} value={year}>
                  20{year}
                </option>
              ))}
            </select>
          </label>
          <label>
            <span>From</span>
            <input type="date" value={filters.from} max={filters.to || undefined} onChange={(event) => setFilter('from', event.target.value)} />
          </label>
          <label>
            <span>To</span>
            <input type="date" value={filters.to} min={filters.from || undefined} onChange={(event) => setFilter('to', event.target.value)} />
          </label>
        </>
      )}
      {active && (
        <button type="button" className="button quiet" onClick={clear}>
          <X aria-hidden="true" />
          Clear filters
        </button>
      )}
    </search>
  );
}
