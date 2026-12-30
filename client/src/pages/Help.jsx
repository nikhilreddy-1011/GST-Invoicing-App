import { Link } from 'react-router-dom';
import { CirclePlay, ExternalLink } from 'lucide-react';
import { useTitle } from '../hooks.js';
import { PageHeader, TableScroll } from '../components/display.jsx';

/** The address of the video guide. While it is empty, the page shows where the video will be. */
const VIDEO_URL = '';

const START = [
  [<Link to="/settings">Enter your business details</Link>, 'Your GSTIN decides your state. Bank and UPI details are printed on invoices.'],
  [<Link to="/customers">Add your customers</Link>, 'Leave the GSTIN empty for a customer who is not registered.'],
  [<Link to="/items">Add what you sell</Link>, 'Each item has an HSN or SAC code, a unit, a price and a GST rate.'],
  [<Link to="/invoices/new">Create an invoice</Link>, 'Your own state as the place of supply gives CGST and SGST. Any other state gives IGST.'],
  ['Record payments', 'Open the invoice and choose Record payment. The dashboard then shows who still owes you.'],
];

const MONTH_END = [
  [<Link to="/summary">Open the GST summary</Link>, 'Choose the month and check that the page says the tables add up.'],
  ['Send the figures to your CA', 'Download the CSV or JSON file. It follows the tables of GSTR-1 and GSTR-3B.'],
  ['Lock the month', 'Do this after the return is filed, so that its figures cannot change by mistake.'],
  [<Link to="/settings?tab=backup">Download a backup</Link>, 'Once a week is a good habit. Keep the file on another device.'],
];

const CORRECTIONS = [
  ['A mistake, and no payment or note is recorded yet', 'Edit invoice. It keeps its number and its history.'],
  ['The wrong customer, not yet in a return', 'Cancel invoice, then Copy to new invoice.'],
  ['Goods came back or the price was reduced', 'Create credit note.'],
  ['You charged too little', 'Create debit note.'],
  ['You paid money back', 'Record refund, on the credit note.'],
];

export function HelpPage() {
  useTitle('Help');
  return (
    <>
      <PageHeader title="Help" />
      <VideoGuide />
      <div className="split">
        <section className="card">
          <h2>Start here</h2>
          <Steps steps={START} />
        </section>
        <section className="card">
          <h2>At the end of the month</h2>
          <Steps steps={MONTH_END} />
        </section>
      </div>
      <section className="help-section">
        <h2>Correct an invoice</h2>
        <TableScroll label="Correct an invoice">
          <table className="ledger">
            <thead>
              <tr>
                <th>What happened</th>
                <th>What to choose on the invoice</th>
              </tr>
            </thead>
            <tbody>
              {CORRECTIONS.map(([problem, answer]) => (
                <tr key={problem}>
                  <td>{problem}</td>
                  <td>{answer}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableScroll>
      </section>
      <section className="card help-section">
        <h2>What this app does not do</h2>
        <p>
          It does not upload to the GST portal, make e-invoices or e-way bills, or track stock and purchases. It cannot invoice real estate and construction,
          tobacco and pan masala, exports, SEZ supplies or reverse charge.
        </p>
        <p>The app checks some GST rates, not all. Ask your accountant to confirm the rate and code of each item before you file.</p>
      </section>
    </>
  );
}

function VideoGuide() {
  return (
    <section className="video-guide" aria-labelledby="video-title">
      <CirclePlay aria-hidden="true" />
      <div>
        <h2 id="video-title">Video guide</h2>
        {VIDEO_URL ? (
          <a className="button" href={VIDEO_URL} target="_blank" rel="noreferrer">
            <ExternalLink aria-hidden="true" />
            Watch the video
          </a>
        ) : (
          <p>The video is not here yet. The steps below cover the same things.</p>
        )}
      </div>
    </section>
  );
}

function Steps({ steps }) {
  return (
    <ol className="guide-steps">
      {steps.map(([title, detail]) => (
        <li key={detail}>
          <strong>{title}</strong>
          <span>{detail}</span>
        </li>
      ))}
    </ol>
  );
}
