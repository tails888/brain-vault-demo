import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api, on, type NoteSummary, type Site } from '../api';
import { Capture } from '../components/Capture';
import { NoteList } from '../components/NoteList';
import { RefusedSheet } from '../components/Refused';
import { MEDIA_TYPES, Views } from '../components/Views';
import { plural } from '../format';
import { Icon } from '../icons';
import { pendingItems, stuckDrafts, type Pending, type StuckDraft } from '../offline';
import { Link, navigate, notePath, scrollOnReturn, useLocation } from '../router';
import { Empty, useData, useOnline, useToast } from '../ui';

const CACHE_KEY = 'bv.recent';
const PAGE = 40;

const KIND_TITLE: Record<string, string> = { media: 'Media', image: 'Photos', audio: 'Voice', video: 'Video', file: 'Files', text: 'Text', link: 'Links' };
const KIND_TABS = [
  { id: 'media', label: 'All' },
  { id: 'image', label: 'Photos' },
  { id: 'audio', label: 'Voice' },
  { id: 'video', label: 'Video' },
  { id: 'file', label: 'Files' },
];

/** Every searched word appears in the note's title or first words. */
function matches(note: NoteSummary, words: string[]) {
  const hay = `${note.title} ${note.excerpt ?? ''}`.toLowerCase();
  return words.every((w) => hay.includes(w));
}

/** Words worth searching for: a few words on one line. Anything longer is a new note, not a question. */
function findable(text: string) {
  const term = text.trim();
  if (/^x$/i.test(term)) return term; // one letter, but it is the name of a website: finds the links from X
  if (term.length < 2 || term.length > 40 || term.includes('\n')) return '';
  return term.split(/\s+/).length <= 4 ? term : '';
}

/**
 * The rows each list showed last, by what it was listing. Coming back from a note, the list is there at once,
 * as long as it was, and at the row it was left at.
 */
const KEPT = new Map<string, NoteSummary[]>();
const MOST = 200; // the most rows the server gives in one answer

function readCache(): NoteSummary[] | null {
  try {
    const saved = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null');
    if (Array.isArray(saved)) return saved; // the shape older versions stored
    if (!saved || !Array.isArray(saved.notes)) return null;
    const pinned: NoteSummary[] = Array.isArray(saved.pinned) ? saved.pinned : [];
    return [...pinned, ...saved.notes.filter((n: NoteSummary) => !n.pinned)];
  } catch {
    return null;
  }
}

/** The one list screen: every note, or only a folder, a tag or a kind. One bar on top: type to find, Enter keeps it. */
export function Home() {
  const toast = useToast();
  const online = useOnline();
  const { query } = useLocation();
  const folder = query.get('folder') ?? '';
  const tag = query.get('tag') ?? '';
  const type = query.get('type') ?? '';
  const site = type === 'link' ? (query.get('site') ?? '') : '';
  const filtered = Boolean(folder || tag || type);

  const [menu, setMenu] = useState(false);
  const [sites, setSites] = useState<Site[]>([]);
  const [folders, setFolders] = useState<{ name: string; count: number }[]>([]);
  const [waiting, setWaiting] = useState(0);
  const [refused, setRefused] = useState<Pending[]>([]);
  const [stuck, setStuck] = useState<StuckDraft[]>([]);
  const [showRefused, setShowRefused] = useState(false);
  const [fresh, setFresh] = useState<string | null>(null);
  const [extra, setExtra] = useState<NoteSummary[]>([]);
  const [loadingMore, setLoadingMore] = useState(false);
  const [draft, setDraft] = useState('');
  const [found, setFound] = useState<{ term: string; notes: NoteSummary[] } | null>(null);
  const ticket = useRef(0);
  const onText = useCallback((text: string) => setDraft(text), []);
  const term = findable(draft);

  // Typing searches every note, a moment after the last key.
  useEffect(() => {
    if (!term) {
      setFound(null);
      return;
    }
    const mine = ++ticket.current;
    const timer = window.setTimeout(() => {
      api
        .search(term)
        .then((notes) => mine === ticket.current && setFound({ term, notes }))
        .catch(() => {});
    }, 180);
    return () => window.clearTimeout(timer);
  }, [term]);

  const filters = { folder: folder || undefined, tag: tag || undefined, type: type || undefined, site: site || undefined, pinnedFirst: 1 as const };
  const listKey = `${folder}|${tag}|${type}|${site}`;
  // How many rows this list shows. It is asked for again in full when the notes change (after a pin or a
  // delete, say), so a long list does not fall back to its first page.
  const want = useRef({ key: listKey, rows: Math.max(PAGE, KEPT.get(listKey)?.length ?? 0) });
  if (want.current.key !== listKey) want.current = { key: listKey, rows: Math.max(PAGE, KEPT.get(listKey)?.length ?? 0) };
  const { data, error, loading } = useData(async () => {
    const result = { ...(await api.notes({ ...filters, limit: Math.min(MOST, want.current.rows) })), key: listKey };
    if (!filtered) {
      try {
        localStorage.setItem(CACHE_KEY, JSON.stringify({ notes: result.notes }));
      } catch {
        /* storage full: not important */
      }
    }
    return result;
  }, [folder, tag, type, site]);

  useEffect(() => setExtra([]), [folder, tag, type, site, data]);

  // Back from a note: the list is where it was left.
  useLayoutEffect(() => {
    const y = scrollOnReturn();
    if (y > 0 && KEPT.has(listKey)) window.scrollTo(0, y);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The websites there are links from, for the row of names above the links.
  useEffect(() => {
    if (type !== 'link') return;
    let live = true;
    api.sites().then((list) => live && setSites(list));
    return () => {
      live = false;
    };
  }, [type, data]);

  // Folders for quick switching and subfolder browsing when inside a folder.
  useEffect(() => {
    if (!folder) return;
    let live = true;
    api
      .folders()
      .then((list) => live && setFolders(list))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [folder, data]);

  useEffect(() => {
    const refresh = () => {
      setStuck(stuckDrafts());
      return pendingItems().then((items) => {
        setWaiting(items.filter((item) => !item.problem).length);
        setRefused(items.filter((item) => item.problem));
      });
    };
    refresh();
    return on('queue', refresh);
  }, []);

  // Coming back from the phone's Share button.
  useEffect(() => {
    const shared = query.get('shared');
    const share = query.get('share');
    if (shared) toast('Saved to Inbox', { action: { label: 'Open', run: () => navigate(notePath(shared)) } });
    else if (share === 'failed') toast('That could not be saved. Please try sharing it again.', { tone: 'error' });
    else if (share === 'signin') toast('Sign in first, then share again.', { tone: 'error' });
    if (shared || share) navigate('/', { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const more = async () => {
    if (!data || data.key !== listKey) return;
    setLoadingMore(true);
    try {
      const next = await api.notes({ ...filters, limit: PAGE, offset: data.notes.length + extra.length });
      want.current.rows = data.notes.length + extra.length + next.notes.length;
      setExtra((list) => [...list, ...next.notes]);
    } catch (err) {
      toast(err instanceof Error ? err.message : 'More notes could not be loaded.', { tone: 'error' });
    } finally {
      setLoadingMore(false);
    }
  };

  const removeFolder = async () => {
    try {
      await api.deleteFolder(folder);
      toast(`Folder “${folder}” removed`);
      navigate('/', { replace: true });
    } catch (err) {
      toast(err instanceof Error ? err.message : 'The folder could not be removed.', { tone: 'error' });
    }
  };

  const saved = (path: string) => {
    setFound(null);
    if (type) {
      toast(folder ? `Saved to ${folder}` : 'Saved to Inbox', { action: { label: 'Open', run: () => navigate(notePath(path)) } });
      return;
    }
    setFresh(path);
    window.setTimeout(() => setFresh((p) => (p === path ? null : p)), 1600);
  };

  const mine = data && data.key === listKey ? data : null; // what is loaded can still be the list shown before this one
  const listed = mine ? [...mine.notes, ...extra] : (KEPT.get(listKey) ?? (error && !filtered ? readCache() : null));
  if (mine && listed) KEPT.set(listKey, listed);
  const words = term.toLowerCase().split(/\s+/).filter(Boolean);
  const writing = Boolean(draft.trim());
  // While the server looks, the notes already here that match; then what it found everywhere.
  const notes = term ? (found?.term === term ? found.notes : (listed ?? []).filter((n) => matches(n, words))) : writing ? [] : listed;
  const title = (tag ? `#${tag}` : folder ? folder.split('/').pop() : site ? (sites.find((s) => s.id === site)?.name ?? site) : type ? KIND_TITLE[type] : '') || 'Notes';
  const links = type === 'link';
  const media = MEDIA_TYPES.includes(type);
  const desk = typeof window !== 'undefined' && window.matchMedia('(hover: hover) and (pointer: fine)').matches;

  // Subfolders or sibling folders to show in the strip when viewing a folder.
  const folderParent = folder.includes('/') ? folder.slice(0, folder.lastIndexOf('/')) : '';
  const folderStrip = (() => {
    if (!folder) return [];
    const prefix = `${folder}/`;
    const children = new Map<string, number>();
    for (const f of folders) {
      if (f.name.startsWith(prefix)) {
        const sub = f.name.slice(prefix.length).split('/')[0];
        const full = `${folder}/${sub}`;
        children.set(full, (children.get(full) ?? 0) + f.count);
      }
    }
    if (children.size > 0) {
      return [...children.entries()]
        .map(([name, count]) => ({ name, label: name.split('/').pop() ?? name, count }))
        .sort((a, b) => a.label.localeCompare(b.label));
    }
    const sibPrefix = folderParent ? `${folderParent}/` : '';
    const siblings = new Map<string, number>();
    for (const f of folders) {
      if (sibPrefix ? f.name.startsWith(sibPrefix) : true) {
        const rest = sibPrefix ? f.name.slice(sibPrefix.length) : f.name;
        const seg = rest.split('/')[0];
        if (!seg) continue;
        const full = sibPrefix ? `${folderParent}/${seg}` : seg;
        siblings.set(full, (siblings.get(full) ?? 0) + f.count);
      }
    }
    return [...siblings.entries()]
      .map(([name, count]) => ({ name, label: name.split('/').pop() ?? name, count }))
      .sort((a, b) => (a.name === 'Inbox' ? -1 : b.name === 'Inbox' ? 1 : a.label.localeCompare(b.label)));
  })();

  return (
    <div className={`page page-home halo${writing ? ' is-writing' : ''}${filtered ? ' is-filtered' : ''}`}>
      <header className="ht">
        <h1 className="sr-only">{title}</h1>
        <button type="button" className="ht-lens" aria-haspopup="dialog" aria-expanded={menu} aria-label={`${title}: choose a view`} onClick={() => setMenu(true)}>
          <span>{title}</span>
          {mine && <span className="ht-n">{mine.total}</span>}
          <Icon name="down" size={16} strokeWidth={2.2} />
        </button>
        {filtered && (
          <Link to="/" className="ht-x" aria-label="Show all notes">
            <Icon name="x" size={14} strokeWidth={2.6} />
          </Link>
        )}
      </header>

      {!filtered && <p className="hey">What’s on your mind?</p>}
      <div className="hb-dock">
        <Capture autoFocus={query.get('new') === '1'} folder={folder || undefined} tags={tag ? [tag] : undefined} onSaved={saved} onText={onText} />
      </div>

      {!writing && !tag && (
        <nav className={`hc${media || links || folder ? ' hc-kinds' : ''}`} aria-label={folder ? 'Folders' : media ? 'Kind' : links ? 'Website' : 'Views'}>
          {folder ? (
            <>
              <Link to="/folders">
                <Icon name="folder" size={15} />
                Folders
              </Link>
              {folderParent && (
                <Link to={`/notes?folder=${encodeURIComponent(folderParent)}`}>
                  <Icon name="back" size={14} />
                  {folderParent.split('/').pop()}
                </Link>
              )}
              {folderStrip.map((f) => (
                <Link
                  key={f.name}
                  to={`/notes?folder=${encodeURIComponent(f.name)}`}
                  className={folder === f.name ? 'is-on' : undefined}
                  aria-current={folder === f.name ? 'page' : undefined}
                >
                  {f.label}
                  {f.count > 0 && <span className="hc-n">{f.count}</span>}
                </Link>
              ))}
            </>
          ) : links ? (
            <>
              <Link to={site ? '/notes?type=link' : '/'} className={site ? undefined : 'is-on'} aria-current={site ? undefined : 'page'}>
                Links
              </Link>
              {sites.slice(0, 14).map((s) => (
                <Link key={s.id} to={site === s.id ? '/notes?type=link' : `/notes?type=link&site=${encodeURIComponent(s.id)}`} className={site === s.id ? 'is-on' : undefined} aria-current={site === s.id ? 'page' : undefined}>
                  {s.name}
                  <span className="hc-n">{s.count}</span>
                </Link>
              ))}
            </>
          ) : media ? (
            KIND_TABS.map((k) => (
              <Link
                key={k.id}
                to={k.id === 'media' && type === 'media' ? '/' : `/notes?type=${k.id}`}
                className={type === k.id ? 'is-on' : undefined}
                aria-current={type === k.id ? 'page' : undefined}
              >
                {k.id === 'media' ? 'Media' : k.label}
              </Link>
            ))
          ) : (
            <>
              <Link to="/today">
                <Icon name="today" size={16} />
                Today
              </Link>
              <Link to="/tasks">
                <Icon name="tasks" size={16} />
                Tasks
              </Link>
              <Link to="/notes?type=media">
                <Icon name="media" size={16} />
                Media
              </Link>
              <Link to="/notes?type=link">
                <Icon name="link" size={16} />
                Links
              </Link>
              <Link to="/folders">
                <Icon name="folder" size={16} />
                Folders
              </Link>
            </>
          )}
        </nav>
      )}

      {waiting > 0 && (
        <p className="notice">
          <Icon name="offline" size={18} />
          <span>
            {plural(waiting, 'note')} on this device.
            {online ? ' Uploading…' : ' Uploads when you are online.'}
          </span>
        </p>
      )}
      {refused.length + stuck.length > 0 && (
        <div className="notice notice-warn">
          <span>
            {plural(refused.length + stuck.length, refused.length ? 'note' : 'change')} could not be uploaded. {refused.length + stuck.length === 1 ? 'It is' : 'They are'} still on this device.
          </span>
          <span className="notice-actions">
            <button type="button" className="btn btn-small" onClick={() => setShowRefused(true)}>
              Show
            </button>
          </span>
        </div>
      )}
      {showRefused && refused.length + stuck.length > 0 && <RefusedSheet items={refused} drafts={stuck} onClose={() => setShowRefused(false)} />}
      {!online && waiting === 0 && (
        <p className="notice">
          <Icon name="offline" size={18} />
          <span>Offline. New notes wait on this device.</span>
        </p>
      )}

      {notes && notes.length > 0 && <NoteList notes={notes} fresh={fresh} find={term} />}
      {!writing && mine && notes && notes.length < mine.total && (
        <button type="button" className="more-btn" onClick={more} disabled={loadingMore}>
          {loadingMore ? 'Loading…' : 'Show more'}
        </button>
      )}

      {writing && notes?.length === 0 && <p className="keeps">{desk ? '↵' : '↑'} keeps it</p>}
      {!writing && notes && notes.length === 0 && (
        <Empty title={filtered ? 'Nothing here yet' : 'Nothing saved yet'}>
          {folder && folder !== 'Inbox' && folder !== 'Daily' && !tag && !type && (
            <button type="button" className="link-btn" onClick={removeFolder}>
              Remove this folder
            </button>
          )}
        </Empty>
      )}
      {!notes && loading && <p className="loading" aria-label="Loading" />}
      {!notes && error && <Empty title={online ? 'Your notes did not load' : 'You are offline'}>{online ? error.message : 'Saved notes appear when the connection is back.'}</Empty>}

      {menu && <Views onClose={() => setMenu(false)} />}
    </div>
  );
}
