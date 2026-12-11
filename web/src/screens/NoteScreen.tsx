import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ApiError, api, type NoteFull } from '../api';
import { HistorySheet } from '../components/History';
import { webHost } from '../components/NoteList';
import { MoveSheet, ShareSheet } from '../components/NoteSheets';
import { setBusy } from '../busy';
import { NoteEditor } from '../editor/Editor';
import { niceDay, shiftDate, timeAgo } from '../format';
import { Icon } from '../icons';
import { Link, navigate, notePath } from '../router';
import { Bar, ErrorNote, Sheet, useOnline, useToast } from '../ui';

type Status = 'saved' | 'saving' | 'offline' | 'error' | 'conflict';

const STATUS_TEXT: Record<Status, string> = {
  saved: 'Saved',
  saving: 'Saving…',
  offline: 'Saves when online',
  error: 'Retrying…',
  conflict: 'Changed elsewhere',
};

const draftKey = (path: string) => `bv.draft:${path}`;
const isDay = (title: string) => /^\d{4}-\d{2}-\d{2}$/.test(title);
const isWebLink = (source: string | null): source is string => Boolean(source && /^https?:\/\//i.test(source));

function TagEditor({ tags, onChange }: { tags: string[]; onChange: (tags: string[]) => void }) {
  const [text, setText] = useState('');
  const [known, setKnown] = useState<string[]>([]);

  useEffect(() => {
    api
      .tags()
      .then((list) => setKnown(list.map((t) => t.name)))
      .catch(() => {});
  }, []);

  const add = (raw: string) => {
    const tag = raw.trim().replace(/^#+/, '').replace(/\s+/g, '-').toLowerCase();
    setText('');
    if (tag && !tags.includes(tag)) onChange([...tags, tag]);
  };

  return (
    <div className="tags">
      {tags.map((tag) => (
        <span key={tag} className="chip">
          <Link to={`/notes?tag=${encodeURIComponent(tag)}`}>#{tag}</Link>
          <button type="button" aria-label={`Remove tag ${tag}`} onClick={() => onChange(tags.filter((t) => t !== tag))}>
            <Icon name="x" size={14} />
          </button>
        </span>
      ))}
      <input
        className="tag-input"
        list="known-tags"
        placeholder={tags.length ? 'Add tag' : 'Add a tag'}
        value={text}
        aria-label="Add a tag"
        onChange={(e) => {
          const value = e.target.value;
          if (/[,\s]$/.test(value)) add(value);
          else setText(value);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            add(text);
          } else if (e.key === 'Backspace' && !text && tags.length) {
            onChange(tags.slice(0, -1));
          }
        }}
        onBlur={() => text && add(text)}
      />
      <datalist id="known-tags">
        {known
          .filter((t) => !tags.includes(t))
          .map((t) => (
            <option key={t} value={t} />
          ))}
      </datalist>
    </div>
  );
}


export function NoteScreen({ path }: { path: string }) {
  const toast = useToast();
  const online = useOnline();
  const [sharing, setSharing] = useState(false);
  const [fetching, setFetching] = useState(false);
  const [note, setNote] = useState<NoteFull | null>(null);
  const [initial, setInitial] = useState<string | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [title, setTitle] = useState('');
  const [status, setStatus] = useState<Status>('saved');
  // While a save is on its way a new version of the app waits (typed words are also kept on the device as a draft).
  useEffect(() => {
    setBusy('note', status === 'saving');
    return () => setBusy('note', false);
  }, [status]);
  const [menu, setMenu] = useState(false);
  const [moving, setMoving] = useState(false);
  const [alike, setAlike] = useState<{ path: string; title: string; excerpt: string }[]>([]);
  // The notes most like this one, by what they are about.
  useEffect(() => {
    let live = true;
    setAlike([]);
    api.similar(path).then((list) => live && setAlike(list));
    return () => {
      live = false;
    };
  }, [path]);
  /** The history sheet: closed, the list of versions, or one version opened directly. */
  const [history, setHistory] = useState<false | true | string>(false);
  const [editorKey, setEditorKey] = useState(0);

  // `clash`: the note changed elsewhere while this was typed, and the owner has not yet chosen which text to keep.
  const work = useRef({ path, content: '', base: 0, dirty: false, saving: false, timer: 0, gone: false, clash: false });
  const titleBox = useRef<HTMLTextAreaElement>(null);

  // The name wraps onto more lines instead of being cut off: measure again when it changes, the font arrives or the window turns.
  const fitTitle = useCallback(() => {
    const el = titleBox.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, []);
  useLayoutEffect(fitTitle);
  useEffect(() => {
    document.fonts?.ready.then(fitTitle);
    document.fonts?.addEventListener?.('loadingdone', fitTitle);
    window.addEventListener('resize', fitTitle);
    return () => {
      document.fonts?.removeEventListener?.('loadingdone', fitTitle);
      window.removeEventListener('resize', fitTitle);
    };
  }, [fitTitle]);

  const load = useCallback(async () => {
    setError(null);
    try {
      const loaded = await api.note(path);
      let content = loaded.content;
      let base = loaded.updated;
      let dirty = false;
      let clash = false;
      try {
        const draft = JSON.parse(localStorage.getItem(draftKey(path)) || 'null');
        if (draft && typeof draft.content === 'string' && draft.content !== loaded.content) {
          content = draft.content; // unsaved typing from last time
          dirty = true;
          // The note was also changed somewhere else since this was typed: ask which one to keep.
          // Until you choose, saves keep the old starting point, so the server refuses to overwrite the other version.
          clash = typeof draft.base === 'number' && Math.abs(draft.base - loaded.updated) > 1;
          if (clash) base = draft.base;
        } else {
          localStorage.removeItem(draftKey(path));
        }
      } catch {
        /* ignore a broken draft */
      }
      work.current = { path, content, base, dirty, saving: false, timer: 0, gone: false, clash };
      setNote(loaded);
      setTitle(loaded.title);
      setInitial(content);
      setStatus(clash ? 'conflict' : 'saved');
      setEditorKey((k) => k + 1);
      if (dirty && !clash) work.current.timer = window.setTimeout(() => save(), 300);
    } catch (err) {
      // Renamed or moved a moment ago (for example when a saved article gave the note its name): go where it went.
      const movedTo = err instanceof ApiError && err.status === 404 ? err.data?.movedTo : null;
      if (typeof movedTo === 'string' && movedTo !== path) navigate(notePath(movedTo), { replace: true });
      else setError(err as Error);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path]);

  const save = useCallback(async (options: { force?: boolean; keepalive?: boolean } = {}) => {
    const w = work.current;
    window.clearTimeout(w.timer);
    if (!w.dirty || w.saving || w.gone) return;
    w.saving = true;
    setStatus('saving');
    const sending = w.content;
    try {
      const result = await api.saveNote({ path: w.path, content: sending, baseUpdated: options.force ? undefined : w.base, ...(options.force ? { replacing: true } : {}) }, options.keepalive);
      w.base = result.updated;
      w.clash = false;
      if (w.content === sending) {
        w.dirty = false;
        localStorage.removeItem(draftKey(w.path));
        setStatus('saved');
      } else {
        localStorage.setItem(draftKey(w.path), JSON.stringify({ content: w.content, base: w.base }));
      }
      setNote((n) => (n ? { ...n, updated: result.updated, tasksOpen: result.tasksOpen, offline: false, changedBy: undefined } : n));
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        w.clash = true;
        setStatus('conflict');
      } else if (err instanceof ApiError && err.status === 404) {
        w.gone = true;
        const movedTo = err.data?.movedTo;
        if (typeof movedTo === 'string' && movedTo !== w.path) {
          // The note got a new name while this was being typed: carry the typing over and open it there.
          localStorage.setItem(draftKey(movedTo), JSON.stringify({ content: w.content, base: w.base }));
          localStorage.removeItem(draftKey(w.path));
          navigate(notePath(movedTo), { replace: true });
        } else {
          setError(err);
        }
      } else {
        setStatus(err instanceof ApiError && err.offline ? 'offline' : 'error');
        w.timer = window.setTimeout(() => save(), 6000);
      }
    } finally {
      w.saving = false;
    }
    if (w.dirty && w.content !== sending && !w.gone) w.timer = window.setTimeout(() => save(), 600);
  }, []);

  useEffect(() => {
    load();
    const flush = () => {
      if (document.visibilityState === 'hidden') save({ keepalive: true });
    };
    // Back online while showing the copy kept on this device: fetch the real note.
    const refresh = () => {
      if (!work.current.dirty && !work.current.saving) load();
    };
    document.addEventListener('visibilitychange', flush);
    window.addEventListener('pagehide', flush);
    window.addEventListener('online', refresh);
    return () => {
      document.removeEventListener('visibilitychange', flush);
      window.removeEventListener('pagehide', flush);
      window.removeEventListener('online', refresh);
      save({ keepalive: true });
    };
  }, [load, save]);

  const onChange = (markdown: string) => {
    const w = work.current;
    if (markdown === w.content) return;
    w.content = markdown;
    w.dirty = true;
    try {
      localStorage.setItem(draftKey(w.path), JSON.stringify({ content: markdown, base: w.base }));
    } catch {
      /* storage full */
    }
    window.clearTimeout(w.timer);
    w.timer = window.setTimeout(() => save(), 900);
  };

  const commitTitle = async () => {
    if (!note) return;
    const next = title.trim();
    if (!next || next === note.title) {
      setTitle(note.title);
      return;
    }
    try {
      await save();
      const renamed = await api.rename(note.path, next);
      localStorage.removeItem(draftKey(note.path));
      navigate(notePath(renamed.path), { replace: true });
    } catch (err) {
      setTitle(note.title);
      toast(err instanceof Error ? err.message : 'The name could not be changed.', { tone: 'error' });
    }
  };

  const changeTags = async (tags: string[]) => {
    if (!note) return;
    setNote({ ...note, tags });
    try {
      await save();
      const result = await api.saveNote({ path: note.path, tags });
      // While the owner has not chosen between two texts, the starting point stays, so typing cannot overwrite the other one.
      if (!work.current.clash) work.current.base = result.updated;
      setNote((n) => (n ? { ...n, tags: result.tags, updated: result.updated } : n));
    } catch (err) {
      toast(err instanceof Error ? err.message : 'The tags could not be saved.', { tone: 'error' });
    }
  };

  const move = async (folder: string) => {
    if (!note) return;
    setMoving(false);
    try {
      await save();
      const moved = await api.move(note.path, folder);
      toast(`Moved to ${moved.folder}`);
      navigate(notePath(moved.path), { replace: true });
    } catch (err) {
      toast(err instanceof Error ? err.message : 'The note could not be moved.', { tone: 'error' });
    }
  };

  const remove = async () => {
    if (!note) return;
    setMenu(false);
    window.clearTimeout(work.current.timer);
    work.current.gone = true;
    try {
      const { trashId } = await api.remove(note.path);
      localStorage.removeItem(draftKey(note.path));
      navigate('/', { replace: true });
      toast('Note deleted', {
        action: {
          label: 'Undo',
          run: async () => {
            try {
              const restored = await api.restore(trashId);
              navigate(notePath(restored.path));
            } catch {
              toast('The note could not be brought back.', { tone: 'error' });
            }
          },
        },
      });
    } catch (err) {
      work.current.gone = false;
      toast(err instanceof Error ? err.message : 'The note could not be deleted.', { tone: 'error' });
    }
  };

  const togglePin = async () => {
    if (!note) return;
    setMenu(false);
    try {
      await save();
      const result = await api.pin(note.path, !note.pinned);
      if (!work.current.clash) work.current.base = result.updated;
      setNote((n) => (n ? { ...n, pinned: result.pinned, updated: result.updated } : n));
      toast(result.pinned ? 'Pinned to the top' : 'Unpinned');
    } catch (err) {
      toast(err instanceof Error ? err.message : 'The note could not be pinned.', { tone: 'error' });
    }
  };

  const saveAsTemplate = async () => {
    if (!note) return;
    setMenu(false);
    try {
      await save();
      const made = await api.saveAsTemplate(note.path);
      toast(`Saved as the template “${made.title}”`, { action: { label: 'Open', run: () => navigate(notePath(made.path)) } });
    } catch (err) {
      toast(err instanceof Error ? err.message : 'The template could not be saved.', { tone: 'error' });
    }
  };

  const startFromThis = async () => {
    if (!note) return;
    try {
      await save();
      const made = await api.useTemplate(note.path);
      navigate(notePath(made.path));
    } catch (err) {
      toast(err instanceof Error ? err.message : 'The note could not be started.', { tone: 'error' });
    }
  };

  /** Fetch the web page this note was saved from and keep its text here. */
  const fetchArticle = async () => {
    if (!note || fetching) return;
    setMenu(false);
    setFetching(true);
    try {
      await save();
      const result = await api.saveArticle(note.path);
      if (result.saved) {
        localStorage.removeItem(draftKey(note.path));
        toast('The article text is saved in this note');
        if (result.note.path !== note.path) navigate(notePath(result.note.path), { replace: true });
        else await load();
      } else {
        setNote((n) => (n ? { ...n, article: result.note.article } : n));
        toast(result.reason || 'No article text was found on that page.', { tone: 'error' });
      }
    } catch (err) {
      toast(err instanceof Error ? err.message : 'The page could not be fetched.', { tone: 'error' });
    } finally {
      setFetching(false);
    }
  };

  const openLinked = async (target: string) => {
    try {
      await save();
      const found = await api.resolve(target);
      if (found.path) {
        navigate(notePath(found.path));
        return;
      }
      const { note: created } = await api.capture({ title: target });
      toast(`Created “${created.title}”`);
      navigate(notePath(created.path));
    } catch (err) {
      toast(err instanceof Error ? err.message : 'That note could not be opened.', { tone: 'error' });
    }
  };

  // The other text is shown, and what was typed here goes into the note's history first, where it can be put back.
  const useOtherVersion = async () => {
    const w = work.current;
    window.clearTimeout(w.timer);
    try {
      const { kept } = await api.keepDraft(w.path, w.content);
      localStorage.removeItem(draftKey(w.path));
      w.dirty = false;
      w.clash = false;
      await load();
      if (kept) toast('Your text is kept in History.', { action: { label: 'Open', run: () => setHistory(true) } });
    } catch (err) {
      toast(err instanceof ApiError && err.offline ? 'Connect to the internet first. Your text stays here until then.' : 'Your text could not be put aside, so it stays here.', { tone: 'error' });
    }
  };

  useEffect(() => {
    if (!menu) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setMenu(false);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [menu]);

  if (error) {
    return (
      <div className="page">
        <Bar close />
        <ErrorNote error={error} retry={(error as ApiError).status === 404 ? undefined : load} />
      </div>
    );
  }
  if (!note || initial === null) return <p className="loading" aria-label="Loading" />;

  const daily = note.folder === 'Daily' && isDay(note.title);
  const template = note.path.startsWith('Templates/');
  const fromWeb = isWebLink(note.source);
  const openDay = async (iso: string) => {
    try {
      await save();
      const day = await api.daily(iso);
      navigate(notePath(day.path));
    } catch (err) {
      toast(err instanceof Error ? err.message : 'That day could not be opened.', { tone: 'error' });
    }
  };

  return (
    <article className="page note">
      <Bar
        close
        center={
          <span className={`save-state save-${status}`} aria-live="polite">
            {status === 'saved' && note.offline ? 'Offline copy' : STATUS_TEXT[status]}
          </span>
        }
        actions={
          <button type="button" className="rb" aria-label="More options" aria-expanded={menu} onClick={() => setMenu((m) => !m)}>
            <Icon name="more" size={20} strokeWidth={2.6} />
          </button>
        }
      />
      {menu && (
        <>
          <div className="menu-shade" onClick={() => setMenu(false)} />
          <div className="menu" role="menu">
            {!template && (
              <button type="button" role="menuitem" onClick={togglePin}>
                <Icon name="pin" size={18} /> {note.pinned ? 'Unpin' : 'Pin to the top'}
              </button>
            )}
            {!template && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMenu(false);
                  setSharing(true);
                }}
              >
                <Icon name="share" size={18} /> {note.shared ? 'Shared by link' : 'Share by link'}
              </button>
            )}
            {fromWeb && note.article && (
              <button type="button" role="menuitem" onClick={fetchArticle} disabled={fetching || !online}>
                <Icon name="download" size={18} /> {note.article === 'saved' ? 'Fetch the article again' : 'Try saving the article again'}
              </button>
            )}
            {!template && !daily && (
              <button type="button" role="menuitem" onClick={saveAsTemplate}>
                <Icon name="notes" size={18} /> Save as a template
              </button>
            )}
            <button
              type="button"
              role="menuitem"
              disabled={!online}
              onClick={async () => {
                setMenu(false);
                await save(); // compare against what is written now
                setHistory(true);
              }}
            >
              <Icon name="clock" size={18} /> History
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setMenu(false);
                setMoving(true);
              }}
            >
              <Icon name="folder" size={18} /> Move to a folder
            </button>
            <button type="button" role="menuitem" className="danger" onClick={remove}>
              <Icon name="trash" size={18} /> Delete note
            </button>
          </div>
        </>
      )}

      <p className="kicker note-meta">
        {note.pinned && <i className="pin" role="img" aria-label="Pinned" />}
        {note.folder || 'Vault'} · {timeAgo(note.updated)}
        {note.source && webHost(note.source) && (
          <>
            {' · '}
            <a href={note.source} target="_blank" rel="noopener noreferrer">
              {webHost(note.source)}
            </a>
          </>
        )}
        {note.shared && (
          <>
            {' · '}
            <button type="button" className="link-btn" onClick={() => setSharing(true)}>
              Shared
            </button>
          </>
        )}
      </p>

      {status === 'conflict' && (
        <div className="notice notice-warn">
          <span>This note was changed on another device while you were writing. Whichever you choose, the other text stays in History.</span>
          <span className="notice-actions">
            <button type="button" className="btn" onClick={useOtherVersion}>
              Use the other version
            </button>
            <button type="button" className="btn" onClick={() => save({ force: true })}>
              Keep what I wrote
            </button>
          </span>
        </div>
      )}

      {daily ? (
        <div className="day-nav">
          <button type="button" className="rb" aria-label="Previous day" onClick={() => openDay(shiftDate(note.title, -1))}>
            <Icon name="back" size={20} />
          </button>
          <h1 className="note-title-static">{niceDay(note.title)}</h1>
          <button type="button" className="rb" aria-label="Next day" onClick={() => openDay(shiftDate(note.title, 1))}>
            <Icon name="forward" size={20} />
          </button>
        </div>
      ) : (
        <textarea
          ref={titleBox}
          className="note-title"
          value={title}
          rows={1}
          aria-label="Note name"
          onChange={(e) => setTitle(e.target.value.replace(/\s*\n\s*/g, ' '))}
          onBlur={commitTitle}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              (e.target as HTMLTextAreaElement).blur();
            }
          }}
        />
      )}

      {template && (
        <div className="notice notice-template">
          <span>
            This is a template. New notes started from it get a copy of this text. Write {'{{date}}'} where the day’s date should go.
          </span>
          <span className="notice-actions">
            <button type="button" className="btn btn-small" onClick={startFromThis}>
              Start a note from it
            </button>
          </span>
        </div>
      )}

      {fromWeb && !note.article && online && (
        <p className="note-offer">
          <button type="button" className="btn btn-small" onClick={fetchArticle} disabled={fetching}>
            <Icon name="download" size={16} /> {fetching ? 'Fetching the page…' : 'Save the article text'}
          </button>
        </p>
      )}
      {fromWeb && note.article && fetching && <p className="note-offer muted">Fetching the page…</p>}

      <TagEditor tags={note.tags} onChange={changeTags} />

      <NoteEditor key={editorKey} initial={initial} onChange={onChange} onOpenNote={openLinked} />

      {note.backlinks.length > 0 && (
        <section className="backlinks">
          <h2 className="day">Linked from</h2>
          <ul className="rows">
            {note.backlinks.map((b) => (
              <li key={b.path}>
                <Link to={notePath(b.path)} className="row">
                  <span className="tile">
                    <Icon name="link" size={20} />
                  </span>
                  <span className="tx">
                    <span className="t">{b.title}</span>
                    {b.excerpt && b.excerpt !== b.title && <span className="s">{b.excerpt}</span>}
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        </section>
      )}

      {alike.length > 0 && !template && (
        <section className="backlinks">
          <h2 className="day">Similar notes</h2>
          <ul className="rows">
            {alike.map((b) => (
              <li key={b.path}>
                <Link to={notePath(b.path)} className="row">
                  <span className="tile">
                    <Icon name="spark" size={20} />
                  </span>
                  <span className="tx">
                    <span className="t">{b.title}</span>
                    {b.excerpt && b.excerpt !== b.title && <span className="s">{b.excerpt}</span>}
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        </section>
      )}

      {history && (
        <HistorySheet path={note.path} content={work.current.content} open={typeof history === 'string' ? history : undefined} onRestored={load} onClose={() => setHistory(false)} />
      )}
      {moving && <MoveSheet current={note.folder} onMove={move} onClose={() => setMoving(false)} />}
      {sharing && <ShareSheet path={note.path} onChange={(shared) => setNote((n) => (n ? { ...n, shared } : n))} onClose={() => setSharing(false)} />}
    </article>
  );
}
