import { useState } from 'react';
import { api, type TrashItem } from '../api';
import { plural, timeAgo } from '../format';
import { navigate, notePath } from '../router';
import { Empty, ErrorNote, Sheet, Top, useData, useToast } from '../ui';

type Asking = { kind: 'one'; item: TrashItem } | { kind: 'all' } | null;

/** Deleted notes wait here for 30 days before they are gone for good. */
export function Trash() {
  const toast = useToast();
  const { data, error, loading, reload } = useData(() => api.trash());
  const [asking, setAsking] = useState<Asking>(null);
  const [busy, setBusy] = useState(false);

  const restore = async (item: TrashItem) => {
    setBusy(true);
    try {
      const note = await api.restore(item.id);
      toast(`“${note.title}” is back in ${note.folder || 'your vault'}`, { action: { label: 'Open', run: () => navigate(notePath(note.path)) } });
    } catch (err) {
      toast(err instanceof Error ? err.message : 'The note could not be put back.', { tone: 'error' });
      reload();
    } finally {
      setBusy(false);
    }
  };

  const deleteForever = async () => {
    if (!asking) return;
    setBusy(true);
    try {
      if (asking.kind === 'one') {
        await api.deleteForever(asking.item.id);
        toast('Deleted forever');
      } else {
        const { removed } = await api.emptyTrash();
        toast(`${plural(removed, 'note')} deleted forever`);
      }
    } catch (err) {
      toast(err instanceof Error ? err.message : 'That could not be deleted.', { tone: 'error' });
    } finally {
      setAsking(null);
      setBusy(false);
      reload();
    }
  };

  return (
    <div className="page">
      <Top
        back
        title="Trash"
        kicker={data && data.length > 0 ? 'Kept for 30 days' : ''}
        actions={
          data &&
          data.length > 0 && (
            <button type="button" className="bar-text danger" onClick={() => setAsking({ kind: 'all' })}>
              Empty
            </button>
          )
        }
      />

      {data && data.length > 0 && (
        <ul className="rows">
          {data.map((item) => (
            <li key={item.id} className="trash-row">
              <div className="row-main">
                <p className="row-title">{item.title}</p>
                {item.excerpt && item.excerpt !== item.title && <p className="row-text">{item.excerpt}</p>}
                <p className="row-meta">
                  <span>
                    Deleted {timeAgo(item.deleted).toLowerCase()}
                    {item.folder ? ` from ${item.folder}` : ''}, {item.daysLeft > 0 ? `${plural(item.daysLeft, 'day')} left` : 'removed soon'}
                  </span>
                </p>
              </div>
              <div className="trash-actions">
                <button type="button" className="btn btn-small" disabled={busy} onClick={() => restore(item)}>
                  Put back
                </button>
                <button type="button" className="link-btn danger" disabled={busy} onClick={() => setAsking({ kind: 'one', item })}>
                  Delete
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}

      {data && data.length === 0 && <Empty title="The trash is empty">Deleted notes wait here for 30 days.</Empty>}
      {!data && loading && <p className="loading" aria-label="Loading" />}
      {!data && error && <ErrorNote error={error} retry={reload} />}

      {asking && (
        <Sheet title={asking.kind === 'one' ? 'Delete this note forever?' : 'Empty the trash?'} onClose={() => setAsking(null)}>
          <p>
            {asking.kind === 'one'
              ? `“${asking.item.title}” and the photos or files only it used will be gone for good. This cannot be undone.`
              : `${plural(data?.length ?? 0, 'note')} and the photos or files only they used will be gone for good. This cannot be undone.`}
          </p>
          <div className="sheet-actions">
            <button type="button" className="btn" onClick={() => setAsking(null)}>
              Keep
            </button>
            <button type="button" className="btn btn-danger" disabled={busy} onClick={deleteForever}>
              Delete forever
            </button>
          </div>
        </Sheet>
      )}
    </div>
  );
}
