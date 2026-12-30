import { Component } from 'react';
import { Empty } from './display.jsx';

/**
 * Catches a screen that cannot be shown, instead of leaving a blank page. The usual cause is a tab
 * that was open during an update: the files of the old version are gone, and a reload fixes it.
 */
export class ErrorBoundary extends Component {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div role="alert">
        <Empty title="This screen could not be shown">
          <p>The app may have been updated while this tab was open. Reload the page. Everything you saved is safe.</p>
          <button type="button" className="button primary" onClick={() => window.location.reload()}>
            Reload the page
          </button>
        </Empty>
      </div>
    );
  }
}
