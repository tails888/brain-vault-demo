import { Component, type ReactNode } from 'react';

/**
 * If one screen breaks (a note whose contents trip the app up, or a part of the app that could not be
 * downloaded), that screen says so with a way back, instead of the whole app turning blank.
 * Give it `key` = the address, so the next screen starts fresh.
 */
export class ScreenGuard extends Component<{ children: ReactNode }, { failed: Error | null }> {
  state = { failed: null as Error | null };

  static getDerivedStateFromError(failed: Error) {
    return { failed };
  }

  componentDidCatch(error: Error) {
    console.error('A screen could not be shown:', error);
  }

  render() {
    if (!this.state.failed) return this.props.children;
    const missing = /dynamically imported module|Importing a module script failed|Loading chunk|Failed to fetch/i.test(this.state.failed.message || '');
    return (
      <div className="guard" role="alert">
        <h1>This screen could not open</h1>
        <p className="hint">{missing ? 'A part of the app could not be downloaded. Check the connection, then try again.' : 'Something in it tripped the app up. Your notes are safe.'}</p>
        <span className="notice-actions">
          <button type="button" className="btn btn-primary" onClick={() => window.location.reload()}>
            Try again
          </button>
          <a className="btn" href="/">
            Home
          </a>
        </span>
      </div>
    );
  }
}
