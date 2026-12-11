import { useState } from 'react';
import { plural, timeAgo } from '../format';
import { deletePending, dropDraft, retryPending, type Pending, type StuckDraft } from '../offline';
import { navigate, notePath } from '../router';
import { Sheet, useToast } from '../ui';

/**
 * Notes written without a connection that the vault later refused. They are never thrown away by
 * themselves: each stays on this device, with the reason, until it is sent again or deleted here.
 */
export function RefusedSheet({ items, drafts = [], onClose }: { items: Pending[]; drafts?: StuckDraft[]; onClose: () => void }) {
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  // Deleting asks once more: what is here exists nowhere else.
  const [sure, setSure] = useState<string | null>(null);

  const again = async (item: Pending, withoutFiles = false) => {
    setBusy(item.id);
    try {
      const result = await retryPending(item.id, { withoutFiles });
      if (result?.sent) toast('Uploaded');
      else if (result?.refused) toast('The vault still did not take it. The reason is shown on the note.', { tone: 'error' });
      else toast('It will be sent as soon as there is a connection.');
    } finally {
      setBusy(null);
    }
  };

  const remove = async (item: Pending) => {
    if (sure !== item.id) {
      setSure(item.id);
      return;
    }
    setBusy(item.id);
    try {
      await deletePending(item.id);
      toast('Deleted from this device');
    } finally {
      setBusy(null);
    }
  };

  return (
    <Sheet title="Not uploaded" onClose={onClose}>
      <p className="hint">These were written on this device and are kept here. Nothing is lost until you delete it.</p>
      <ul className="refused">
        {drafts.map((draft) => (
          <li key={`draft:${draft.path}`}>
            <p className="refused-text">
              <b>{draft.title}</b>
              {draft.content.trim() ? `: ${draft.content.trim().slice(0, 240)}` : ''}
            </p>
            <p className="refused-why">{draft.problem}</p>
            <span className="notice-actions">
              <button
                type="button"
                className="btn btn-small btn-primary"
                onClick={() => {
                  onClose();
                  navigate(notePath(draft.path));
                }}
              >
                Open the note
              </button>
              <button
                type="button"
                className="btn btn-small btn-danger"
                onClick={() => {
                  if (sure !== `draft:${draft.path}`) {
                    setSure(`draft:${draft.path}`);
                    return;
                  }
                  dropDraft(draft.path);
                  toast('Deleted from this device');
                }}
              >
                {sure === `draft:${draft.path}` ? 'Delete for good?' : 'Delete'}
              </button>
            </span>
          </li>
        ))}
        {items.map((item) => (
          <li key={item.id}>
            {item.text && <p className="refused-text">{item.text}</p>}
            <p className="refused-meta">
              {timeAgo(item.created)}
              {item.files.length > 0 && ` · ${plural(item.files.length, 'file')}`}
              {item.folder && ` · ${item.folder}`}
            </p>
            <p className="refused-why">{item.problem}</p>
            <span className="notice-actions">
              <button type="button" className="btn btn-small btn-primary" disabled={busy === item.id} onClick={() => again(item)}>
                Try again
              </button>
              {item.files.length > 0 && item.text && (
                <button type="button" className="btn btn-small" disabled={busy === item.id} onClick={() => again(item, true)}>
                  Send the text only
                </button>
              )}
              <button type="button" className="btn btn-small btn-danger" disabled={busy === item.id} onClick={() => remove(item)}>
                {sure === item.id ? 'Delete for good?' : 'Delete'}
              </button>
            </span>
          </li>
        ))}
      </ul>
    </Sheet>
  );
}
