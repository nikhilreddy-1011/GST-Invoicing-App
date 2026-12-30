import { stateLabel } from '../../shared/gst.js';
import { formatQuantity, formatRate, toDecimal } from '../../shared/money.js';

// Reports are tables that carry their own column definitions, so the screen, the CSV
// file and the JSON file all show the same thing.
export const text = (key, label) => ({ key, label, type: 'text' });
export const money = (key, label) => ({ key, label, type: 'money' });
export const date = (key, label) => ({ key, label, type: 'date' });

const EXPORT_FORMATS = {
  money: toDecimal,
  rate: formatRate,
  quantity: (value) => (value < 0 ? `-${formatQuantity(-value)}` : formatQuantity(value)),
  state: stateLabel,
  // Spreadsheets read this form as a date and sort it correctly.
  date: (value) => value,
  number: String,
  // Excel runs text that starts with these characters as a formula. A leading apostrophe stops that.
  text: (value) => (/^[=+\-@\t\r]/.test(value) ? `'${value}` : value),
};

const csvCell = (value) => (/[",\n\r]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value);
export const csvLine = (cells) => cells.map((cell) => csvCell(String(cell))).join(',');

export function tableToCsv(table) {
  const format = (column, value) => (value === null || value === undefined ? '' : EXPORT_FORMATS[column.type](value));
  return [
    csvLine(table.columns.map((column) => column.label)),
    ...table.rows.map((row) => csvLine(table.columns.map((column) => format(column, row[column.key])))),
  ];
}

/** The byte order mark makes Excel read the file as UTF-8. */
export const csvFile = (lines) => `\uFEFF${lines.join('\r\n')}\r\n`;
