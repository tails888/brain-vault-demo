import { useState } from 'react';
import { api } from '../api';
import { Icon } from '../icons';
import { navigate, notePath, useLocation } from '../router';

/**
 * The little window the "Save to Brain Vault" bookmark opens.
 *
 * Any website can send a signed-in browser to this address with a text of its own choosing, so nothing is
 * saved by opening it. The page shows what would be saved, and saves it only when its button is pressed.
 */
export function Clip() {
  const { query } = useLocation();
  const url = query.get('u') || '';
  const title = (query.get('t') || '').trim();
  const selection = (query.get('s') || '').trim();
  const usable = /^https?:\/\//i.test(url);

  const [state, setState] = useState<'asking' | 'saving' | 'saved' | 'failed'>(usable ? 'asking' : 'failed');
  const [message, setMessage] = useState(usable ? '' : 'There was no web page to save.');
  const [saved, setSaved] = useState<string | null>(null);

  let site = '';
  try {
    site = new URL(url).host;
  } catch {
    site = '';
  }

  const save = () => {
    if (state !== 'asking') return;
    setState('saving');
    const quote = selection
      ? `${selection
          .split('\n')
          .map((line) => `> ${line}`)
          .join('\n')}\n\n`
      : '';
    const label = (title || url).replace(/[[\]]/g, ' ');
    api
      .capture({ title: title || undefined, text: `${quote}[${label}](${url})`, source: url, tags: ['web'] })
      .then(({ note }) => {
        setSaved(note.path);
        setState('saved');
      })
      .catch((err) => {
        setState('failed');
        setMessage(err instanceof Error ? err.message : 'That page could not be saved.');
      });
  };

  return (
    <main className="auth clip">
      {state === 'asking' && (
        <>
          <h1>Save this page?</h1>
          <p className="clip-title">{title || url}</p>
          <p className="muted clip-site">{site}</p>
          {selection && <blockquote className="clip-quote">{selection}</blockquote>}
          <div className="clip-actions">
            <button type="button" className="btn btn-primary" onClick={save}>
              Save to Brain Vault
            </button>
            <button type="button" className="btn" onClick={() => window.close()}>
              Cancel
            </button>
          </div>
          <p className="muted clip-address">{url}</p>
        </>
      )}
      {state === 'saving' && <h1>Saving…</h1>}
      {state === 'saved' && (
        <>
          <span className="clip-ok">
            <Icon name="check" size={34} />
          </span>
          <h1>Saved to Inbox</h1>
          <p className="muted">{title || url}</p>
          <div className="clip-actions">
            <button type="button" className="btn btn-primary" onClick={() => window.close()}>
              Close
            </button>
            {saved && (
              <button type="button" className="btn" onClick={() => navigate(notePath(saved))}>
                Open the note
              </button>
            )}
          </div>
        </>
      )}
      {state === 'failed' && (
        <>
          <h1>Not saved</h1>
          <p className="muted">{message}</p>
          <button type="button" className="btn" onClick={() => window.close()}>
            Close
          </button>
        </>
      )}
    </main>
  );
}
