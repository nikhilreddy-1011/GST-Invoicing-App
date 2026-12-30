import { useMemo, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { AnimatePresence, motion } from 'motion/react';
import { AlertTriangle, ArrowRight, Plus, Trash2, UserPlus } from 'lucide-react';
import { api, query } from '../api.js';
import { keyedSender } from '../requestKeys.js';
import { useAction, useLoad, useTitle } from '../hooks.js';
import { useToast } from '../components/Toast.jsx';
import { Dialog } from '../components/Dialog.jsx';
import { Empty, Loaded, PageHeader, TableScroll } from '../components/display.jsx';
import { Field, FormError, ScaledInput, SelectField, StateField, TextField } from '../components/forms.jsx';
import { CustomerForm } from './Customers.jsx';
import { addDays, financialYear, formatDate, isRealDate } from '../../../shared/dates.js';
import { ratesFor, stateName, stateTaxName, SUPPLY_CLASSES, UNITS } from '../../../shared/gst.js';
import { formatAmount, formatRate, formatRupees } from '../../../shared/money.js';
import { calculateInvoice } from '../../../shared/tax.js';
import { assessLine } from '../../../shared/catalogue.js';
import { goodsCategory, isOverseasOrSez, UNSUPPORTED } from '../../../shared/support.js';
import { amountInWords } from '../../../shared/words.js';

let nextKey = 1;
const newLine = (values = {}) => ({
  key: nextKey++,
  itemId: null,
  description: '',
  hsnSac: '',
  unit: 'NOS',
  qtyMilli: 1000,
  pricePaise: null,
  discountType: 'percent',
  discountValue: 0,
  rateBp: 1800,
  supplyClass: '',
  confirmReason: '',
  ...values,
});

/** What differs between the two documents that this editor makes. */
const KINDS = {
  invoice: {
    name: 'Invoice',
    path: '/invoices',
    first: { key: 'invoiceDate', label: 'Invoice date' },
    last: { key: 'dueDate', label: 'Due date' },
    note: (business) =>
      `An invoice dated today gets the number ${business.nextInvoice.number}. You can edit an invoice until a payment, credit note or debit note is recorded on it.`,
  },
  quotation: {
    name: 'Quotation',
    path: '/quotations',
    first: { key: 'quotationDate', label: 'Quotation date' },
    last: { key: 'validUntil', label: 'Valid until' },
    note: () => 'A quotation is an offer. You can change it until you make an invoice from it.',
  },
};

/** ?copy=ID starts from another invoice and ?quotation=ID turns a quotation into an invoice. */
export function InvoiceEditorPage() {
  const { id } = useParams();
  const [params] = useSearchParams();
  const quotationId = params.get('quotation');
  const copyId = params.get('copy');
  if (id) return <EditorPage kind={KINDS.invoice} title="Edit invoice" source={`/invoices/${encodeURIComponent(id)}`} editing />;
  let source = null;
  if (quotationId) source = `/quotations/${encodeURIComponent(quotationId)}`;
  else if (copyId) source = `/invoices/${encodeURIComponent(copyId)}`;
  return <EditorPage kind={KINDS.invoice} title="New invoice" source={source} quotationId={quotationId ? Number(quotationId) : null} />;
}

export function QuotationEditorPage() {
  const { id } = useParams();
  return (
    <EditorPage
      kind={KINDS.quotation}
      title={id ? 'Edit quotation' : 'New quotation'}
      source={id ? `/quotations/${encodeURIComponent(id)}` : null}
      editing={Boolean(id)}
    />
  );
}

/** Loads everything the editor needs before it opens. */
function EditorPage({ kind, title, source, editing = false, quotationId = null }) {
  useTitle(title);
  const business = useLoad('/business');
  const customers = useLoad('/customers');
  const items = useLoad('/items');
  const original = useLoad(source);

  const editor = (document) => (
    <Loaded state={customers}>
      {(customerList) => (
        <Loaded state={items}>
          {(itemList) => (
            <Editor
              kind={kind}
              business={business.data.business}
              today={business.data.today}
              note={editing && kind === KINDS.invoice ? 'The invoice keeps its number. The earlier version is kept in its history.' : kind.note(business.data)}
              customers={customerList}
              reloadCustomers={customers.reload}
              items={itemList}
              original={document}
              editing={editing}
              quotationId={quotationId}
            />
          )}
        </Loaded>
      )}
    </Loaded>
  );

  return (
    <>
      <PageHeader title={title} />
      <Loaded state={business}>
        {(data) => {
          if (!data.business) return <BusinessMissing />;
          return source ? <Loaded state={original}>{editor}</Loaded> : editor(null);
        }}
      </Loaded>
    </>
  );
}

function BusinessMissing() {
  return (
    <Empty title="Add your business details first">
      <p>Your name, GSTIN and state appear on every invoice and decide which tax applies.</p>
      <p>
        <Link className="button primary" to="/settings">
          Add business details
        </Link>
      </p>
    </Empty>
  );
}

function Editor({ kind, business, today, note, customers, reloadCustomers, items, original, editing, quotationId }) {
  const revising = editing && kind === KINDS.invoice;
  const { first, last } = kind;
  const navigate = useNavigate();
  const toast = useToast();
  const [addingCustomer, setAddingCustomer] = useState(false);
  const [keyed] = useState(() => keyedSender(kind.path));
  const [form, setForm] = useState(() => ({
    // An archived customer is not in the list, so the user has to choose again.
    customerId: customers.some((entry) => entry.id === original?.customerId) ? original.customerId : null,
    [first.key]: editing ? original[first.key] : today,
    [last.key]: editing ? original[last.key] : addDays(today, business.paymentDays),
    placeOfSupply: original?.placeOfSupply ?? business.stateCode,
    shipTo: original?.shipTo ?? '',
    notes: original?.notes ?? '',
    terms: original?.terms ?? business.terms,
    discountType: original?.discountType ?? 'amount',
    discountValue: original?.discountValue ?? 0,
    // Never chosen for the user: a new document starts unanswered.
    reverseCharge: original?.reverseCharge ?? '',
  }));
  const [reason, setReason] = useState('');
  const [lines, setLines] = useState(() =>
    original
      ? original.lines.map(({ itemId, description, hsnSac, unit, qtyMilli, pricePaise, discountType, discountValue, rateBp, supplyClass, confirmReason, rateBasis }) =>
          newLine({
            itemId,
            description,
            hsnSac,
            unit,
            qtyMilli,
            pricePaise,
            discountType,
            discountValue,
            rateBp,
            supplyClass,
            // A copy is a new sale, so its confirmations are written afresh.
            confirmReason: editing || quotationId ? confirmReason : '',
            // Entered before the catalogue: the server leaves it alone while these stay the same.
            kept: editing && !rateBasis ? { description, hsnSac, rateBp, supplyClass } : null,
            // Confirmed by hand on this invoice: it stays so while these stay the same.
            confirmed: editing && rateBasis === 'confirmed' ? { description, hsnSac, rateBp, supplyClass } : null,
          }),
        )
      : [newLine()],
  );

  const change = (values) => {
    setForm((previous) => ({ ...previous, ...values }));
    save.clearErrors(Object.keys(values));
  };
  const changeLine = (index, values) => {
    setLines((previous) => previous.map((line, position) => (position === index ? { ...line, ...values } : line)));
    // A new code or rate is a new question, so what was said about the old one goes too.
    const answered = 'hsnSac' in values || 'rateBp' in values ? [...Object.keys(values), 'rateBp', 'supplyClass', 'confirmReason'] : Object.keys(values);
    save.clearErrors(answered.map((name) => `lines.${index}.${name}`));
  };
  const removeLine = (index) => {
    setLines((previous) => previous.filter((_, position) => position !== index));
    // Errors are stored by position, and the positions have just moved.
    save.reset();
  };
  const chooseCustomer = (customer) => change({ customerId: customer.id, placeOfSupply: customer.stateCode });

  const isInterState = form.placeOfSupply !== business.stateCode;
  const preview = useMemo(() => {
    const complete = lines.map((line) => ({
      ...line,
      qtyMilli: line.qtyMilli ?? 0,
      pricePaise: line.pricePaise ?? 0,
      discountValue: line.discountValue ?? 0,
    }));
    return calculateInvoice(complete, {
      isInterState,
      roundToRupee: business.roundToRupee,
      discount: { type: form.discountType, value: form.discountValue ?? 0 },
    });
  }, [lines, isInterState, business.roundToRupee, form.discountType, form.discountValue]);
  const onDocument = preview.lines.reduce((sum, line) => sum + line.invoiceDiscount, 0);

  const save = useAction(async () => {
    const input = { ...form, lines: lines.map(({ key: _key, kept: _kept, confirmed: _confirmed, ...line }) => line) };
    if (quotationId) input.quotationId = quotationId;
    if (revising) Object.assign(input, { reason, revision: original.revision });
    const saved = editing ? await api.put(`${kind.path}/${original.id}`, input) : await keyed(input, (key) => api.post(kind.path, input, key));
    toast(`${kind.name} ${saved.number} ${editing ? 'saved' : 'created'}.`);
    navigate(`${kind.path}/${saved.id}`, { replace: true });
  });
  const fields = save.error?.fields ?? {};
  const customer = customers.find((entry) => entry.id === form.customerId);
  // Why nothing can be saved, and no tax is shown. There is no way past these.
  const blocked = [
    ...new Set(
      [
        customer && isOverseasOrSez(customer.supplyLocation) && UNSUPPORTED.exportSez,
        form.reverseCharge === 'yes' && UNSUPPORTED.reverseCharge,
        ...lines.map((line) => UNSUPPORTED[goodsCategory(line)]),
      ].filter(Boolean),
    ),
  ];
  const stateTax = stateTaxName(form.placeOfSupply);

  return (
    <>
      <form
        noValidate
        className="editor"
        onSubmit={(event) => {
          event.preventDefault();
          save.run();
        }}
      >
        <TaxRoute from={business.stateCode} to={form.placeOfSupply} />
        <section className="form-grid card">
          <div className="span-2 with-action">
            <SelectField
              label="Customer"
              value={form.customerId ?? ''}
              onChange={(value) => {
                const chosen = customers.find((entry) => entry.id === Number(value));
                if (chosen) chooseCustomer(chosen);
                else change({ customerId: null });
              }}
              error={fields.customerId}
              hint={customer && (customer.gstin ? `GSTIN ${customer.gstin}` : 'No GSTIN, so this is a B2C sale.')}
            >
              <option value="">Choose a customer</option>
              {customers.map((entry) => (
                <option key={entry.id} value={entry.id}>
                  {entry.name}
                </option>
              ))}
            </SelectField>
            <button type="button" className="button" onClick={() => setAddingCustomer(true)}>
              <UserPlus aria-hidden="true" />
              Add customer
            </button>
          </div>
          <StateField
            label="Place of supply"
            className="span-2"
            value={form.placeOfSupply}
            onChange={(placeOfSupply) => change({ placeOfSupply })}
            error={fields.placeOfSupply}
            hint={
              customer && customer.stateCode !== form.placeOfSupply
                ? `Check this: the customer's state is ${stateName(customer.stateCode)}. ${isInterState ? 'IGST' : `CGST and ${stateTax}`} applies to the place chosen here.`
                : isInterState
                  ? 'A different state from yours, so IGST applies.'
                  : `Same state as yours, so CGST and ${stateTax} apply.`
            }
          />
          <SelectField
            label="Does reverse charge apply?"
            value={form.reverseCharge}
            onChange={(reverseCharge) => change({ reverseCharge })}
            error={fields.reverseCharge}
            hint="Yes means the buyer, not you, pays the GST."
          >
            <option value="">Choose</option>
            <option value="no">No</option>
            <option value="yes">Yes</option>
          </SelectField>
          {customer && !customer.supplyLocation && (
            <p className="span-2 unsupported" role="alert">
              Edit this customer and say whether they are in India, an SEZ or outside India.
            </p>
          )}
          <TextField
            label={first.label}
            type="date"
            max={kind === KINDS.invoice ? today : undefined}
            value={form[first.key]}
            onChange={(value) => change({ [first.key]: value, [last.key]: value ? addDays(value, business.paymentDays) : form[last.key] })}
            error={fields[first.key]}
          />
          <TextField
            label={last.label}
            type="date"
            min={form[first.key]}
            value={form[last.key]}
            onChange={(value) => change({ [last.key]: value })}
            error={fields[last.key]}
          />
          {kind === KINDS.invoice && <DateNotes date={form.invoiceDate} today={today} except={revising ? original.id : 0} />}
          <TextField
            label="Delivery address"
            optional
            className="span-2"
            value={form.shipTo}
            onChange={(shipTo) => change({ shipTo })}
            error={fields.shipTo}
            hint="Only if it differs from the customer's address."
          />
        </section>

        <section className="card">
          <h2>Items</h2>
          <datalist id="item-names">
            {items.map((item) => (
              <option key={item.id} value={item.name} />
            ))}
          </datalist>
          <TableScroll label="Items" className="line-scroll">
            <table className="ledger line-editor">
              <thead>
                <tr>
                  <th className="col-item">Item</th>
                  <th>HSN/SAC</th>
                  <th>Quantity</th>
                  <th>Unit</th>
                  <th>Price ₹</th>
                  <th>Discount</th>
                  <th>GST</th>
                  <th className="num">Taxable ₹</th>
                  <th className="num">Tax ₹</th>
                  <th>
                    <span className="visually-hidden">Remove</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {lines.map((line, index) => (
                  <LineRow
                    key={line.key}
                    line={line}
                    index={index}
                    items={items}
                    date={form[first.key] || today}
                    amounts={preview.lines[index]}
                    blocked={blocked.length > 0}
                    errorFor={(name) => fields[`lines.${index}.${name}`]}
                    onChange={(values) => changeLine(index, values)}
                    onRemove={lines.length > 1 ? () => removeLine(index) : null}
                  />
                ))}
              </tbody>
            </table>
          </TableScroll>
          <button type="button" className="button" onClick={() => setLines([...lines, newLine()])}>
            <Plus aria-hidden="true" />
            Add another item
          </button>
        </section>

        {blocked.length > 0 && (
          <div className="card unsupported" role="alert">
            {blocked.map((message) => (
              <p key={message}>{message}</p>
            ))}
          </div>
        )}

        <section className="editor-end">
          <div className="card">
            <TextField label="Notes" optional multiline rows={2} value={form.notes} onChange={(notes) => change({ notes })} error={fields.notes} />
            <TextField label="Terms" optional multiline rows={3} value={form.terms} onChange={(terms) => change({ terms })} error={fields.terms} />
            <Field label="Discount on the whole document" optional error={fields.discountValue} hint="Shared among the items before tax.">
              {(props) => (
                <div className="joined">
                  <ScaledInput {...props} places={2} value={form.discountValue} onChange={(discountValue) => change({ discountValue: discountValue ?? 0 })} />
                  <select value={form.discountType} onChange={(event) => change({ discountType: event.target.value })} aria-label="Document discount type">
                    <option value="percent">%</option>
                    <option value="amount">₹</option>
                  </select>
                </div>
              )}
            </Field>
            {revising && (
              <TextField label="Reason for the change" value={reason} onChange={(value) => { setReason(value); save.clearErrors(['reason']); }} error={fields.reason} />
            )}
          </div>
          <div className="totals-box card" aria-live="polite">
            {blocked.length > 0 ? (
              <p>Tax and totals are not calculated for an unsupported transaction.</p>
            ) : (
            <>
            <dl className="totals">
              <TotalRow label="Amount" value={preview.gross} />
              {preview.discount - onDocument !== 0 && <TotalRow label="Item discounts" value={onDocument - preview.discount} />}
              {onDocument !== 0 && <TotalRow label="Discount on the document" value={-onDocument} />}
              <TotalRow label="Taxable value" value={preview.taxable} />
              {isInterState ? (
                <TotalRow label="IGST" value={preview.igst} />
              ) : (
                <>
                  <TotalRow label="CGST" value={preview.cgst} />
                  <TotalRow label={stateTax} value={preview.sgst} />
                </>
              )}
              {preview.roundOff !== 0 && <TotalRow label="Round off" value={preview.roundOff} />}
              <div className="grand">
                <dt>Total</dt>
                <dd>{formatRupees(preview.total)}</dd>
              </div>
            </dl>
            {preview.total > 0 && <p className="muted">{amountInWords(preview.total)}</p>}
            </>
            )}
          </div>
        </section>

        <FormError error={save.error} />
        <div className="form-actions">
          <button type="submit" className="button primary" disabled={save.busy || blocked.length > 0}>
            {save.busy && <span className="spinner" aria-hidden="true" />}
            {save.busy ? 'Saving…' : `${editing ? 'Save' : 'Create'} ${kind.name.toLowerCase()}`}
          </button>
          <Link className="button" to={editing ? `${kind.path}/${original.id}` : kind.path}>
            Discard
          </Link>
          <p className="muted">{note}</p>
        </div>
      </form>

      <AnimatePresence>
        {addingCustomer && (
          <Dialog title="Add customer" onClose={() => setAddingCustomer(false)}>
            <CustomerForm
              onClose={() => setAddingCustomer(false)}
              onSaved={async (saved) => {
                await reloadCustomers();
                chooseCustomer(saved);
                setAddingCustomer(false);
              }}
            />
          </Dialog>
        )}
      </AnimatePresence>
    </>
  );
}

/**
 * Says when a date breaks the order of the invoice numbers, or belongs to another year's series. It
 * stops nobody: whether the date is right is for the owner and their accountant to decide.
 */
function DateNotes({ date, today, except }) {
  const valid = isRealDate(date) && date <= today;
  const check = useLoad(valid ? `/invoices/date-check${query({ date, except: except || '' })}` : null);
  const found = valid && check.data?.date === date ? check.data : null;
  const later = found?.laterInvoice;
  const otherYear = found && !except && financialYear(date) !== financialYear(today);
  if (!later && !otherYear) return null;
  return (
    <div className="date-note" role="status">
      <AlertTriangle aria-hidden="true" />
      <div>
        {later && (
          <p>
            <strong>This date is earlier than your latest invoice.</strong> {later.number} is dated {formatDate(later.date)}.{' '}
            {except ? 'This invoice keeps its number' : `This invoice would get ${found.nextNumber}`}, so the numbers would not follow the dates. You can still
            save it. If you are not sure, ask your accountant first.
          </p>
        )}
        {otherYear && (
          <p>
            <strong>This date is in financial year 20{found.fy}.</strong> The invoice takes the next number of that year, {found.nextNumber}. If the returns for
            that month are filed, ask your accountant first.
          </p>
        )}
      </div>
    </div>
  );
}

/** Shows where the goods go and which tax that means. It changes as soon as the state does. */
function TaxRoute({ from, to }) {
  const isInterState = from !== to;
  const taxes = isInterState ? ['IGST'] : ['CGST', stateTaxName(to)];
  return (
    <div className="tax-route">
      <span>{stateName(from)}</span>
      <motion.span key={to} className="route-arrow" initial={{ x: -14, opacity: 0 }} animate={{ x: 0, opacity: 1 }}>
        <ArrowRight aria-label="to" />
      </motion.span>
      <motion.span key={`to-${to}`} initial={{ y: 10, opacity: 0 }} animate={{ y: 0, opacity: 1 }}>
        {stateName(to)}
      </motion.span>
      <span className="route-taxes">
        <AnimatePresence initial={false}>
          {taxes.map((tax) => (
            <motion.strong key={tax} layout initial={{ opacity: 0, scale: 0.6 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: 0.6 }}>
              {tax}
            </motion.strong>
          ))}
        </AnimatePresence>
      </span>
    </div>
  );
}

function LineRow({ line, index, items, date, amounts, blocked, errorFor, onChange, onRemove }) {
  const rates = ratesFor(date, line.hsnSac);
  const position = `item ${index + 1}`;
  const errors = ['description', 'hsnSac', 'qtyMilli', 'unit', 'pricePaise', 'discountValue', 'rateBp', 'supplyClass', 'confirmReason']
    .map(errorFor)
    .filter(Boolean);
  const unchanged = line.kept && Object.entries(line.kept).every(([name, value]) => line[name] === value);
  const confirmedBefore = line.confirmed && Object.entries(line.confirmed).every(([name, value]) => line[name] === value);
  // Nothing to say about a line until it has a code.
  const assessment = /^(\d{4}|\d{6}|\d{8})$/.test(line.hsnSac) && !unchanged ? assessLine({ ...line, taxable: amounts.taxable, qtyMilli: line.qtyMilli ?? 0 }, date) : null;
  // Also when the server asks for a reason although this screen did not expect it.
  const asksReason = !unchanged && (assessment?.status === 'unverified' || confirmedBefore || Boolean(errorFor('confirmReason')));
  const errorId = `line-${line.key}-errors`;
  const control = (name, label) => ({
    'aria-label': `${label}, ${position}`,
    'aria-invalid': errorFor(name) ? true : undefined,
    'aria-describedby': errorFor(name) ? errorId : undefined,
  });

  const changeDescription = (description) => {
    const item = items.find((entry) => entry.name === description);
    if (!item) {
      onChange({ description, itemId: null });
      return;
    }
    const { hsnSac, unit, pricePaise, rateBp, supplyClass } = item;
    onChange({ description, itemId: item.id, hsnSac, unit, pricePaise, rateBp, supplyClass });
  };

  return (
    <>
      <tr className={errors.length ? 'line row-with-error' : 'line'}>
        <td data-label="Item">
          <input
            list="item-names"
            placeholder="Type to find an item"
            value={line.description}
            onChange={(event) => changeDescription(event.target.value)}
            {...control('description', 'Description')}
          />
        </td>
        <td data-label="HSN/SAC">
          <input
            className="w-code"
            inputMode="numeric"
            value={line.hsnSac}
            onChange={(event) => onChange({ hsnSac: event.target.value })}
            {...control('hsnSac', 'HSN or SAC')}
          />
        </td>
        <td data-label="Quantity">
          <ScaledInput
            className="w-number"
            places={3}
            value={line.qtyMilli}
            onChange={(qtyMilli) => onChange({ qtyMilli })}
            {...control('qtyMilli', 'Quantity')}
          />
        </td>
        <td data-label="Unit">
          <select value={line.unit} onChange={(event) => onChange({ unit: event.target.value })} {...control('unit', 'Unit')}>
            {UNITS.map((unit) => (
              <option key={unit.code} value={unit.code} title={unit.name}>
                {unit.code}
              </option>
            ))}
          </select>
        </td>
        <td data-label="Price ₹">
          <ScaledInput
            className="w-amount"
            places={2}
            value={line.pricePaise}
            onChange={(pricePaise) => onChange({ pricePaise })}
            {...control('pricePaise', 'Price')}
          />
        </td>
        <td data-label="Discount">
          <div className="joined">
            {/* Percent is stored with two decimals and rupees as paise, so both use two places. */}
            <ScaledInput
              className="w-number"
              places={2}
              value={line.discountValue}
              onChange={(discountValue) => onChange({ discountValue: discountValue ?? 0 })}
              {...control('discountValue', 'Discount')}
            />
            <select value={line.discountType} onChange={(event) => onChange({ discountType: event.target.value })} aria-label={`Discount type, ${position}`}>
              <option value="percent">%</option>
              <option value="amount">₹</option>
            </select>
          </div>
        </td>
        <td data-label="GST">
          <select value={line.rateBp} onChange={(event) => onChange({ rateBp: Number(event.target.value) })} {...control('rateBp', 'GST rate')}>
            {!rates.includes(line.rateBp) && <option value={line.rateBp}>{formatRate(line.rateBp)} (not valid)</option>}
            {rates.map((rate) => (
              <option key={rate} value={rate}>
                {formatRate(rate)}
              </option>
            ))}
          </select>
          {line.rateBp === 0 && (
            <select value={line.supplyClass} onChange={(event) => onChange({ supplyClass: event.target.value })} aria-label={`Type of 0% sale, ${position}`}>
              <option value="">0% type</option>
              {SUPPLY_CLASSES.map(({ code, name }) => (
                <option key={code} value={code}>
                  {name}
                </option>
              ))}
            </select>
          )}
        </td>
        <td className="num money" data-label="Taxable ₹">
          {blocked ? '—' : formatAmount(amounts.taxable)}
        </td>
        <td className="num money" data-label="Tax ₹">
          {blocked ? '—' : formatAmount(amounts.cgst + amounts.sgst + amounts.igst)}
        </td>
        <td className="line-remove">
          {onRemove && (
            <button type="button" className="icon-button remove" aria-label={`Remove ${position}`} title="Remove" onClick={onRemove}>
              <Trash2 />
            </button>
          )}
        </td>
      </tr>
      {(unchanged || (assessment?.status === 'verified' && !asksReason)) && (
        <tr className="rate-status">
          <td colSpan={10}>
            <div>
              {unchanged
                ? 'Entered before the rate catalogue. It stays as it is unless you change it.'
                : `Suggested by the rate catalogue: ${assessment.rule.condition} (${assessment.rule.source}). Use it only if this describes your item.`}
            </div>
          </td>
        </tr>
      )}
      {asksReason && (
        <tr className="rate-status unverified">
          <td colSpan={10}>
            <label>
              {confirmedBefore ? `You confirmed this rate for code ${line.hsnSac}.` : `The catalogue does not know this rate for code ${line.hsnSac}.`}{' '}
              {assessment?.hint} Check with your accountant and write why you are using this rate. It is saved permanently as confirmed by you.
              <input
                value={line.confirmReason}
                maxLength={300}
                onChange={(event) => onChange({ confirmReason: event.target.value })}
                {...control('confirmReason', 'Reason for this rate')}
              />
            </label>
          </td>
        </tr>
      )}
      {errors.length > 0 && (
        <tr className="row-error">
          <td colSpan={10} id={errorId}>
            {errors.join(' ')}
          </td>
        </tr>
      )}
    </>
  );
}

function TotalRow({ label, value }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>{formatAmount(value)}</dd>
    </div>
  );
}
