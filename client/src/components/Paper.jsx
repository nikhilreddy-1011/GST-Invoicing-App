import { useLoad } from '../hooks.js';
import { formatDate } from '../../../shared/dates.js';
import { documentTitle, taxByRate } from '../../../shared/documents.js';
import { stateLabel, stateTaxName } from '../../../shared/gst.js';
import { formatAmount, formatQuantity, formatRate, formatRupees } from '../../../shared/money.js';
import { amountInWords } from '../../../shared/words.js';

/** An invoice as it looks on paper. The same markup is shown on screen and printed. */
export function InvoicePaper({ invoice }) {
  const { supplier } = invoice;
  return (
    <Paper
      title={documentTitle(invoice)}
      document={invoice}
      total={['Invoice total', invoice.total]}
      cancelled={invoice.state === 'cancelled'}
      facts={[
        ['Invoice number', invoice.number],
        ['Invoice date', formatDate(invoice.invoiceDate)],
        ['Due date', formatDate(invoice.dueDate)],
        ['Place of supply', stateLabel(invoice.placeOfSupply)],
        ['Reverse charge', 'No'],
      ]}
    >
      <RateTable document={invoice} />
      <div className="paper-end">
        <div>
          {(supplier.bankAccount || supplier.upiId) && (
            <>
              <h3>Pay to</h3>
              {supplier.bankAccount && (
                <p>
                  {supplier.bankAccountName}
                  <br />
                  A/c {supplier.bankAccount}
                  <br />
                  IFSC {supplier.bankIfsc}
                  <br />
                  {supplier.bankName}
                </p>
              )}
              {supplier.upiId && <p>UPI {supplier.upiId}</p>}
            </>
          )}
        </div>
        <Signature name={supplier.name} />
      </div>
      <Remarks document={invoice} />
    </Paper>
  );
}

export function QuotationPaper({ quotation }) {
  return (
    <Paper
      title="Quotation"
      document={quotation}
      total={['Quotation total', quotation.total]}
      facts={[
        ['Quotation number', quotation.number],
        ['Date', formatDate(quotation.quotationDate)],
        ['Valid until', formatDate(quotation.validUntil)],
        ['Place of supply', stateLabel(quotation.placeOfSupply)],
      ]}
    >
      <div className="paper-end">
        <p>This is an offer, not a tax invoice.</p>
        <Signature name={quotation.supplier.name} />
      </div>
      <Remarks document={quotation} />
    </Paper>
  );
}

export function CreditNotePaper({ note }) {
  return (
    <Paper
      title="Credit note"
      document={note}
      total={['Credit total', note.total]}
      cancelled={note.status === 'cancelled'}
      facts={[
        ['Credit note number', note.number],
        ['Date', formatDate(note.noteDate)],
        ['Against invoice', `${note.invoiceNumber}, ${formatDate(note.invoiceDate)}`],
        ['Place of supply', stateLabel(note.placeOfSupply)],
        ['Reason', note.reason],
      ]}
    >
      <div className="paper-end">
        <div />
        <Signature name={note.supplier.name} />
      </div>
    </Paper>
  );
}

function Paper({ title, document, total: [totalLabel, total], facts, cancelled, children }) {
  const { supplier, customer, isInterState } = document;
  const business = useLoad('/business');
  const stateTax = stateTaxName(document.placeOfSupply);
  const isInvoice = 'gross' in document;
  const hasDiscount = document.discount > 0;

  return (
    <article className={cancelled ? 'paper cancelled' : 'paper'}>
      <header className="paper-head">
        {business.data?.business?.hasLogo && <img src="/api/business/logo" alt="" />}
        <div>
          <h2>{supplier.name}</h2>
          <p>
            {supplier.address}
            <br />
            {supplier.city} {supplier.pincode}, {stateLabel(supplier.stateCode)}
            {(supplier.phone || supplier.email) && <br />}
            {[supplier.phone, supplier.email].filter(Boolean).join(', ')}
          </p>
          <p className="strong">GSTIN {supplier.gstin}</p>
        </div>
        <div className="paper-title">{title}</div>
      </header>

      <div className="paper-parties">
        <div>
          <h3>Bill to</h3>
          <p className="paper-name">{customer.name}</p>
          {customer.address && <p>{customer.address}</p>}
          <p>{[[customer.city, customer.pincode].filter(Boolean).join(' '), stateLabel(customer.stateCode)].filter(Boolean).join(', ')}</p>
          {customer.phone && <p>{customer.phone}</p>}
          <p className={customer.gstin ? 'strong' : undefined}>{customer.gstin ? `GSTIN ${customer.gstin}` : 'Unregistered customer'}</p>
          {document.shipTo && (
            <>
              <h3>Deliver to</h3>
              <p>{document.shipTo}</p>
            </>
          )}
        </div>
        <dl>
          {facts.map(([label, value]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      </div>

      <div className="table-scroll">
        <table>
          <thead>
            <tr>
              <th>Item</th>
              <th>HSN/SAC</th>
              <th className="num">Quantity</th>
              {isInvoice && <th className="num">Price ₹</th>}
              {hasDiscount && <th className="num">Discount ₹</th>}
              <th className="num">Taxable ₹</th>
              <th className="num">GST</th>
              <TaxHeadings {...{ isInterState, stateTax }} />
              <th className="num">Total ₹</th>
            </tr>
          </thead>
          <tbody>
            {document.lines.map((line) => (
              <tr key={line.id}>
                <td>{line.description}</td>
                <td>{line.hsnSac}</td>
                <td className="num">
                  {formatQuantity(line.qtyMilli)} {line.unit !== 'NA' && line.unit}
                </td>
                {isInvoice && <td className="num">{formatAmount(line.pricePaise)}</td>}
                {hasDiscount && <td className="num">{formatAmount(line.discount)}</td>}
                <td className="num">{formatAmount(line.taxable)}</td>
                <td className="num">{formatRate(line.rateBp)}</td>
                <TaxCells row={line} isInterState={isInterState} />
                <td className="num">{formatAmount(line.total)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <dl className="totals">
        {hasDiscount && (
          <>
            <Row label="Amount" value={document.gross} />
            <Row label="Discount" value={-document.discount} />
          </>
        )}
        <Row label="Taxable value" value={document.taxable} />
        {isInterState ? (
          <Row label="IGST" value={document.igst} />
        ) : (
          <>
            <Row label="CGST" value={document.cgst} />
            <Row label={stateTax} value={document.sgst} />
          </>
        )}
        {document.roundOff !== 0 && <Row label="Round off" value={document.roundOff} />}
        <div className="grand">
          <dt>{totalLabel}</dt>
          <dd>{formatRupees(total)}</dd>
        </div>
      </dl>
      <p className="strong">{amountInWords(total)}</p>
      {children}
    </article>
  );
}

function Remarks({ document }) {
  return (
    <>
      {document.notes && (
        <>
          <h3>Notes</h3>
          <p className="keep-lines">{document.notes}</p>
        </>
      )}
      {document.terms && (
        <>
          <h3>Terms</h3>
          <p className="keep-lines">{document.terms}</p>
        </>
      )}
    </>
  );
}

function RateTable({ document }) {
  const stateTax = stateTaxName(document.placeOfSupply);
  return (
    <div className="table-scroll">
      <table>
        <thead>
          <tr>
            <th>GST rate</th>
            <th className="num">Taxable value ₹</th>
            <TaxHeadings isInterState={document.isInterState} stateTax={stateTax} />
            <th className="num">Total tax ₹</th>
          </tr>
        </thead>
        <tbody>
          {taxByRate(document.lines).map((row) => (
            <tr key={row.rateBp}>
              <td>{formatRate(row.rateBp)}</td>
              <td className="num">{formatAmount(row.taxable)}</td>
              <TaxCells row={row} isInterState={document.isInterState} />
              <td className="num">{formatAmount(row.cgst + row.sgst + row.igst)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function TaxHeadings({ isInterState, stateTax }) {
  if (isInterState) return <th className="num">IGST ₹</th>;
  return (
    <>
      <th className="num">CGST ₹</th>
      <th className="num">{stateTax} ₹</th>
    </>
  );
}

function TaxCells({ row, isInterState }) {
  if (isInterState) return <td className="num">{formatAmount(row.igst)}</td>;
  return (
    <>
      <td className="num">{formatAmount(row.cgst)}</td>
      <td className="num">{formatAmount(row.sgst)}</td>
    </>
  );
}

function Row({ label, value }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>{formatAmount(value)}</dd>
    </div>
  );
}

function Signature({ name }) {
  return (
    <div className="signature">
      <p>For {name}</p>
      <p>Authorised signatory</p>
    </div>
  );
}
