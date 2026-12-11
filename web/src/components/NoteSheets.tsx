import { useEffect, useState } from 'react';
import { api } from '../api';
import { Icon } from '../icons';
import { Sheet, useToast } from '../ui';

/* Sheets used both on a note and from a row in a list of notes. */

/** A public, read-only page for this one note. */
export function ShareSheet({ path, onChange, onClose }: { path: string; onChange: (shared: boolean) => void; onClose: () => void }) {
  const toast = useToast();
  const [token, setToken] = useState<string | null | undefined>(undefined);
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api
      .share(path)
      .then((answer) => setToken(answer.token))
      .catch((err) => setFailed(err?.offline ? 'Sharing needs a connection. Try again when you are back online.' : err instanceof Error ? err.message : 'This did not load.'));
  }, [path]);

  const url = token ? `${window.location.origin}/s/${token}` : '';

  const run = async (work: () => Promise<{ token: string | null }>, done: string) => {
    setBusy(true);
    try {
      const answer = await work();
      setToken(answer.token);
      onChange(Boolean(answer.token));
      toast(done);
    } catch (err) {
      toast(err instanceof Error ? err.message : 'That did not work. Please try again.', { tone: 'error' });
    } finally {
      setBusy(false);
    }
  };

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(url);
      toast('Link copied');
    } catch {
      toast('Copying is blocked here. Select the link and copy it by hand.', { tone: 'error' });
    }
  };

  return (
    <Sheet title="Share by link" onClose={onClose}>
      {failed && <p className="form-error">{failed}</p>}
      {token === undefined && !failed && <p className="muted">Loading…</p>}

      {token === null && (
        <>
          <p>This makes a web page that shows this one note. Anyone who has the link can read it, without signing in.</p>
          <p className="muted">They cannot change it, and they cannot see anything else in your vault. You can stop sharing at any time.</p>
          <div className="sheet-actions">
            <button type="button" className="btn btn-primary" disabled={busy} onClick={() => run(() => api.startSharing(path), 'This note now has a link')}>
              <Icon name="link" size={18} /> Create a link
            </button>
          </div>
        </>
      )}

      {token && (
        <>
          <p>Anyone with this link can read this note. The page always shows the note as it is now, with its photos and files.</p>
          <input className="field share-link" readOnly value={url} aria-label="Link to this note" onFocus={(e) => e.target.select()} />
          <div className="sheet-actions">
            <button type="button" className="btn" disabled={busy} onClick={() => run(() => api.stopSharing(path), 'Sharing stopped. The link no longer works.')}>
              Stop sharing
            </button>
            <a className="btn" href={url} target="_blank" rel="noopener noreferrer">
              Open the page
            </a>
            <button type="button" className="btn btn-primary" onClick={copy}>
              <Icon name="copy" size={18} /> Copy link
            </button>
          </div>
        </>
      )}
    </Sheet>
  );
}

/** Pick a folder, or name a new one. */
export function MoveSheet({ current, onMove, onClose }: { current: string; onMove: (folder: string) => void; onClose: () => void }) {
  const [folders, setFolders] = useState<{ name: string; count: number }[]>([]);
  const [name, setName] = useState('');

  useEffect(() => {
    api
      .folders()
      .then(setFolders)
      .catch(() => {});
  }, []);

  return (
    <Sheet title="Move to a folder" onClose={onClose}>
      <ul className="pick-list">
        {folders.map((f) => (
          <li key={f.name}>
            <button type="button" disabled={f.name === current} onClick={() => onMove(f.name)}>
              <Icon name="folder" size={18} /> {f.name}
              {f.name === current && <small> (it is here now)</small>}
            </button>
          </li>
        ))}
      </ul>
      <form
        className="inline-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (name.trim()) onMove(name.trim());
        }}
      >
        <input className="field" placeholder="New folder name" value={name} onChange={(e) => setName(e.target.value)} />
        <button type="submit" className="btn" disabled={!name.trim()}>
          Create and move
        </button>
      </form>
    </Sheet>
  );
}
