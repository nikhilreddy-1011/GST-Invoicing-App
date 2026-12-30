import { TableScroll } from './display.jsx';
import { formatDate } from '../../../shared/dates.js';
import { stateLabel } from '../../../shared/gst.js';
import { formatAmount, formatQuantity, formatRate } from '../../../shared/money.js';

const FORMATS = {
  money: formatAmount,
  rate: formatRate,
  quantity: (value) => (value < 0 ? `-${formatQuantity(-value)}` : formatQuantity(value)),
  state: stateLabel,
  date: formatDate,
  number: String,
  text: String,
};
const NUMERIC = ['money', 'rate', 'quantity', 'number'];
const ONE_LINE = ['gstin', 'number', 'invoiceNumber'];

const classFor = (column) =>
  [NUMERIC.includes(column.type) && 'num', column.type === 'money' && 'money', (column.type === 'date' || ONE_LINE.includes(column.key)) && 'nowrap']
    .filter(Boolean)
    .join(' ');

/** A table from the server that brings its own columns. `totalled` lists the columns to add up. */
export function ReportTable({ table, totalled = ['value', 'taxable', 'igst', 'cgst', 'sgst', 'tax'] }) {
  const hasTotals = table.rows.length > 1 && table.columns.some((column) => totalled.includes(column.key));
  const totalOf = (key) => formatAmount(table.rows.reduce((total, row) => total + row[key], 0));
  const show = (column, value) => (value === null || value === undefined ? '' : FORMATS[column.type](value));

  return (
    <TableScroll label={table.title} className="report-table">
      <table className="ledger">
        <thead>
          <tr>
            {table.columns.map((column) => (
              <th key={column.key} className={classFor(column)}>
                {column.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {table.rows.map((row, index) => (
            // Rows are never moved or edited here, so their position identifies them.
            <tr key={index}>
              {table.columns.map((column) => (
                <td key={column.key} className={classFor(column)}>
                  {show(column, row[column.key])}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
        {hasTotals && (
          <tfoot>
            <tr>
              {table.columns.map((column, index) => (
                <td key={column.key} className={classFor(column)}>
                  {totalled.includes(column.key) ? totalOf(column.key) : index === 0 && 'Total'}
                </td>
              ))}
            </tr>
          </tfoot>
        )}
      </table>
    </TableScroll>
  );
}
