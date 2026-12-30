import { Link } from 'react-router-dom';
import { motion } from 'motion/react';
import { AlertTriangle, CalendarRange, Check, CircleCheck, IndianRupee, Plus, TrendingUp, Wallet } from 'lucide-react';
import { useAction, useFilters, useLoad, useTitle } from '../hooks.js';
import { api, BOOK_CHANGED, query } from '../api.js';
import { useToast } from '../components/Toast.jsx';
import { FormError } from '../components/forms.jsx';
import { GROUP, GROUP_ITEM } from '../motion.js';
import { CountUp } from '../components/CountUp.jsx';
import { Loaded, Money, PageHeader, StateTag } from '../components/display.jsx';
import { SalesChart } from '../components/SalesChart.jsx';
import { formatDate, formatMonth } from '../../../shared/dates.js';
import { formatRupees } from '../../../shared/money.js';

export function DashboardPage() {
  useTitle('Dashboard');
  const { filters, setFilter } = useFilters(['from', 'to']);
  const dashboard = useLoad(`/dashboard${query({ from: filters.from, to: filters.to })}`);
  return (
    <>
      <PageHeader title="Dashboard">
        <Link className="button primary" to="/invoices/new">
          <Plus aria-hidden="true" />
          New invoice
        </Link>
      </PageHeader>
      <Loaded state={dashboard}>
        {(data) => (data.recentInvoices.length ? <Figures data={data} filters={filters} setFilter={setFilter} /> : <FirstSteps onSample={dashboard.reload} />)}
      </Loaded>
    </>
  );
}

/** What to do before the first invoice. Steps that are done get a tick. */
function FirstSteps({ onSample }) {
  const business = useLoad('/business');
  const customers = useLoad('/customers');
  const items = useLoad('/items');
  const steps = [
    { to: '/settings', label: 'Add your business details', note: 'Your GSTIN decides which tax applies.', done: Boolean(business.data?.business) },
    { to: '/customers', label: 'Add a customer', note: 'With or without a GSTIN.', done: customers.data?.length > 0 },
    { to: '/items', label: 'Add the items you sell', note: 'With their HSN or SAC code and GST rate.', done: items.data?.length > 0 },
    { to: '/invoices/new', label: 'Create your first invoice', note: 'The tax is worked out for you.', done: false },
  ];
  const next = steps.findIndex((step) => !step.done);
  const unused = business.data && customers.data && items.data && next === 0 && steps.every((step) => !step.done);
  return (
    <section className="card first-steps">
      <h2>Four steps to your first invoice</h2>
      <ol>
        {steps.map(({ to, label, note, done }, index) => (
          <li key={to} className={done ? 'done' : undefined}>
            <span className="step-mark" aria-hidden="true">
              {done ? <Check /> : index + 1}
            </span>
            <span>
              <Link to={to}>{label}</Link>
              {done && <span className="visually-hidden"> (done)</span>}
              <small>{note}</small>
            </span>
            {index === next && (
              <Link className="button primary" to={to} aria-label={`Start: ${label}`}>
                Start
              </Link>
            )}
          </li>
        ))}
      </ol>
      <p className="muted">
        New to the app? <Link to="/help">Read the short guide</Link>.
      </p>
      {unused && <AddSample onAdded={onSample} />}
    </section>
  );
}

/** Only for a book in which nothing was entered. The server checks that again. */
function AddSample({ onAdded }) {
  const toast = useToast();
  const add = useAction(async () => {
    await api.post('/sample');
    toast('Sample records added.');
    window.dispatchEvent(new Event(BOOK_CHANGED));
    onAdded();
  });
  return (
    <div className="add-sample">
      <p>
        <strong>Only want to look around?</strong> Fill this empty book with a made-up business. The records stay in this account, so do not use it for your
        real invoices afterwards.
      </p>
      <button type="button" className="button" disabled={add.busy} onClick={() => add.run()}>
        {add.busy && <span className="spinner" aria-hidden="true" />}
        {add.busy ? 'Adding…' : 'Add sample records'}
      </button>
      <FormError error={add.error} />
    </div>
  );
}

/** Paid and unpaid invoices between two dates. Without dates it covers this financial year. */
function PeriodFigures({ period, filters, setFilter }) {
  return (
    <motion.section className="card span-4" variants={GROUP_ITEM}>
      <h2>Invoices by date</h2>
      <div className="filters">
        <label>
          <span>From</span>
          <input type="date" value={filters.from || period.from} max={filters.to || period.to} onChange={(event) => setFilter('from', event.target.value)} />
        </label>
        <label>
          <span>To</span>
          <input type="date" value={filters.to || period.to} min={filters.from || period.from} onChange={(event) => setFilter('to', event.target.value)} />
        </label>
      </div>
      <dl className="totals wide">
        <div>
          <dt>Sales before GST, after notes</dt>
          <dd>{formatRupees(period.sales)}</dd>
        </div>
        <div>
          <dt>Paid invoices ({period.paidCount})</dt>
          <dd>{formatRupees(period.paidTotal)}</dd>
        </div>
        <div>
          <dt>Unpaid and part-paid invoices ({period.unpaidCount})</dt>
          <dd>{formatRupees(period.unpaidTotal)}</dd>
        </div>
      </dl>
    </motion.section>
  );
}

function Figures({ data, filters, setFilter }) {
  return (
    <motion.div className="dashboard" variants={GROUP} initial="initial" animate="animate">
      <Figure label={`Sales in ${formatMonth(data.today.slice(0, 7))}`} value={data.salesThisMonth} Icon={TrendingUp} note="Before GST, after credit and debit notes" />
      <Figure label="Sales this financial year" value={data.salesThisYear} Icon={CalendarRange} note={`Since ${formatDate(data.yearStart)}`} />
      <Figure label="Received this month" value={data.receivedThisMonth} Icon={Wallet} note={<Link to="/payments">See payments</Link>} />
      <Figure
        label="Customers owe you"
        value={data.due}
        Icon={IndianRupee}
        featured
        note={
          data.overdue > 0 ? (
            <Link to="/invoices?status=overdue">
              <AlertTriangle aria-hidden="true" />
              {formatRupees(data.overdue)} is overdue
            </Link>
          ) : (
            'Nothing is overdue'
          )
        }
      />

      <PeriodFigures period={data.period} filters={filters} setFilter={setFilter} />

      <motion.section className="card span-2" variants={GROUP_ITEM}>
        <h2>Sales in the last six months</h2>
        <SalesChart trend={data.trend} />
      </motion.section>
      <motion.section className="card span-2" variants={GROUP_ITEM}>
        <h2>Top customers in these dates</h2>
        <TopCustomers customers={data.topCustomers} />
      </motion.section>

      <motion.section className="card span-2" variants={GROUP_ITEM}>
        <h2>Overdue invoices</h2>
        {data.overdueInvoices.length === 0 ? (
          <p className="all-good">
            <CircleCheck aria-hidden="true" />
            Nothing is overdue.
          </p>
        ) : (
          <InvoiceList
            invoices={data.overdueInvoices}
            detail={(invoice) => `was due on ${formatDate(invoice.dueDate)}`}
            amount={(invoice) => <Money value={invoice.balance} />}
          />
        )}
      </motion.section>
      <motion.section className="card span-2" variants={GROUP_ITEM}>
        <h2>Latest invoices</h2>
        <InvoiceList
          invoices={data.recentInvoices}
          detail={(invoice) => formatDate(invoice.invoiceDate)}
          amount={(invoice) => (
            <>
              <Money value={invoice.total} />
              <StateTag state={invoice.state} />
            </>
          )}
        />
      </motion.section>
    </motion.div>
  );
}

function Figure({ label, value, note, Icon, featured }) {
  return (
    <motion.section className={featured ? 'card figure featured' : 'card figure'} variants={GROUP_ITEM}>
      <span className="figure-icon">
        <Icon aria-hidden="true" />
      </span>
      <h2>{label}</h2>
      <p className="figure-value">
        <CountUp value={value} />
      </p>
      <p className="figure-note">{note}</p>
    </motion.section>
  );
}

function TopCustomers({ customers }) {
  const largest = customers[0]?.sales ?? 1;
  return (
    <ol className="top-customers">
      {customers.map((customer, index) => (
        <li key={customer.id}>
          <Link to={`/invoices?customerId=${customer.id}`}>{customer.name}</Link>
          <Money value={customer.sales} />
          <span className="meter">
            <motion.span
              initial={{ scaleX: 0 }}
              animate={{ scaleX: customer.sales / largest }}
              transition={{ duration: 0.8, delay: 0.25 + index * 0.07, ease: [0.22, 1, 0.36, 1] }}
            />
          </span>
        </li>
      ))}
    </ol>
  );
}

function InvoiceList({ invoices, detail, amount }) {
  return (
    <ul className="invoice-list">
      {invoices.map((invoice) => (
        <li key={invoice.id}>
          <Link to={`/invoices/${invoice.id}`}>
            <span>
              <strong>{invoice.customerName}</strong>
              <small>
                {invoice.number}, {detail(invoice)}
              </small>
            </span>
            <span className="invoice-amount">{amount(invoice)}</span>
          </Link>
        </li>
      ))}
    </ul>
  );
}
