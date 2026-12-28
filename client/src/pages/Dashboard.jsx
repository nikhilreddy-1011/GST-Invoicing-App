import { Link } from 'react-router-dom';
import { motion } from 'motion/react';
import { AlertTriangle, CalendarRange, CircleCheck, IndianRupee, Plus, TrendingUp, Wallet } from 'lucide-react';
import { useLoad, useTitle } from '../hooks.js';
import { GROUP, GROUP_ITEM } from '../motion.js';
import { CountUp } from '../components/CountUp.jsx';
import { Empty, Loaded, Money, PageHeader, StateTag } from '../components/display.jsx';
import { SalesChart } from '../components/SalesChart.jsx';
import { formatDate, formatMonth } from '../../../shared/dates.js';
import { formatRupees } from '../../../shared/money.js';

export function DashboardPage() {
  useTitle('Dashboard');
  const dashboard = useLoad('/dashboard');
  return (
    <>
      <PageHeader title="Dashboard">
        <Link className="button primary" to="/invoices/new">
          <Plus aria-hidden="true" />
          New invoice
        </Link>
      </PageHeader>
      <Loaded state={dashboard}>{(data) => (data.recentInvoices.length ? <Figures data={data} /> : <FirstSteps />)}</Loaded>
    </>
  );
}

function FirstSteps() {
  return (
    <Empty title="Your book is empty">
      <ol className="steps">
        <li>
          <Link to="/settings">Add your business details</Link>, including your GSTIN
        </li>
        <li>
          <Link to="/customers">Add a customer</Link>
        </li>
        <li>
          <Link to="/items">Add the items you sell</Link>
        </li>
        <li>
          <Link to="/invoices/new">Create your first invoice</Link>
        </li>
      </ol>
    </Empty>
  );
}

function Figures({ data }) {
  return (
    <motion.div className="dashboard" variants={GROUP} initial="initial" animate="animate">
      <Figure label={`Sales in ${formatMonth(data.today.slice(0, 7))}`} value={data.salesThisMonth} Icon={TrendingUp} note="Before GST, after credit notes" />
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

      <motion.section className="card span-2" variants={GROUP_ITEM}>
        <h2>Sales in the last six months</h2>
        <SalesChart trend={data.trend} />
      </motion.section>
      <motion.section className="card span-2" variants={GROUP_ITEM}>
        <h2>Top customers this year</h2>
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
