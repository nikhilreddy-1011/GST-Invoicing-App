import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ArrowRight, FileText, Search, Users } from 'lucide-react';
import { api, query } from '../api.js';
import { Dialog } from './Dialog.jsx';
import { formatRupees } from '../../../shared/money.js';

const WAIT_MS = 180;
const SHOWN = 5;

/** Opened with Ctrl+K: jumps to a screen, an invoice or a customer. */
export function QuickSearch({ pages, onClose }) {
  const navigate = useNavigate();
  const [text, setText] = useState('');
  const [found, setFound] = useState([]);
  const [selected, setSelected] = useState(0);
  const list = useRef(null);

  useEffect(() => {
    const q = text.trim();
    if (!q) {
      setFound([]);
      return undefined;
    }
    let current = true;
    const timer = setTimeout(async () => {
      try {
        const [invoices, customers] = await Promise.all([api.get(`/invoices${query({ q })}`), api.get(`/customers${query({ q })}`)]);
        if (!current) return;
        setFound([
          ...invoices.rows.slice(0, SHOWN).map((invoice) => ({
            to: `/invoices/${invoice.id}`,
            label: invoice.number,
            detail: `${invoice.customerName}, ${formatRupees(invoice.total)}`,
            Icon: FileText,
          })),
          ...customers.slice(0, SHOWN).map((customer) => ({
            to: `/invoices?customerId=${customer.id}`,
            label: customer.name,
            detail: 'Invoices of this customer',
            Icon: Users,
          })),
        ]);
      } catch {
        // The list of screens still works without the server.
        if (current) setFound([]);
      }
    }, WAIT_MS);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [text]);

  const matchingPages = pages
    .filter((page) => page.label.toLowerCase().includes(text.trim().toLowerCase()))
    .map((page) => ({ ...page, detail: 'Go to this screen' }));
  const results = [...matchingPages, ...found];
  const index = Math.min(selected, results.length - 1);

  const open = (result) => {
    onClose();
    navigate(result.to);
  };
  const move = (step) => {
    const next = (index + step + results.length) % results.length;
    setSelected(next);
    list.current?.children[next]?.scrollIntoView({ block: 'nearest' });
  };

  return (
    <Dialog title="Quick search" onClose={onClose}>
      <div className="search-box">
        <Search aria-hidden="true" />
        <input
          autoFocus
          type="text"
          role="combobox"
          aria-label="Search"
          aria-expanded="true"
          aria-controls="quick-results"
          aria-activedescendant={results.length ? `quick-${index}` : undefined}
          placeholder="Screen, invoice number or customer"
          value={text}
          onChange={(event) => {
            setText(event.target.value);
            setSelected(0);
          }}
          onKeyDown={(event) => {
            if (!results.length) return;
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault();
              move(event.key === 'ArrowDown' ? 1 : -1);
            } else if (event.key === 'Enter') {
              event.preventDefault();
              open(results[index]);
            }
          }}
        />
      </div>
      <ul id="quick-results" role="listbox" aria-label="Results" className="quick-results" ref={list}>
        {results.map((result, position) => (
          <li
            key={result.to}
            id={`quick-${position}`}
            role="option"
            aria-selected={position === index}
            onPointerMove={() => setSelected(position)}
            onClick={() => open(result)}
          >
            <result.Icon aria-hidden="true" />
            <span>
              <strong>{result.label}</strong>
              <small>{result.detail}</small>
            </span>
            <ArrowRight className="go" aria-hidden="true" />
          </li>
        ))}
      </ul>
      {results.length === 0 && <p className="muted">Nothing found for “{text}”.</p>}
      <p className="quick-keys muted">
        <kbd>↑</kbd> <kbd>↓</kbd> to move, <kbd>Enter</kbd> to open, <kbd>Esc</kbd> to close
      </p>
    </Dialog>
  );
}
