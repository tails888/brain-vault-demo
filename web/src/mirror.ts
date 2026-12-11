import { META, NOTES, batch, tx } from './db';
import type { GraphData, MediaKind, NoteFull, NoteSummary, Task, TaskGroup } from './api';

/**
 * A copy of every note's text, kept on this device so notes can be read
 * without a connection. The server stays the source of truth: this copy is
 * only read when the server cannot be reached.
 */

export interface MirrorNote extends NoteSummary {
  content: string;
  links: string[];
  tasks: Task[];
  /** Words read out of the note's photos and documents, so search finds them offline too. */
  fileText?: string;
  /** What the server calls this version of the note; a different value means "fetch it again". */
  stamp?: string;
}

/** Notes in this folder are layouts to start from: they stay out of lists, tasks and the graph. */
const isTemplate = (note: { path: string }) => note.path.startsWith('Templates/');

const INFO_KEY = 'bv.mirror';

export interface MirrorInfo {
  count: number;
  syncedAt: number;
}

/** How many notes are on this device and when they were last refreshed. */
export function mirrorInfo(): MirrorInfo | null {
  try {
    return JSON.parse(localStorage.getItem(INFO_KEY) || 'null');
  } catch {
    return null;
  }
}

export const hasMirror = () => Boolean(mirrorInfo()?.count);

let memory: MirrorNote[] | null = null;

async function all(): Promise<MirrorNote[]> {
  if (!memory) memory = (await tx<MirrorNote[]>(NOTES, 'readonly', (s) => s.getAll())) || [];
  return memory;
}

/** The list of what this device already has: path -> last changed. */
export async function mirrorIndex(): Promise<Record<string, string | number>> {
  try {
    const row = await tx<{ key: string; map: Record<string, string | number> } | undefined>(META, 'readonly', (s) => s.get('index'));
    return row?.map || {};
  } catch {
    return {};
  }
}

export async function mirrorWrite(put: MirrorNote[], remove: string[], index: Record<string, string | number>) {
  if (put.length || remove.length) {
    await batch(NOTES, (store) => {
      for (const note of put) store.put(note);
      for (const path of remove) store.delete(path);
    });
    memory = null;
  }
  await tx(META, 'readwrite', (s) => s.put({ key: 'index', map: index }));
  localStorage.setItem(INFO_KEY, JSON.stringify({ count: Object.keys(index).length, syncedAt: Date.now() } satisfies MirrorInfo));
}

/** Keep the copy of one note current right after it is saved from this device. */
export async function mirrorPatch(summary: NoteSummary, content: string) {
  try {
    const old = await tx<MirrorNote | undefined>(NOTES, 'readonly', (s) => s.get(summary.path));
    if (!old) return;
    await tx(NOTES, 'readwrite', (s) => s.put({ ...old, ...summary, content }));
    memory = null;
  } catch {
    /* the next refresh will catch up */
  }
}

/** Remove every copy from this device (on sign-out). */
export async function mirrorClear() {
  memory = null;
  localStorage.removeItem(INFO_KEY);
  try {
    await batch(NOTES, (store) => store.clear());
    await batch(META, (store) => store.clear());
  } catch {
    /* nothing stored */
  }
}

/* ---------- answering from the copy ---------- */

/** Same letter-folding the server uses: no accents, lower case. */
export const fold = (text: string) =>
  String(text ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase();

const normalizeTag = (tag: string) => tag.trim().replace(/^#+/, '').replace(/\s+/g, '-').toLowerCase();

function toSummary(note: MirrorNote): NoteSummary {
  const { content: _content, links: _links, tasks: _tasks, fileText: _fileText, stamp: _stamp, ...summary } = note;
  return { ...summary, pinned: Boolean(summary.pinned), article: summary.article ?? null };
}

const newestFirst = (a: NoteSummary, b: NoteSummary) => b.updated - a.updated;

export async function offlineNotes(params: { folder?: string; tag?: string; type?: string; site?: string; pinned?: 1; pinnedFirst?: 1; limit?: number; offset?: number }) {
  let list = await all();
  if (list.length === 0) return undefined;
  const { folder, tag, type, limit = 60, offset = 0 } = params;
  if (folder !== undefined && folder !== null && folder !== '') list = list.filter((n) => n.folder === folder || n.folder.startsWith(`${folder}/`));
  else list = list.filter((n) => !isTemplate(n));
  if (params.pinned) list = list.filter((n) => n.pinned);
  if (tag) {
    const t = normalizeTag(tag);
    list = list.filter((n) => n.tags.includes(t) || n.tags.some((x) => x.startsWith(`${t}/`)));
  }
  if (type === 'link') list = list.filter((n) => (params.site ? Boolean(n.sites?.includes(params.site)) : Boolean(n.sites?.length)));
  else if (type === 'text') list = list.filter((n) => n.mediaCount === 0);
  else if (type === 'media') list = list.filter((n) => n.mediaCount > 0);
  else if (type) list = list.filter((n) => n.kinds.includes(type as MediaKind));
  const sorted = [...list].sort(params.pinnedFirst ? (a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || newestFirst(a, b) : newestFirst);
  return { total: sorted.length, notes: sorted.slice(offset, offset + limit).map(toSummary) };
}

export async function offlineNote(path: string): Promise<NoteFull | undefined> {
  const list = await all();
  const note = list.find((n) => n.path === path);
  if (!note) return undefined;
  const key = fold(note.title);
  const backlinks = list
    .filter((n) => n.path !== path && n.links.some((l) => fold(l) === key))
    .sort(newestFirst)
    .map((n) => ({ path: n.path, title: n.title, excerpt: n.excerpt }));
  return { ...toSummary(note), content: note.content, backlinks, offline: true };
}

export async function offlineFolders() {
  const list = await all();
  if (list.length === 0) return undefined;
  const counts = new Map<string, number>([['Inbox', 0]]);
  for (const n of list) if (n.folder) counts.set(n.folder, (counts.get(n.folder) || 0) + 1);
  return [...counts].map(([name, count]) => ({ name, count })).sort((a, b) => (a.name === 'Inbox' ? -1 : b.name === 'Inbox' ? 1 : a.name.localeCompare(b.name)));
}

export async function offlineTags() {
  const list = await all();
  if (list.length === 0) return undefined;
  const counts = new Map<string, number>();
  for (const n of list) if (!isTemplate(n)) for (const tag of n.tags) counts.set(tag, (counts.get(tag) || 0) + 1);
  return [...counts].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

export async function offlineTitles() {
  const list = await all();
  if (list.length === 0) return undefined;
  return [...list].sort(newestFirst).map((n) => ({ path: n.path, title: n.title }));
}

export async function offlineResolve(title: string) {
  const list = await all();
  if (list.length === 0) return undefined;
  const key = fold(title.trim());
  const found = list.filter((n) => fold(n.title) === key).sort((a, b) => a.path.length - b.path.length)[0];
  return { path: found ? found.path : null };
}

export async function offlineSearch(query: string): Promise<NoteSummary[] | undefined> {
  const list = await all();
  if (list.length === 0) return undefined;
  const terms = fold(query).split(/\s+/).filter(Boolean);
  if (terms.length === 0) return [];
  const cut = (text: string, at: number) => {
    const start = Math.max(0, at - 60);
    const end = Math.min(text.length, at + 120);
    return `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`;
  };
  const hits: { note: MirrorNote; score: number; text: string; at: number; files: string; fileAt: number }[] = [];
  for (const note of list) {
    const title = fold(note.title);
    const tags = fold(note.tags.join(' '));
    const text = note.content.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ').replace(/\s+/g, ' ');
    const body = fold(text);
    const files = (note.fileText || '').replace(/\s+/g, ' ');
    const inFiles = fold(files);
    let score = 0;
    let at = -1;
    let fileAt = -1;
    let every = true;
    for (const term of terms) {
      const inTitle = title.includes(term);
      const inTags = tags.includes(term);
      const i = body.indexOf(term);
      const f = inFiles.indexOf(term);
      if (!inTitle && !inTags && i < 0 && f < 0) {
        every = false;
        break;
      }
      score += (inTitle ? 3 : 0) + (inTags ? 2 : 0) + (i >= 0 ? 1 : 0) + (f >= 0 ? 0.5 : 0);
      if (i >= 0 && (at < 0 || i < at)) at = i;
      if (f >= 0 && (fileAt < 0 || f < fileAt)) fileAt = f;
    }
    if (every) hits.push({ note, score, text, at, files, fileAt });
  }
  hits.sort((a, b) => b.score - a.score || b.note.updated - a.note.updated);
  return hits.slice(0, 40).map(({ note, text, at, files, fileAt }) => {
    let snippet = note.excerpt.slice(0, 160);
    if (at >= 0) snippet = cut(text, at);
    else if (fileAt >= 0) snippet = `${note.kinds.includes('image') ? 'In a photo' : 'In a file'}: ${cut(files, fileAt)}`;
    return { ...toSummary(note), snippet };
  });
}

export async function offlineTasks(): Promise<TaskGroup[] | undefined> {
  const list = await all();
  if (list.length === 0) return undefined;
  return [...list]
    .sort(newestFirst)
    .filter((n) => n.tasks.length > 0 && !isTemplate(n))
    .map((n) => ({ path: n.path, title: n.title, updated: n.updated, tasks: n.tasks.map((t) => ({ ...t, remind: t.remind ?? null })) }));
}

export async function offlineGraph(): Promise<GraphData | undefined> {
  const list = (await all()).filter((n) => !isTemplate(n));
  if (list.length === 0) return undefined;
  const byTitle = new Map<string, string>();
  for (const n of list) {
    const key = fold(n.title);
    const current = byTitle.get(key);
    if (!current || n.path.length < current.length) byTitle.set(key, n.path);
  }
  const nodes = list.map((n) => ({ id: n.path, title: n.title, folder: n.folder, tags: n.tags, excerpt: n.excerpt?.slice(0, 160), links: 0 }));
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const edges: GraphData['edges'] = [];
  const seen = new Set<string>();
  for (const n of list) {
    for (const link of n.links) {
      const target = byTitle.get(fold(link));
      if (!target || target === n.path) continue;
      const key = n.path < target ? `${n.path}\n${target}` : `${target}\n${n.path}`;
      if (seen.has(key)) continue;
      seen.add(key);
      edges.push({ source: n.path, target });
      byId.get(n.path)!.links += 1;
      byId.get(target)!.links += 1;
    }
  }
  return { nodes, edges };
}

/** A daily note can be opened offline only if it already exists. */
export async function offlineDaily(date: string): Promise<NoteSummary | undefined> {
  const list = await all();
  const note = list.find((n) => n.path === `Daily/${date}.md`);
  return note ? toSummary(note) : undefined;
}
