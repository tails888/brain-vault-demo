import { useId, useMemo, useState, type FormEvent } from 'react';
import { api } from '../api';
import { plural } from '../format';
import { Icon, type IconName } from '../icons';
import { Link, navigate } from '../router';
import { Empty, ErrorNote, Sheet, Top, useData, useToast } from '../ui';

interface FolderEntry {
  name: string;
  count: number;
}

interface FolderCard {
  name: string;
  total: number;
  subfolders: number;
  canDelete: boolean;
}

function folderIcon(name: string): IconName {
  if (name === 'Daily') return 'today';
  if (name === 'Templates') return 'notes';
  return 'folder';
}

/** Group flat folder paths into top-level cards, rolling up nested note counts. */
function summarizeFolders(list: FolderEntry[]): FolderCard[] {
  const map = new Map<string, { direct: number; total: number; subs: Set<string> }>();
  for (const item of list) {
    const parts = item.name.split('/').filter(Boolean);
    if (!parts.length) continue;
    const top = parts[0];
    let entry = map.get(top);
    if (!entry) {
      entry = { direct: 0, total: 0, subs: new Set() };
      map.set(top, entry);
    }
    entry.total += item.count;
    if (parts.length === 1) entry.direct += item.count;
    else entry.subs.add(item.name);
  }

  return [...map.entries()]
    .map(([name, info]) => ({
      name,
      total: info.total,
      subfolders: info.subs.size,
      canDelete: name !== 'Inbox' && name !== 'Daily' && info.total === 0 && info.subs.size === 0,
    }))
    .sort((a, b) => {
      if (a.name === 'Inbox') return -1;
      if (b.name === 'Inbox') return 1;
      if (a.name === 'Daily') return -1;
      if (b.name === 'Daily') return 1;
      return a.name.localeCompare(b.name);
    });
}

function NewFolderSheet({ onCreated, onClose }: { onCreated: (name: string) => void; onClose: () => void }) {
  const toast = useToast();
  const inputId = useId();
  const hintId = useId();
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const clean = name.trim();
    if (!clean || busy) return;
    setBusy(true);
    setProblem(null);
    try {
      const created = await api.createFolder(clean);
      toast(`Folder “${created.name}” created`);
      onCreated(created.name);
    } catch (err) {
      setProblem(err instanceof Error ? err.message : 'That folder could not be created.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Sheet title="New folder" onClose={onClose}>
      <form className="folder-form" onSubmit={submit}>
        <label htmlFor={inputId} className="folder-label">
          Folder name
        </label>
        <p id={hintId} className="muted folder-hint">
          Use a slash for a subfolder, like Projects/Web.
        </p>
        <input
          id={inputId}
          className="field"
          placeholder="Projects"
          aria-describedby={hintId}
          value={name}
          onChange={(e) => setName(e.target.value)}
          autoFocus
          required
        />
        {problem && (
          <p className="form-error" role="alert">
            {problem}
          </p>
        )}
        <div className="sheet-actions">
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={!name.trim() || busy}>
            {busy ? 'Creating…' : 'Create folder'}
          </button>
        </div>
      </form>
    </Sheet>
  );
}

/** Browse all folders at a glance, create new ones, or jump straight into any folder's notes. */
export function Folders() {
  const toast = useToast();
  const { data, error, loading, reload } = useData(() => api.folders());
  const audio = useData(() => api.notes({ type: 'audio', limit: 1 }));
  const video = useData(() => api.notes({ type: 'video', limit: 1 }));
  const [creating, setCreating] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);

  const cards = useMemo(() => summarizeFolders(data ?? []), [data]);
  const totalNotes = useMemo(() => (data ?? []).reduce((sum, f) => sum + f.count, 0), [data]);
  const audioCount = audio.data?.total ?? 0;
  const videoCount = video.data?.total ?? 0;

  const remove = async (name: string) => {
    setRemoving(name);
    try {
      await api.deleteFolder(name);
      toast(`Folder “${name}” removed`);
      reload();
    } catch (err) {
      toast(err instanceof Error ? err.message : 'The folder could not be removed.', { tone: 'error' });
    } finally {
      setRemoving(null);
    }
  };

  return (
    <div className="page page-folders">
      <Top
        back
        title="Folders"
        kicker={data ? `${plural(cards.length, 'folder')}${totalNotes > 0 ? ` · ${plural(totalNotes, 'note')}` : ''}` : ''}
        actions={
          <button type="button" className="rb" aria-label="New folder" title="New folder" onClick={() => setCreating(true)}>
            <Icon name="plus" size={20} strokeWidth={2.3} />
          </button>
        }
      />

      {error && <ErrorNote error={error} retry={reload} />}
      {!error && loading && !data && <p className="loading" aria-label="Loading folders" />}
      {data && cards.length === 0 && (
        <Empty title="No folders yet">
          <button type="button" className="link-btn" onClick={() => setCreating(true)}>
            Create your first folder
          </button>
        </Empty>
      )}

      {cards.length > 0 && (
        <ul className="folder-grid" role="list">
          <li className="folder-item">
            <Link to="/notes?type=audio" className="folder-card">
              <span className="folder-card-top">
                <span className="folder-card-icon">
                  <Icon name="mic" size={20} />
                </span>
                <span className="folder-card-count">{audio.data ? audioCount : '…'}</span>
              </span>
              <span className="folder-card-name">Audio</span>
              <span className="folder-card-meta">{audio.data ? (audioCount === 0 ? 'Empty' : plural(audioCount, 'file')) : 'Loading…'}</span>
            </Link>
          </li>
          <li className="folder-item">
            <Link to="/notes?type=video" className="folder-card">
              <span className="folder-card-top">
                <span className="folder-card-icon">
                  <Icon name="video" size={20} />
                </span>
                <span className="folder-card-count">{video.data ? videoCount : '…'}</span>
              </span>
              <span className="folder-card-name">Video</span>
              <span className="folder-card-meta">{video.data ? (videoCount === 0 ? 'Empty' : plural(videoCount, 'file')) : 'Loading…'}</span>
            </Link>
          </li>
          {cards.map((f) => (
            <li key={f.name} className="folder-item">
              <Link to={`/notes?folder=${encodeURIComponent(f.name)}`} className="folder-card">
                <span className="folder-card-top">
                  <span className="folder-card-icon">
                    <Icon name={folderIcon(f.name)} size={20} />
                  </span>
                  <span className="folder-card-count">{f.total}</span>
                </span>
                <span className="folder-card-name">{f.name}</span>
                <span className="folder-card-meta">
                  {f.total === 0 ? 'Empty' : plural(f.total, 'note')}
                  {f.subfolders > 0 ? ` · ${plural(f.subfolders, 'subfolder')}` : ''}
                </span>
              </Link>
              {f.canDelete && (
                <button
                  type="button"
                  className="folder-del"
                  aria-label={`Remove empty folder ${f.name}`}
                  title="Remove empty folder"
                  disabled={removing === f.name}
                  onClick={() => remove(f.name)}
                >
                  <Icon name="trash" size={15} />
                </button>
              )}
            </li>
          ))}
        </ul>
      )}

      {creating && (
        <NewFolderSheet
          onClose={() => setCreating(false)}
          onCreated={(created) => {
            setCreating(false);
            navigate(`/notes?folder=${encodeURIComponent(created)}`);
          }}
        />
      )}
    </div>
  );
}
