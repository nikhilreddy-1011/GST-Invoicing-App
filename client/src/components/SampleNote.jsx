import { Link } from 'react-router-dom';
import { Store } from 'lucide-react';

/** On every screen of a book that was started with the sample, so that nobody takes it for real sales. */
export function SampleNote() {
  return (
    <aside className="sample-note" aria-label="Sample business">
      <Store aria-hidden="true" />
      <p>
        <strong>Sample business.</strong> These records are made-up examples, not real sales. <Link to="/help#sample">How to start your own book</Link>
      </p>
    </aside>
  );
}
