import { Link } from 'react-router-dom';
import { query } from '../api.js';
import { useFilters, useLoad, useTitle } from '../hooks.js';
import { Empty, FilterBar, Loaded, Money, PageHeader, Pager, PAYMENT_MODES, TableScroll } from '../components/display.jsx';
import { formatDate } from '../../../shared/dates.js';

export function PaymentsPage() {
  useTitle('Payments');
  const { filters, setFilter, clear, active } = useFilters(['q', 'from', 'to', 'fy']);
  const list = useLoad(`/payments${query(filters)}`);

  return (
    <>
      <PageHeader title="Payments received" />
      <FilterBar {...{ filters, setFilter, clear, active }} searchLabel="Invoice, customer or reference" />
      <Loaded state={list}>
        {(data) =>
          data.rows.length === 0 ? (
            <Empty title={active ? 'No payment matches these filters' : 'No payments yet'}>
              <p>
                To record a payment, open its invoice from the <Link to="/invoices">invoice list</Link>.
              </p>
            </Empty>
          ) : (
            <>
              <TableScroll label="Payments">
                <table className="ledger">
                  <thead>
                    <tr>
                      <th>Date</th>
                      <th>Invoice</th>
                      <th>Customer</th>
                      <th>Received by</th>
                      <th>Reference</th>
                      <th className="num">Amount</th>
                      <th>Receipt</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.rows.map((payment) => (
                      <tr key={payment.id}>
                        <td className="nowrap">{formatDate(payment.paymentDate)}</td>
                        <td className="nowrap">
                          <Link to={`/invoices/${payment.invoiceId}`}>{payment.invoiceNumber}</Link>
                        </td>
                        <td>{payment.customerName}</td>
                        <td>{PAYMENT_MODES[payment.mode]}</td>
                        <td>{payment.reference}</td>
                        <td className="num">
                          <Money value={payment.amount} />
                        </td>
                        <td>
                          <a href={`/api/payments/${payment.id}/receipt`} target="_blank" rel="noreferrer">
                            Open
                          </a>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr>
                      <td colSpan={5}>
                        {data.count} {data.count === 1 ? 'payment' : 'payments'}
                      </td>
                      <td className="num">
                        <Money value={data.total} />
                      </td>
                      <td />
                    </tr>
                  </tfoot>
                </table>
              </TableScroll>
              <Pager page={data.page} pages={data.pages} onChange={(page) => setFilter('page', page)} />
            </>
          )
        }
      </Loaded>
    </>
  );
}
