/** Everything the app asks the server for. */

import * as mirror from './mirror';

export type MediaKind = 'image' | 'audio' | 'video' | 'file';

export interface MediaRef {
  path: string;
  kind: MediaKind;
}

export interface NoteSummary {
  /** In search results: found by what it is about, not by the words typed. */
  meaning?: boolean;
  path: string;
  title: string;
  folder: string;
  tags: string[];
  created: number;
  updated: number;
  excerpt: string;
  media: MediaRef[];
  mediaCount: number;
  kinds: MediaKind[];
  tasksOpen: number;
  tasksDone: number;
  source: string | null;
  /** Kept at the top of lists. */
  pinned: boolean;
  /** 'saved' when the text of the linked web page is kept in the note, 'none' when it could not be fetched. */
  article: string | null;
  /** The websites this note has links from: "x", "youtube", …, or a host such as "delfi.lv". The one it was saved from comes first. */
  sites?: string[];
  /** The web page this note is about, when it is about one: the list shows that page's picture. */
  link?: string | null;
  snippet?: string;
}

/** A website the vault has links from. */
export interface Site {
  id: string;
  name: string;
  count: number;
}

export interface Task {
  line: number;
  text: string;
  done: boolean;
  /** When to send a notification: "2026-12-10 09:00" on the user's own clock. */
  remind: string | null;
  /** Set when the reminder comes round again. */
  repeat?: Repeat | null;
}

export type Repeat = 'day' | 'week' | 'month' | 'year';

export interface Template {
  path: string;
  title: string;
  excerpt: string;
}

export interface SharedNote {
  token: string;
  path: string;
  title: string;
  created: number;
}

export interface ReminderStatus {
  /** The server's public key, needed to switch notifications on in a browser. */
  key: string;
  timezone: string | null;
  upcoming: number;
  devices: { id: string; label: string; created: number; lastOk: number | null; endpoint: string }[];
}

export interface FileTextStatus {
  languages: string[];
  choices: { code: string; name: string }[];
  read: number;
  withText: number;
  photosWithText: number;
  failed: number;
  waiting: number;
  /** Speech to text for voice notes and videos. */
  speech: {
    on: boolean;
    language: string;
    choices: { code: string; name: string }[];
    /** False when this server cannot run it; null while that is still being checked. */
    available: boolean | null;
    modelReady: boolean;
    written: number;
    silent: number;
    failed: number;
    waiting: number;
    listening: { seconds: number } | null;
  };
}

export interface NoteFull extends NoteSummary {
  content: string;
  backlinks: { path: string; title: string; excerpt: string }[];
  /** True when this came from the copy kept on the device, not from the server. */
  offline?: boolean;
  /** True while a public link to this note exists. */
  shared?: boolean;
  /** Set while an AI agent's change to this note waits for the owner to look at it. */
  changedBy?: { by: string; at: number; version: string };
}

/** A device that may sign in with Face ID, a fingerprint or its screen lock. */
export interface Passkey {
  id: string;
  label: string;
  /** Kept in the owner's iCloud or Google account, so their other devices can use it too. */
  synced: boolean;
  created: number;
  lastUsed: number | null;
}

/** A device that is signed in now. */
export interface SignedIn {
  id: string;
  device: string;
  how: 'password' | 'passkey';
  created: number;
  seen: number;
  current: boolean;
}

/** Where search by meaning stands on the server. */
export interface MeaningStatus {
  available: boolean;
  modelReady: boolean;
  total: number;
  read: number;
  reading: boolean;
  failed: string | null;
}

/** The note as it read until `at`, when `by` (an AI agent's name, or null for the owner) changed it. */
export interface NoteVersion {
  id: string;
  at: number;
  by: string | null;
  chars: number;
  /** Words typed on a device that were never saved: put aside when the other device's text was chosen. */
  draft?: boolean;
}

/** The copies the server makes of the whole vault every night. */
export interface Copies {
  on: boolean;
  last: { name: string; at: number; files: number; bytes: number; fresh: number; seconds: number } | null;
  error: { at: number; message: string } | null;
  /** Room the kept copies take together. */
  bytes: number;
  /** Their dates, newest first ("2026-12-11"). */
  copies: string[];
  place: string | null;
  running: boolean;
}

export interface TrashItem {
  id: string;
  title: string;
  folder: string;
  deleted: number;
  daysLeft: number;
  excerpt: string;
}

export interface Attachment {
  path: string;
  kind: MediaKind;
  size: number;
  name: string;
}

export interface TaskGroup {
  path: string;
  title: string;
  updated: number;
  tasks: Task[];
}

export interface GraphData {
  nodes: { id: string; title: string; folder?: string; tags: string[]; excerpt?: string; links: number }[];
  edges: { source: string; target: string }[];
  /** Notes alike in meaning that do not link to each other. */
  alike?: { source: string; target: string; score: number }[];
}

/** What an import brought: new notes and files, ones already here, and ones that got a new name beside one. */
export interface ImportResult {
  notes: number;
  files: number;
  same: number;
  renamed: number;
}

export class ApiError extends Error {
  status: number;
  data: any;
  constructor(message: string, status: number, data: any = null) {
    super(message);
    this.status = status;
    this.data = data;
  }
  /** True when the request never reached the server. */
  get offline() {
    return this.status === 0;
  }
}

type Listener = () => void;
const listeners: Record<string, Set<Listener>> = {};

/** Tiny event hub: 'changed' after anything is saved, 'signed-out' when the session ends. */
export function on(event: string, fn: Listener) {
  (listeners[event] ||= new Set()).add(fn);
  return () => {
    listeners[event].delete(fn);
  };
}
export function emit(event: string) {
  listeners[event]?.forEach((fn) => fn());
}

/** An AI agent that may read the vault (and write to it, if allowed): a connector or an agent key. */
export interface Agent {
  id: string;
  label: string;
  via: 'key' | 'connector';
  write: boolean;
  back: string | null;
  created: number;
  lastUsed: number | null;
  /** When it stops working unless it is used again (a key) or comes back for a new key (a connector). */
  expires: number | null;
}

async function request<T>(method: string, url: string, body?: unknown, init: RequestInit = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      credentials: 'same-origin',
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      ...init,
    });
  } catch {
    throw new ApiError('No internet connection.', 0);
  }
  let data: any = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok) {
    if (res.status === 401 && !url.includes('/api/login')) emit('signed-out');
    throw new ApiError(data?.error || 'Something went wrong. Please try again.', res.status, data);
  }
  return data as T;
}

const q = (params: Record<string, string | number | undefined | null>) => {
  const s = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') s.set(k, String(v));
  const text = s.toString();
  return text ? `?${text}` : '';
};

async function changed<T>(promise: Promise<T>): Promise<T> {
  const result = await promise;
  emit('changed');
  return result;
}

/**
 * Ask the server; if it cannot be reached, answer from the copy of the notes
 * kept on this device. With a copy available the wait is capped, so a weak
 * signal does not leave the screen stuck on "Loading".
 */
async function readThrough<T>(online: (init: RequestInit) => Promise<T>, offline: () => Promise<T | undefined>): Promise<T> {
  const init: RequestInit = mirror.hasMirror() && typeof AbortSignal !== 'undefined' && 'timeout' in AbortSignal ? { signal: AbortSignal.timeout(8000) } : {};
  try {
    return await online(init);
  } catch (err) {
    if (!(err instanceof ApiError) || !err.offline) throw err;
    let local: T | undefined;
    try {
      local = await offline();
    } catch {
      local = undefined;
    }
    if (local === undefined) throw err;
    return local;
  }
}

const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

export const api = {
  session: () => request<{ setUp: boolean; signedIn: boolean; needsCode: boolean; passkey?: boolean; demo?: boolean }>('GET', '/api/session'),
  /** Signing in with Face ID, a fingerprint or the screen lock: the question for the device, then its answer. */
  passkeyQuestion: () => request<{ ticket: string; options: unknown }>('POST', '/api/login/passkey/options', {}),
  passkeyLogin: (ticket: string, response: unknown) => request('POST', '/api/login/passkey', { ticket, response }),
  passkeys: () => request<Passkey[]>('GET', '/api/passkeys'),
  passkeyAddQuestion: (password: string) => request<{ ticket: string; options: unknown }>('POST', '/api/passkeys/options', { password }),
  passkeyAdd: (ticket: string, response: unknown) => request<Passkey[]>('POST', '/api/passkeys', { ticket, response }),
  removePasskey: (id: string) => request<Passkey[]>('DELETE', `/api/passkeys/${encodeURIComponent(id)}`),
  /** The devices that are signed in; ending one signs that device out. */
  sessions: () => request<SignedIn[]>('GET', '/api/sessions'),
  endSession: (id: string) => request<SignedIn[]>('DELETE', `/api/sessions/${encodeURIComponent(id)}`),
  setup: (password: string, code: string) => request('POST', '/api/setup', { password, code }),
  login: (password: string) => request('POST', '/api/login', { password }),
  logout: () => request('POST', '/api/logout'),
  changePassword: (current: string, next: string) => request('POST', '/api/password', { current, next }),

  notes: (params: { folder?: string; tag?: string; type?: string; site?: string; pinned?: 1; pinnedFirst?: 1; limit?: number; offset?: number } = {}) =>
    readThrough(
      (init) => request<{ total: number; notes: NoteSummary[] }>('GET', `/api/notes${q(params)}`, undefined, init),
      () => mirror.offlineNotes(params),
    ),
  note: (path: string) =>
    readThrough(
      (init) => request<NoteFull>('GET', `/api/note${q({ path })}`, undefined, init),
      () => mirror.offlineNote(path),
    ),
  /** `replacing`: this text was chosen over one saved from another device, which the vault then keeps in History. */
  saveNote: async (body: { path: string; content?: string; tags?: string[]; baseUpdated?: number; replacing?: boolean }, keepalive = false) => {
    const saved = await changed(request<NoteSummary>('PUT', '/api/note', body, keepalive ? { keepalive: true } : {}));
    if (body.content !== undefined) mirror.mirrorPatch(saved, body.content);
    return saved;
  },
  /** The notes most like this one in what they are about. Empty without a connection. */
  similar: (path: string) => request<{ path: string; title: string; excerpt: string; folder: string }[]>('GET', `/api/note/similar${q({ path })}`).catch(() => []),
  meaning: () => request<MeaningStatus>('GET', '/api/meaning'),
  versions: (path: string) => request<NoteVersion[]>('GET', `/api/note/history${q({ path })}`),
  version: (path: string, id: string) => request<NoteVersion & { content: string }>('GET', `/api/note/version${q({ path, id })}`),
  restoreVersion: (path: string, id: string) => changed(request<NoteSummary>('POST', '/api/note/restore', { path, id })),
  /** Keep what an AI agent changed: the note stops pointing it out. */
  acceptChange: (path: string) => request<{ ok: boolean }>('POST', '/api/note/accept', { path }),
  /** Keep words typed here that were never saved in the note's history, before showing the other text. */
  keepDraft: (path: string, content: string) => request<{ kept: boolean; version?: string }>('POST', '/api/note/keep-draft', { path, content }),
  rename: (path: string, title: string) => changed(request<NoteSummary>('POST', '/api/note/rename', { path, title })),
  move: (path: string, folder: string) => changed(request<NoteSummary>('POST', '/api/note/move', { path, folder })),
  remove: (path: string) => changed(request<{ trashId: string }>('DELETE', `/api/note${q({ path })}`)),
  pin: (path: string, pinned: boolean) => changed(request<NoteSummary>('POST', '/api/note/pin', { path, pinned })),

  /** Fetch the web page a note links to and keep its text in the note. */
  saveArticle: (path: string) => changed(request<{ note: NoteSummary; saved: boolean; reason?: string }>('POST', '/api/article', { path })),
  setArticlesAuto: (auto: boolean) => request<{ auto: boolean }>('PUT', '/api/articles', { auto }),

  templates: () => request<Template[]>('GET', '/api/templates'),
  addStarterTemplates: () => changed(request<Template[]>('POST', '/api/templates/starters')),
  useTemplate: (path: string) => {
    const now = new Date();
    const time = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    return changed(request<NoteSummary>('POST', '/api/templates/use', { path, date: today(), time }));
  },
  saveAsTemplate: (path: string) => changed(request<NoteSummary>('POST', '/api/templates/save', { path })),

  share: (path: string) => request<{ token: string | null }>('GET', `/api/share${q({ path })}`),
  startSharing: (path: string) => request<{ token: string }>('POST', '/api/share', { path }),
  stopSharing: (path: string) => request<{ token: null }>('DELETE', `/api/share${q({ path })}`),
  shares: () => request<SharedNote[]>('GET', '/api/shares'),

  trash: () => request<TrashItem[]>('GET', '/api/trash'),
  restore: (trashId: string) => changed(request<NoteSummary>('POST', '/api/trash/restore', { trashId })),
  deleteForever: (trashId: string) => request<{ ok: true }>('DELETE', `/api/trash/${encodeURIComponent(trashId)}`),
  emptyTrash: () => request<{ removed: number }>('DELETE', '/api/trash'),

  /** `clientId`: the id this device gave the note, so a note sent twice (the first answer lost) is saved once. */
  capture: async (body: { text?: string; title?: string; url?: string; tags?: string[]; attachments?: string[]; folder?: string; source?: string; clientId?: string }) => {
    const result = await changed(request<{ ok: true; note: NoteSummary & { fetching?: boolean } }>('POST', '/api/capture', body));
    // The article behind a saved link arrives a little later: look again so its title and text show up.
    if (result.note.fetching) for (const wait of [6000, 15000, 30000]) window.setTimeout(() => emit('changed'), wait);
    return result;
  },

  titles: () =>
    readThrough(
      (init) => request<{ path: string; title: string }[]>('GET', '/api/titles', undefined, init),
      () => mirror.offlineTitles(),
    ),
  resolve: (title: string) =>
    readThrough(
      (init) => request<{ path: string | null }>('GET', `/api/resolve${q({ title })}`, undefined, init),
      () => mirror.offlineResolve(title),
    ),
  folders: () =>
    readThrough(
      (init) => request<{ name: string; count: number }[]>('GET', '/api/folders', undefined, init),
      () => mirror.offlineFolders(),
    ),
  createFolder: (name: string) => changed(request<{ name: string }>('POST', '/api/folders', { name })),
  deleteFolder: (name: string) => changed(request('DELETE', `/api/folders${q({ name })}`)),
  tags: () =>
    readThrough(
      (init) => request<{ name: string; count: number }[]>('GET', '/api/tags', undefined, init),
      () => mirror.offlineTags(),
    ),
  /** The websites the vault has links from, most links first. Empty without a connection. */
  sites: () => request<Site[]>('GET', '/api/sites').catch(() => [] as Site[]),
  search: (text: string) =>
    readThrough(
      (init) => request<NoteSummary[]>('GET', `/api/search${q({ q: text })}`, undefined, init),
      () => mirror.offlineSearch(text),
    ),
  tasks: () =>
    readThrough(
      (init) => request<TaskGroup[]>('GET', '/api/tasks', undefined, init),
      () => mirror.offlineTasks(),
    ),
  /** Tick or untick a task. A repeating one stays open: `repeated` is then the next time it will remind. */
  toggleTask: (path: string, line: number, done: boolean) => changed(request<NoteSummary & { repeated?: string }>('POST', '/api/tasks/toggle', { path, line, done })),
  /** Set (or with null, remove) the reminder on one task. `when` is "YYYY-MM-DD HH:mm" on this device's clock. */
  remind: (path: string, line: number, when: string | null, repeat: Repeat | null = null) =>
    changed(request<NoteSummary>('POST', '/api/tasks/remind', { path, line, when, repeat, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone })),
  /** Add a task with a reminder at the end of a note. */
  addTask: (path: string, text: string, when: string, repeat: Repeat | null = null) =>
    changed(request<NoteSummary>('POST', '/api/tasks/add', { path, text, when, repeat, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone })),

  reminders: () => request<ReminderStatus>('GET', '/api/reminders'),
  addReminderDevice: (subscription: PushSubscriptionJSON) =>
    request<ReminderStatus>('POST', '/api/reminders/device', { subscription, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone }),
  removeReminderDevice: (device: { endpoint?: string; id?: string }) => request<ReminderStatus>('DELETE', '/api/reminders/device', device),
  testReminder: () => request<{ delivered: number }>('POST', '/api/reminders/test'),

  fileText: () => request<FileTextStatus>('GET', '/api/filetext'),
  setFileTextLanguages: (languages: string[]) => request<FileTextStatus>('PUT', '/api/filetext', { languages }),
  retryFileText: () => request<FileTextStatus>('POST', '/api/filetext/retry'),
  setSpeech: (change: { on?: boolean; language?: string }) => request<FileTextStatus>('PUT', '/api/filetext/speech', change),
  /** The words read out of one saved file, or what is said in a recording. */
  fileWords: (path: string) =>
    request<{ state: 'text' | 'none' | 'failed' | 'waiting' | 'listening' | 'off'; text?: string; language?: string | null; seconds?: number }>('GET', `/api/filetext/file${q({ path })}`),
  graph: () =>
    readThrough(
      (init) => request<GraphData>('GET', '/api/graph', undefined, init),
      () => mirror.offlineGraph(),
    ),
  /** Open (and if needed create) a day's note. Offline it opens only if it already exists. */
  daily: async (date?: string) => {
    try {
      // The day is the one on this device's clock: the server's clock can still be on yesterday just after midnight.
      return await changed(request<NoteSummary>('POST', '/api/daily', { date: date || today() }));
    } catch (err) {
      if (!(err instanceof ApiError) || !err.offline) throw err;
      const local = await mirror.offlineDaily(date || today()).catch(() => undefined);
      if (!local) throw new ApiError('That day has no note yet. It can be started when you are back online.', 0);
      return local;
    }
  },
  stats: () => request<{ notes: number; files: number; bytes: number; version: string; articlesAuto: boolean }>('GET', '/api/stats'),

  syncIndex: () => request<{ notes: [string, string][] }>('GET', '/api/sync'),
  syncNotes: (paths: string[]) => request<{ notes: mirror.MirrorNote[] }>('POST', '/api/sync', { paths }),

  /** Capture keys: 'extension' is a browser connected with the extension, 'key' one made for a phone shortcut. */
  tokens: () => request<{ id: string; label: string; created: number; lastUsed: number | null }[]>('GET', '/api/tokens'),
  deleteToken: (id: string) => request('DELETE', `/api/tokens/${encodeURIComponent(id)}`),

  agents: () => request<Agent[]>('GET', '/api/agents'),
  createAgentKey: (label: string, write: boolean) => request<{ id: string; label: string; write: boolean; key: string }>('POST', '/api/agents', { label, write }),
  setAgentWrite: (id: string, write: boolean) => request<Agent>('PUT', `/api/agents/${encodeURIComponent(id)}`, { write }),
  removeAgent: (id: string) => request('DELETE', `/api/agents/${encodeURIComponent(id)}`),
  disconnectAllAgents: () => request<{ ok: true; removed: number }>('POST', '/api/agents/disconnect-all'),
  agentRequest: (r: string) => request<{ name: string; back: string; wantsWrite: boolean }>('GET', `/api/agents/request${q({ r })}`),
  answerAgent: (r: string, allow: boolean, write: boolean) => request<{ redirect: string }>('POST', '/api/agents/request', { r, allow, write }),

  /** Bring in a file sent with uploadForImport: a ZIP (Brain Vault, Obsidian) or a Markdown or text file. */
  importFile: (upload: string) => request<ImportResult>('POST', '/api/import', { upload }),
  /** Save what ChatGPT or Claude remembers about you as a note in the Memory folder. */
  saveAiMemory: (text: string, source: string) => request<{ note: NoteSummary }>('POST', '/api/memory/ai', { text, source }),

  copies: () => request<Copies>('GET', '/api/copies'),
  setCopies: (on: boolean) => request<Copies>('PUT', '/api/copies', { on }),
  copyNow: () => request<Copies>('POST', '/api/copies/now'),

};

/**
 * Web address of a saved file, from the path written in a note.
 * For photos, `size` asks for a lighter copy: "small" for lists, "large" inside a note.
 */
export function fileUrl(src: string, size?: 'small' | 'large'): string {
  if (/^(https?:|data:|blob:)/i.test(src)) return src;
  let clean = src.replace(/^\.?\/+/, '');
  try {
    clean = decodeURIComponent(clean);
  } catch {
    /* keep as is */
  }
  const url = `/files/${clean.split('/').map(encodeURIComponent).join('/')}`;
  return size ? `${url}?size=${size}` : url;
}

/** The small picture of the web page a note is about. */
export const linkPreviewUrl = (notePath: string) => `/api/link-preview?path=${encodeURIComponent(notePath)}`;

const IMAGE = /\.(jpe?g|png|gif|webp|avif|heic|heif|bmp|svg)$/i;
const AUDIO = /\.(mp3|m4a|m4b|m4r|aac|wav|ogg|oga|opus|weba|flac|caf|amr|aiff|aif|wma|mp2|3ga)$/i;
const VIDEO = /\.(mp4|m4v|mov|webm|mkv|avi|ogv|3gp|wmv|flv|ts)$/i;

export function kindOf(src: string): MediaKind {
  const clean = src.split(/[?#]/)[0];
  if (IMAGE.test(clean)) return 'image';
  if (AUDIO.test(clean)) return 'audio';
  if (VIDEO.test(clean)) return 'video';
  return /^https?:/i.test(src) ? 'image' : 'file';
}
