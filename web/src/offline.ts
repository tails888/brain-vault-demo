import { ApiError, api, emit, on } from './api';
import { PENDING, tx as dbTx } from './db';
import { type MirrorNote, mirrorClear, mirrorIndex, mirrorWrite } from './mirror';
import { refreshPush } from './push';
import { notePath } from './router';
import { uploadFile } from './upload';

/**
 * Everything that makes the app usable without a connection:
 *  - captures made offline wait on this device and upload later,
 *  - a copy of every note's text is kept here for reading offline,
 *  - typing that could not be saved is sent once the connection is back.
 */

export interface PendingFile {
  name: string;
  type: string;
  blob: Blob;
}

export interface Pending {
  id: string;
  text: string;
  tags: string[];
  files: PendingFile[];
  created: number;
  /** The folder the note was written in. Without one it goes to the Inbox. */
  folder?: string;
  /** Files of this note that are already in the vault (by their place in `files`), so a second try does not send them twice. */
  sent?: Record<number, string>;
  /** Why the vault did not take this note. It then waits for the owner to decide, and is not tried again by itself. */
  problem?: string;
}

const tx = <T>(mode: IDBTransactionMode, work: (store: IDBObjectStore) => IDBRequest<T>) => dbTx<T>(PENDING, mode, work);

/* ---------- captures waiting for a connection ---------- */

/**
 * `id`: the note's own id, when it already has one (the vault knows it by that id if it got the note after all).
 * `sent`: its files that already reached the vault.
 */
export async function queueCapture(item: Omit<Pending, 'id' | 'created' | 'problem'> & { id?: string }) {
  const pending: Pending = { ...item, id: item.id || `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, created: Date.now() };
  await tx('readwrite', (s) => s.put(pending));
  emit('queue');
  return pending;
}

export async function pendingItems(): Promise<Pending[]> {
  try {
    return ((await tx('readonly', (s) => s.getAll())) as Pending[]).sort((a, b) => a.created - b.created);
  } catch {
    return [];
  }
}

/** Worth another try later, by itself: no connection, signed out, the server is busy or having trouble. */
const tryLater = (err: unknown) => err instanceof ApiError && (err.offline || err.status === 401 || err.status === 408 || err.status === 429 || err.status >= 500);

let flushing = false;

/**
 * Try to send everything that is waiting. A note the vault refuses is never thrown away: it stays on this
 * device with the reason, until the owner sends it again or deletes it. Answers how many were sent and
 * how many were newly refused.
 */
export async function flushQueue(): Promise<{ sent: number; refused: number }> {
  const result = { sent: 0, refused: 0 };
  if (flushing || !navigator.onLine) return result;
  flushing = true;
  try {
    for (const item of await pendingItems()) {
      if (item.problem) continue; // waits for the owner
      try {
        const sent = { ...(item.sent || {}) };
        for (let i = 0; i < item.files.length; i += 1) {
          if (sent[i]) continue;
          sent[i] = (await uploadFile(item.files[i].blob, item.files[i].name)).path;
          await tx('readwrite', (s) => s.put({ ...item, sent }));
        }
        // The note's id goes with it: a note the vault already has (its answer got lost) is not saved twice.
        await api.capture({ text: item.text, tags: item.tags, attachments: item.files.map((_, i) => sent[i]), folder: item.folder, clientId: item.id });
        await tx('readwrite', (s) => s.delete(item.id));
        result.sent += 1;
        emit('queue');
      } catch (err) {
        if (tryLater(err)) break;
        const latest = ((await pendingItems()).find((p) => p.id === item.id) || item) as Pending;
        const problem = err instanceof Error && err.message ? err.message : 'This note could not be uploaded.';
        await tx('readwrite', (s) => s.put({ ...latest, problem }));
        result.refused += 1;
        emit('queue');
      }
    }
  } finally {
    flushing = false;
  }
  return result;
}

/** Send a refused note again. `withoutFiles` leaves its files out, for when a file is what the vault will not take. */
export async function retryPending(id: string, { withoutFiles = false } = {}) {
  const item = (await pendingItems()).find((p) => p.id === id);
  if (!item) return;
  const next: Pending = { ...item, problem: undefined };
  if (withoutFiles) {
    next.files = [];
    next.sent = undefined;
  }
  await tx('readwrite', (s) => s.put(next));
  emit('queue');
  return flushQueue();
}

export async function deletePending(id: string) {
  await tx('readwrite', (s) => s.delete(id));
  emit('queue');
}

export function startQueueSync(onSent: (count: number) => void, onRefused: (count: number) => void = () => {}) {
  const run = () => {
    flushQueue()
      .then(({ sent, refused }) => {
        if (sent > 0) onSent(sent);
        if (refused > 0) onRefused(refused);
      })
      .catch(() => {});
  };
  const onVisible = () => {
    if (document.visibilityState === 'visible') run();
  };
  window.addEventListener('online', run);
  document.addEventListener('visibilitychange', onVisible);
  const timer = window.setInterval(run, 60_000);
  run();
  return () => {
    window.removeEventListener('online', run);
    document.removeEventListener('visibilitychange', onVisible);
    window.clearInterval(timer);
  };
}

/* ---------- typing that could not be saved ---------- */

const DRAFT_PREFIX = 'bv.draft:';

/** Typing kept on this device that the vault did not take: the note changed elsewhere too, or it refused it. */
export interface StuckDraft {
  path: string;
  title: string;
  content: string;
  problem: string;
}

/** Every note with typing on this device that waits for the owner to choose (shown under "Not uploaded"). */
export function stuckDrafts(): StuckDraft[] {
  const out: StuckDraft[] = [];
  for (let i = 0; i < localStorage.length; i += 1) {
    const key = localStorage.key(i);
    if (!key || !key.startsWith(DRAFT_PREFIX)) continue;
    try {
      const draft = JSON.parse(localStorage.getItem(key) || 'null');
      if (!draft || typeof draft.content !== 'string' || typeof draft.problem !== 'string') continue;
      const path = key.slice(DRAFT_PREFIX.length);
      out.push({ path, title: path.split('/').pop()!.replace(/\.md$/i, ''), content: draft.content, problem: draft.problem });
    } catch {
      /* a broken draft is left for flushDrafts to clear */
    }
  }
  return out;
}

/** Throw away typing that was kept on this device. */
export function dropDraft(path: string) {
  localStorage.removeItem(`${DRAFT_PREFIX}${path}`);
  emit('queue');
}

/** Remember why a draft could not be sent, so the app shows it instead of keeping it out of sight. */
function markStuck(key: string, draft: { content: string; base: number }, problem: string) {
  try {
    localStorage.setItem(key, JSON.stringify({ ...draft, problem }));
    emit('queue');
  } catch {
    /* storage full: the draft stays as it was */
  }
}

/**
 * A note edited without a connection keeps its text on this device. The note
 * screen sends it itself while it is open; this sends the ones left behind.
 */
export async function flushDrafts(): Promise<number> {
  if (!navigator.onLine) return 0;
  const keys: string[] = [];
  for (let i = 0; i < localStorage.length; i += 1) {
    const key = localStorage.key(i);
    if (key && key.startsWith(DRAFT_PREFIX)) keys.push(key);
  }
  let sent = 0;
  for (const key of keys) {
    const path = key.slice(DRAFT_PREFIX.length);
    if (window.location.pathname === notePath(path)) continue; // the open note looks after itself
    let draft: { content?: unknown; base?: unknown } | null = null;
    try {
      draft = JSON.parse(localStorage.getItem(key) || 'null');
    } catch {
      draft = null;
    }
    if (!draft || typeof draft.content !== 'string' || typeof draft.base !== 'number') {
      localStorage.removeItem(key);
      continue;
    }
    if ((draft as { problem?: unknown }).problem) continue; // waits for the owner to choose
    const kept = { content: draft.content, base: draft.base };
    try {
      await api.saveNote({ path, content: draft.content, baseUpdated: draft.base });
      localStorage.removeItem(key);
      sent += 1;
      emit('queue');
    } catch (err) {
      if (!(err instanceof ApiError)) break;
      if (err.offline || err.status === 401 || err.status >= 500) break; // try again later
      if (err.status === 404) {
        // The note was deleted somewhere else: keep the words as a new note.
        const name = path.split('/').pop()!.replace(/\.md$/i, '');
        try {
          await api.capture({ title: `${name} (recovered)`, text: draft.content });
          localStorage.removeItem(key);
        } catch {
          break;
        }
      } else if (err.status === 409) {
        // The note also changed elsewhere: keep the draft, and show it, so the owner opens the note and chooses.
        markStuck(key, kept, 'This note was also changed on another device. Open it to choose which text to keep.');
      } else {
        markStuck(key, kept, err.message || 'The vault did not take this change.');
      }
    }
  }
  return sent;
}

/* ---------- the copy of the notes kept for reading offline ---------- */

let syncing = false;

/** Bring the copy on this device up to date. Returns how many notes changed. */
export async function syncMirror(): Promise<number> {
  if (syncing || !navigator.onLine) return 0;
  syncing = true;
  try {
    const [{ notes: remote }, have] = await Promise.all([api.syncIndex(), mirrorIndex()]);
    const want = new Map(remote);
    const fetchList: string[] = [];
    for (const [path, updated] of want) if (have[path] !== updated) fetchList.push(path);
    const remove = Object.keys(have).filter((path) => !want.has(path));

    const put: MirrorNote[] = [];
    for (let i = 0; i < fetchList.length; i += 200) {
      const { notes } = await api.syncNotes(fetchList.slice(i, i + 200));
      put.push(...notes);
    }
    const index: Record<string, string | number> = {};
    for (const [path, stamp] of want) if (have[path] === stamp) index[path] = stamp;
    // What was asked for but not sent stays out of the list, so it is tried again next time.
    for (const note of put) index[note.path] = note.stamp ?? want.get(note.path) ?? '';

    await mirrorWrite(put, remove, index);
    if (put.length || remove.length) emit('mirror');
    return put.length + remove.length;
  } finally {
    syncing = false;
  }
}

/** Keep the offline copy fresh while the app is open. */
export function startMirrorSync() {
  let timer = 0;
  const run = () => {
    window.clearTimeout(timer);
    flushDrafts()
      .catch(() => 0)
      .then(() => syncMirror())
      .catch(() => {});
  };
  const soon = () => {
    window.clearTimeout(timer);
    timer = window.setTimeout(() => syncMirror().catch(() => {}), 15_000);
  };
  const onVisible = () => {
    if (document.visibilityState === 'visible') run();
  };
  const off = on('changed', soon);
  window.addEventListener('online', run);
  document.addEventListener('visibilitychange', onVisible);
  const every = window.setInterval(() => syncMirror().catch(() => {}), 5 * 60_000);
  run();
  refreshPush().catch(() => {}); // keep this device's reminders address current
  return () => {
    off();
    window.clearTimeout(timer);
    window.clearInterval(every);
    window.removeEventListener('online', run);
    document.removeEventListener('visibilitychange', onVisible);
  };
}

/** Sign-out: remove the notes and photos this device kept for offline use. */
export async function wipeLocalCopies() {
  localStorage.removeItem('bv.recent');
  await mirrorClear();
  try {
    if ('caches' in window) await caches.delete('bv-photos');
  } catch {
    /* no cache */
  }
}

export { on as onQueueChange };
