import { Fragment, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { api, fileUrl, linkPreviewUrl, type NoteSummary } from '../api';
import { Icon, type IconName } from '../icons';
import { Link, navigate, notePath } from '../router';
import { Sheet, useToast } from '../ui';
import { MoveSheet, ShareSheet } from './NoteSheets';

const DAY = 24 * 60 * 60 * 1000;

/* ---------- shared quick-play audio for list rows ---------- */
let activeAudio: HTMLAudioElement | null = null;
let activeSrc: string | null = null;
const audioListeners = new Set<() => void>();

function notifyAudio() {
  for (const fn of audioListeners) fn();
}

function toggleListAudio(src: string) {
  const url = fileUrl(src);
  if (activeAudio && activeSrc === src) {
    if (activeAudio.paused) {
      void activeAudio.play().catch(() => {});
    } else {
      activeAudio.pause();
    }
    notifyAudio();
    return;
  }
  if (activeAudio) {
    activeAudio.pause();
    activeAudio.src = '';
  }
  const el = new Audio();
  let triedMp3 = false;
  el.preload = 'auto';
  el.src = url;
  el.onended = () => {
    if (activeAudio === el) {
      activeSrc = null;
      notifyAudio();
    }
  };
  el.onpause = () => notifyAudio();
  el.onplay = () => notifyAudio();
  el.onerror = () => {
    if (triedMp3 || !url.startsWith('/files/')) return;
    triedMp3 = true;
    el.src = `${url}${url.includes('?') ? '&' : '?'}play=1`;
    void el.play().catch(() => {});
  };
  activeAudio = el;
  activeSrc = src;
  void el.play().catch(() => {});
  notifyAudio();
}

function useListAudioPlaying(src: string | undefined) {
  const [playing, setPlaying] = useState(() => Boolean(src && activeSrc === src && activeAudio && !activeAudio.paused));
  useEffect(() => {
    if (!src) return;
    const sync = () => setPlaying(Boolean(activeSrc === src && activeAudio && !activeAudio.paused));
    audioListeners.add(sync);
    sync();
    return () => {
      audioListeners.delete(sync);
    };
  }, [src]);
  return playing;
}

/** The website a note was saved from ("youtube.com"), or null when its source is not a web address that reads. */
export function webHost(source: string | null) {
  if (!source || !/^https?:\/\//i.test(source)) return null;
  try {
    return new URL(source).hostname.replace(/^www\./, '');
  } catch {
    return null;
  }
}

function kindIcon(note: NoteSummary): IconName {
  if (note.kinds.includes('audio')) return 'mic';
  if (note.kinds.includes('video')) return 'video';
  if (note.kinds.includes('file')) return 'file';
  if (note.kinds.includes('image')) return 'media';
  if (webHost(note.source)) return 'link';
  if (note.tasksOpen + note.tasksDone > 0) return 'tasks';
  if (note.folder === 'Daily') return 'today';
  return 'notes';
}

/**
 * The picture that stands for a note in a list: its photo, a frame of its video, the sound wave of its
 * recording, the picture of the web page it is about. Null when it has none of those.
 */
function pictureOf(note: NoteSummary): { src: string; kind: 'photo' | 'video' | 'wave' | 'page' } | null {
  const first = (kind: string) => note.media.find((m) => m.kind === kind)?.path;
  const photo = first('image');
  if (photo) return { src: fileUrl(photo, 'small'), kind: 'photo' };
  const video = first('video');
  if (video) return { src: fileUrl(video, 'small'), kind: 'video' };
  const sound = first('audio');
  if (sound) return { src: fileUrl(sound, 'small'), kind: 'wave' };
  if (note.link) return { src: linkPreviewUrl(note.path), kind: 'page' };
  return null;
}

const KIND_WORD: Partial<Record<IconName, string>> = { mic: 'Voice note', video: 'Video', file: 'File', media: 'Photo' };

/** The first words of a note, without the Markdown marks. */
function excerpt(note: NoteSummary) {
  const text = (note.snippet ?? note.excerpt ?? '')
    .replace(/(^|\s)[-*+] \[[ xX]\]\s*/g, '$1') // checkboxes
    .replace(/^\s*(#{1,6}|>|[-*+]|\d+\.)\s+/, '') // a heading, quote or list mark at the start
    .replace(/\*\*|__|~~|`|\[\[|\]\]/g, '') // bold, code and [[links]]
    .replace(/\s+/g, ' ')
    .trim();
  if (text && text !== note.title) return text;
  if (note.mediaCount > 1) return `${note.mediaCount} files`;
  return '';
}

function startOfDay(ms: number) {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

/** "9:12", "Yesterday", "Mon", "Dec 1": short enough for the end of a row. */
function when(ms: number, now = Date.now()) {
  const today = startOfDay(now);
  const day = startOfDay(ms);
  const date = new Date(ms);
  if (day >= today) return date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  if (day >= today - DAY - 3_600_000) return 'Yesterday';
  if (day > today - 7 * DAY) return date.toLocaleDateString(undefined, { weekday: 'short' });
  const sameYear = date.getFullYear() === new Date(now).getFullYear();
  return date.toLocaleDateString(undefined, sameYear ? { day: 'numeric', month: 'short' } : { day: 'numeric', month: 'short', year: 'numeric' });
}

/** Day notes are named by their date ("2026-12-10"): show it in words. */
function titleOf(note: NoteSummary) {
  const day = note.folder === 'Daily' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(note.title) : null;
  if (!day) return note.title;
  return new Date(Number(day[1]), Number(day[2]) - 1, Number(day[3])).toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' });
}

const LETTER = /[\p{L}\p{N}]/u;

/** The searched words, lit up where a word in the line starts with one. */
function lit(text: string, words: string[]): ReactNode {
  if (!words.length || !text) return text;
  const low = text.toLowerCase();
  const marks: [number, number][] = [];
  for (const w of words) {
    let i = low.indexOf(w);
    while (i !== -1) {
      if (i === 0 || !LETTER.test(low[i - 1])) marks.push([i, i + w.length]);
      i = low.indexOf(w, i + w.length);
    }
  }
  if (!marks.length) return text;
  marks.sort((a, b) => a[0] - b[0]);
  const out: ReactNode[] = [];
  let at = 0;
  for (const [from, to] of marks) {
    if (to <= at) continue;
    const start = Math.max(from, at);
    if (start > at) out.push(text.slice(at, start));
    out.push(<mark key={start}>{text.slice(start, to)}</mark>);
    at = to;
  }
  if (at < text.length) out.push(text.slice(at));
  return out;
}

/* ---------- swiping a row ---------- */

const HOLD_MS = 480; // a finger held this long opens the actions
const FAR = 0.36; // part of the row's width a swipe must travel to count

type Gesture = { id: number; x: number; y: number; way: 'h' | 'v' | null; width: number; touch: boolean };

/**
 * One note as a quiet row. Swipe it left to delete (Undo follows), right to pin.
 * Holding a finger on it, or a right-click, opens every action: pin, move to a folder, share by link, delete.
 */
function NoteRow({ note: given, fresh, words }: { note: NoteSummary; fresh?: boolean; words: string[] }) {
  const toast = useToast();
  const [note, setNote] = useState(given);
  const [dx, setDx] = useState(0); // where a finger has moved the row
  const [dragging, setDragging] = useState(false);
  const [held, setHeld] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [gone, setGone] = useState(false);
  const [sheet, setSheet] = useState<'actions' | 'move' | 'share' | 'video' | null>(null);
  const row = useRef<HTMLAnchorElement>(null);
  const gesture = useRef<Gesture | null>(null);
  const holdTimer = useRef(0);
  const noClick = useRef(false); // the click that ends a swipe or a hold does not open the note

  useEffect(() => setNote(given), [given]);
  useEffect(() => () => window.clearTimeout(holdTimer.current), []);

  const template = note.folder === 'Templates' || note.path.startsWith('Templates/');
  const icon = kindIcon(note);
  const picture = pictureOf(note);
  const [noPicture, setNoPicture] = useState<string | null>(null); // the picture that did not load
  const shown = picture && noPicture !== picture.src ? picture : null;
  const word = KIND_WORD[icon] || 'Note';
  const text = excerpt(note);
  const title = titleOf(note);
  // A plain note shows its own first words, very small, like a sheet of paper seen from afar.
  const page = icon === 'notes' ? (note.excerpt ?? '').replace(/\s+/g, ' ').trim().slice(0, 120) : '';
  const width = row.current?.offsetWidth || 340;
  const armed = Math.abs(dx) >= width * FAR;

  const remove = async () => {
    setSheet(null);
    setLeaving(true);
    window.setTimeout(() => setGone(true), 220);
    try {
      const { trashId } = await api.remove(note.path);
      toast(`${word} deleted`, {
        action: {
          label: 'Undo',
          run: async () => {
            try {
              await api.restore(trashId);
              setDx(0);
              setLeaving(false);
              setGone(false);
            } catch {
              toast(`The ${word.toLowerCase()} could not be brought back.`, { tone: 'error' });
            }
          },
        },
      });
    } catch (err) {
      setDx(0);
      setLeaving(false);
      setGone(false);
      toast(err instanceof Error ? err.message : `The ${word.toLowerCase()} could not be deleted.`, { tone: 'error' });
    }
  };

  const togglePin = async () => {
    setSheet(null);
    try {
      const result = await api.pin(note.path, !note.pinned);
      setNote((n) => ({ ...n, pinned: result.pinned }));
      toast(result.pinned ? 'Pinned to the top' : 'Unpinned');
    } catch (err) {
      toast(err instanceof Error ? err.message : 'The note could not be pinned.', { tone: 'error' });
    }
  };

  const moveTo = async (folder: string) => {
    setSheet(null);
    try {
      const moved = await api.move(note.path, folder);
      setNote((n) => ({ ...n, path: moved.path, folder: moved.folder }));
      toast(`Moved to ${moved.folder}`, { action: { label: 'Open', run: () => navigate(notePath(moved.path)) } });
    } catch (err) {
      toast(err instanceof Error ? err.message : 'The note could not be moved.', { tone: 'error' });
    }
  };

  const stopHold = () => {
    window.clearTimeout(holdTimer.current);
    setHeld(false);
  };

  /* The finger: a sideways move swipes the row, an up-and-down move scrolls the page as usual. */
  const onDown = (e: ReactPointerEvent) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const touch = e.pointerType !== 'mouse';
    gesture.current = { id: e.pointerId, x: e.clientX, y: e.clientY, way: null, width: row.current?.offsetWidth || 340, touch };
    noClick.current = false;
    window.clearTimeout(holdTimer.current);
    if (touch) {
      holdTimer.current = window.setTimeout(() => {
        if (gesture.current?.way) return;
        setHeld(true);
        navigator.vibrate?.(8);
      }, HOLD_MS);
    }
  };

  const onMove = (e: ReactPointerEvent) => {
    const g = gesture.current;
    if (!g || g.id !== e.pointerId) return;
    const mx = e.clientX - g.x;
    const my = e.clientY - g.y;
    if (!g.way) {
      if (Math.abs(mx) < 8 && Math.abs(my) < 8) return;
      stopHold();
      g.way = Math.abs(mx) > Math.abs(my) ? 'h' : 'v';
      if (g.way === 'h') {
        try {
          (e.currentTarget as Element).setPointerCapture(e.pointerId);
        } catch {
          /* the finger was already lifted */
        }
        setDragging(true);
      }
    }
    if (g.way !== 'h') return;
    noClick.current = true;
    let next = mx;
    if (template && next > 0) next = 0; // templates are not pinned
    setDx(Math.max(-g.width * 1.1, Math.min(g.width * 1.1, next)));
  };

  const onUp = (e: ReactPointerEvent) => {
    const g = gesture.current;
    if (!g || g.id !== e.pointerId) return;
    gesture.current = null;
    window.clearTimeout(holdTimer.current);
    if (held) {
      setHeld(false);
      noClick.current = true;
      setSheet('actions');
      return;
    }
    if (g.way !== 'h') return;
    setDragging(false);
    const far = g.width * FAR;
    if (dx <= -far) {
      setDx(-g.width * 1.15);
      remove();
    } else {
      if (dx >= far && !template) togglePin();
      setDx(0);
    }
  };

  const onCancel = () => {
    gesture.current = null;
    stopHold();
    setDragging(false);
    setDx(0);
  };

  if (gone) return null;

  const side = dx < 0 ? 'del' : dx > 0 ? 'pin' : '';
  const tasks = note.tasksOpen + note.tasksDone;
  const audioFile = note.media.find((m) => m.kind === 'audio')?.path;
  const videoFile = !audioFile ? note.media.find((m) => m.kind === 'video')?.path : undefined;
  const playing = useListAudioPlaying(audioFile);
  const meta = icon === 'tasks' && tasks ? `${note.tasksDone}/${tasks}` : icon === 'link' ? webHost(note.source) : icon === 'notes' && note.link ? webHost(note.link) : when(note.updated);
  const cls = ['hl-li', fresh && 'is-new', dragging && 'is-dragging', held && 'is-held', leaving && 'is-leaving', (audioFile || videoFile) && 'has-audio', playing && 'is-playing'].filter(Boolean).join(' ');

  return (
    <li className={cls}>
      {side && (
        <span className={`hl-under u-${side}${armed ? ' is-armed' : ''}`} aria-hidden="true">
          <Icon name={side === 'del' ? 'trash' : 'pin'} size={20} />
        </span>
      )}
      <Link
        ref={row}
        to={notePath(note.path)}
        className="hl-row"
        style={dx ? { transform: `translateX(${dx}px)` } : undefined}
        draggable={false}
        aria-label={`${title}${note.pinned ? ', pinned' : ''}`}
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
        onPointerCancel={onCancel}
        onClickCapture={(e) => {
          if (noClick.current) {
            e.preventDefault();
            e.stopPropagation();
            noClick.current = false;
          }
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          stopHold();
          noClick.current = true;
          setSheet('actions');
        }}
      >
        <span className={`hl-k${shown ? ` is-img is-${shown.kind}` : page ? ' is-text' : ''}`}>
          {shown ? (
            <img src={shown.src} alt="" loading="lazy" decoding="async" draggable={false} onError={() => setNoPicture(shown.src)} />
          ) : page ? (
            <span className="hl-page" aria-hidden="true">
              {page}
            </span>
          ) : (
            <Icon name={icon} size={18} />
          )}
          {shown?.kind === 'video' && <i className="hl-play" aria-hidden="true" />}
          {note.mediaCount > 1 && <b className="hl-count">{note.mediaCount}</b>}
        </span>
        <span className="hl-tx">
          <span className="hl-t">
            <span>{lit(title, words)}</span>
            {note.pinned && <i className="hl-pin" aria-hidden="true" />}
          </span>
          {words.length > 0 && text && <span className="hl-s">{lit(text, words)}</span>}
        </span>
        {meta && <span className="hl-m">{meta}</span>}
      </Link>
      {audioFile && (
        <button
          type="button"
          className={`hl-audio-btn${playing ? ' is-on' : ''}`}
          aria-label={playing ? `Pause ${title}` : `Play ${title}`}
          title={playing ? 'Pause' : 'Play'}
          onClick={() => toggleListAudio(audioFile)}
        >
          {playing ? <Icon name="stop" size={14} /> : <span className="hl-audio-tri" aria-hidden="true" />}
        </button>
      )}
      {videoFile && (
        <button
          type="button"
          className="hl-audio-btn"
          aria-label={`Watch ${title}`}
          title="Watch video"
          onClick={() => setSheet('video')}
        >
          <span className="hl-audio-tri" aria-hidden="true" />
        </button>
      )}

      {sheet === 'video' && videoFile && (
        <Sheet title={title} onClose={() => setSheet(null)}>
          <div className="video-sheet">
            <video
              controls
              autoPlay
              playsInline
              preload="metadata"
              poster={fileUrl(videoFile, 'small')}
              src={fileUrl(videoFile)}
              onError={(e) => {
                const el = e.currentTarget;
                if (el.dataset.mp4Tried) return;
                el.dataset.mp4Tried = '1';
                const base = fileUrl(videoFile);
                el.src = `${base}${base.includes('?') ? '&' : '?'}play=1`;
                el.load();
              }}
            />
            <div className="sheet-actions">
              <a className="btn btn-small" href={fileUrl(videoFile)} download>
                <Icon name="download" size={15} /> Download
              </a>
              <button
                type="button"
                className="btn btn-small btn-primary"
                onClick={() => {
                  setSheet(null);
                  navigate(notePath(note.path));
                }}
              >
                Open note
              </button>
            </div>
          </div>
        </Sheet>
      )}

      {sheet === 'actions' && (
        <Sheet title={title} onClose={() => setSheet(null)}>
          <ul className="pick-list">
            <li>
              <button type="button" onClick={() => navigate(notePath(note.path))}>
                <Icon name="forward" size={18} /> Open
              </button>
            </li>
            {!template && (
              <li>
                <button type="button" onClick={togglePin}>
                  <Icon name="pin" size={18} /> {note.pinned ? 'Unpin' : 'Pin to the top'}
                </button>
              </li>
            )}
            <li>
              <button type="button" onClick={() => setSheet('move')}>
                <Icon name="folder" size={18} /> Move to a folder
              </button>
            </li>
            {!template && (
              <li>
                <button type="button" onClick={() => setSheet('share')}>
                  <Icon name="share" size={18} /> Share by link
                </button>
              </li>
            )}
            <li>
              <button type="button" className="danger" onClick={remove}>
                <Icon name="trash" size={18} /> Delete
              </button>
            </li>
          </ul>
        </Sheet>
      )}
      {sheet === 'move' && <MoveSheet current={note.folder} onMove={moveTo} onClose={() => setSheet(null)} />}
      {sheet === 'share' && <ShareSheet path={note.path} onChange={() => {}} onClose={() => setSheet(null)} />}
    </li>
  );
}

/** Notes as quiet rows, newest first (pinned ones lead when the server puts them first). `find` lights up searched words. */
export function NoteList({ notes, fresh, find }: { notes: NoteSummary[]; fresh?: string | null; find?: string }) {
  const words = (find ?? '')
    .toLowerCase()
    .split(/\s+/)
    .filter((w) => w.length > 2 || /\d/.test(w));
  return (
    <ul className="hl-list">
      {notes.map((note, i) => (
        <Fragment key={note.path}>
          {note.meaning && !notes[i - 1]?.meaning && (
            <li className="hl-sep" aria-hidden={false}>
              {i === 0 ? 'About the same thing' : 'Also about this'}
            </li>
          )}
          <NoteRow note={note} fresh={note.path === fresh} words={words} />
        </Fragment>
      ))}
    </ul>
  );
}
