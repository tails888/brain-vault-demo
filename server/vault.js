import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import matter from 'gray-matter';
import MiniSearch from 'minisearch';
import { ATTACHMENTS, DAILY, INBOX, SYSTEM_DIR, TEMPLATES, TRASH_DAYS, TRASH_DIR, VAULT_DIR } from './config.js';
import { siteForWord, siteName, sitesIn } from './sites.js';
import * as history from './history.js';
import { REPEATS } from './when.js';
import {
  HttpError,
  bad,
  ensureDir,
  exists,
  fold,
  friendlyDateTime,
  localDate,
  mediaKind,
  notFound,
  randomId,
  resolveInside,
  safeTitle,
  toPosix,
  walk,
  writeFileAtomic,
} from './util.js';

/**
 * The vault is just a folder of Markdown files. Everything below is an
 * in-memory index built from those files; deleting the index loses nothing.
 */

/** @type {Map<string, any>} vault-relative path -> note record */
const notes = new Map();
let folders = new Set([INBOX]);
let mini = newSearchIndex();
let scanned = false;
let lastScan = 0;
let stampSeen = -1;
let scanning = null;

const STAMP_FILE = path.join(SYSTEM_DIR, 'stamp');
const RESCAN_EVERY_MS = 5 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Text found inside saved photos and documents, supplied by filetext.js. */
let fileText = () => '';
export function setFileTextSource(fn) {
  fileText = fn;
}

/** Notes that were renamed or moved a moment ago: old path -> new path, so an open screen can follow. */
const moved = new Map();
const MOVED_FOR_MS = 15 * 60 * 1000;

function newSearchIndex() {
  return new MiniSearch({
    idField: 'path',
    fields: ['title', 'body', 'tags', 'files', 'sites'],
    storeFields: [],
    processTerm: (term) => fold(term) || null,
    searchOptions: { prefix: true, fuzzy: 0.2, boost: { title: 3, tags: 2, sites: 2 }, combineWith: 'AND' },
  });
}

/* ---------- parsing ---------- */

/** Split a file into its front matter and Markdown body. */
export function splitFile(raw) {
  try {
    const parsed = matter(raw, {});
    return { data: parsed.data && typeof parsed.data === 'object' ? parsed.data : {}, body: parsed.content };
  } catch {
    return { data: {}, body: raw };
  }
}

export function joinFile(data, body) {
  const clean = {};
  for (const [key, value] of Object.entries(data || {})) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value) && value.length === 0) continue;
    clean[key] = value;
  }
  const text = body.endsWith('\n') ? body : `${body}\n`;
  return Object.keys(clean).length ? matter.stringify(text, clean) : text;
}

export function normalizeTag(tag) {
  return String(tag ?? '')
    .trim()
    .replace(/^#+/, '')
    .replace(/\s+/g, '-')
    .replace(/[^\p{L}\p{N}_/-]/gu, '')
    .toLowerCase()
    .slice(0, 50);
}

function tagsFromData(value) {
  if (!value) return [];
  const list = Array.isArray(value) ? value : String(value).split(/[,\s]+/);
  return list.map(normalizeTag).filter(Boolean);
}

/** Lines of the body with code blocks marked, so we never read tags or tasks out of code. */
function scanLines(body) {
  const out = [];
  let fence = null;
  const lines = body.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = /^\s*(```+|~~~+)/.exec(line);
    if (m) {
      if (!fence) fence = m[1][0];
      else if (m[1][0] === fence) fence = null;
      out.push({ i, line, code: true });
      continue;
    }
    out.push({ i, line, code: Boolean(fence) });
  }
  return out;
}

const WIKILINK = /(!?)\[\[([^\]|#\n]+)(?:#[^\]|\n]*)?(?:\|[^\]\n]*)?\]\]/g;
const MD_EMBED = /!\[[^\]\n]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g;
const INLINE_TAG = /(^|[\s(])#([\p{L}\p{N}_][\p{L}\p{N}_/-]*)/gu;
const TASK = /^(\s*)([-*+]|\d+[.)])\s+\[( |x|X)\]\s+(.*)$/;
/** A reminder written on a task, the way Obsidian's reminder tools write it: ⏰ 2026-12-10 09:00 */
const REMIND = /\s*⏰\s*(\d{4}-\d{2}-\d{2})(?:[ T]+(\d{1,2}):(\d{2}))?/u;
const REMIND_ALL = new RegExp(REMIND.source, 'gu');
/** A reminder that comes round again, the way Obsidian's task tools write it: 🔁 every week */
const REPEAT = /\s*🔁\s*every\s+(day|week|month|year)\b/iu;
const REPEAT_ALL = new RegExp(REPEAT.source, 'giu');

/** Split a task's text into the words and the reminder, if it has one. */
export function parseReminder(text) {
  const again = REPEAT.exec(text);
  if (again) text = text.replace(REPEAT, ' ');
  const m = REMIND.exec(text);
  if (!m) return { text: text.replace(/\s+/g, ' ').trim(), remind: null, repeat: null };
  const hour = m[2] === undefined ? 9 : Math.min(23, Number(m[2]));
  const minute = m[3] === undefined ? 0 : Math.min(59, Number(m[3]));
  const remind = `${m[1]} ${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
  return { text: text.replace(REMIND, ' ').replace(/\s+/g, ' ').trim(), remind, repeat: again ? again[1].toLowerCase() : null };
}

const isTemplatePath = (rel) => rel.startsWith(`${TEMPLATES}/`);

function decodePath(src) {
  try {
    return decodeURIComponent(src);
  } catch {
    return src;
  }
}

function makeExcerpt(body) {
  return body
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/!\[\[[^\]]*\]\]/g, ' ')
    .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2')
    .replace(/\[\[([^\]]+)\]\]/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s*([-*_])\1{2,}\s*$/gm, ' ') // dividing lines
    .replace(REMIND_ALL, '') // reminder times belong to the Tasks screen
    .replace(REPEAT_ALL, '')
    .replace(/^\s*[-*+]\s+\[[ xX]\]\s+/gm, '')
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+[.)])\s+/gm, '')
    .replace(/\\([\\`*_{}[\]()#+\-.!~|>])/g, '$1')
    .replace(/(https?:\/\/\S+)|[*_~`]+/g, (all, link) => link || '') // emphasis marks go, web addresses stay whole
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);
}

function buildRecord(rel, raw, stat) {
  const { data, body } = splitFile(raw);
  const title = path.basename(rel, '.md');
  const folder = toPosix(path.dirname(rel));
  const tags = new Set(tagsFromData(data.tags));
  const links = new Set();
  const media = [];
  const tasks = [];

  for (const { i, line, code } of scanLines(body)) {
    if (code) continue;
    const plain = line.replace(/`[^`\n]*`/g, ' ');

    const task = TASK.exec(plain);
    if (task && task[4].trim()) tasks.push({ line: i, ...parseReminder(task[4]), done: task[3] !== ' ' });

    for (const m of plain.matchAll(WIKILINK)) {
      const target = m[2].trim();
      if (m[1] === '!') {
        if (path.extname(target)) media.push({ path: target.includes('/') ? target : `${ATTACHMENTS}/${target}`, kind: mediaKind(target) });
      } else if (target) {
        links.add(target);
      }
    }
    for (const m of plain.matchAll(MD_EMBED)) {
      const src = decodePath(m[1]);
      if (/^[a-z][a-z0-9+.-]*:/i.test(src)) continue; // external image
      media.push({ path: src.replace(/^\.?\//, ''), kind: mediaKind(src) });
    }
    for (const m of plain.replace(WIKILINK, ' ').replace(/\]\([^)]*\)/g, ' ').matchAll(INLINE_TAG)) {
      if (/^\d+$/.test(m[2])) continue;
      const tag = normalizeTag(m[2]);
      if (tag) tags.add(tag);
    }
  }

  let created = stat.birthtimeMs || stat.mtimeMs;
  if (data.created) {
    const t = data.created instanceof Date ? data.created.getTime() : Date.parse(String(data.created));
    if (Number.isFinite(t)) created = t;
  }

  const source = typeof data.source === 'string' ? data.source : null;
  // The web page this note is about: the one it was saved from, or the link a short note is little more than.
  let link = source && /^https?:\/\//i.test(source) ? source : null;
  if (!link && body.length <= 400) link = /https?:\/\/[^\s<>"'`)\]]+/i.exec(body)?.[0].replace(/[.,;:!?]+$/, '') || null;

  return {
    path: rel,
    title,
    folder: folder === '.' ? '' : folder,
    tags: [...tags],
    links: [...links],
    // Links inside the kept copy of a web article are that article's, not the owner's: only the note's own part counts.
    sites: sitesIn(source, data.article === 'saved' ? body.split(/\n---\n+## /)[0] : body),
    link,
    media,
    tasks,
    created,
    updated: stat.mtimeMs,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    excerpt: makeExcerpt(body),
    body,
    source,
    pinned: data.pinned === true,
    article: typeof data.article === 'string' ? data.article : null,
    fileText: '',
  };
}

function indexRecord(record) {
  record.fileText = record.media
    .map((m) => fileText(m.path))
    .filter(Boolean)
    .join('\n\n');
  const sites = record.sites.map((id) => `${id} ${siteName(id)}`).join(' ');
  const doc = { path: record.path, title: record.title, body: record.body, tags: record.tags.join(' '), files: record.fileText, sites };
  if (mini.has(record.path)) mini.discard(record.path);
  mini.add(doc);
  notes.set(record.path, record);
}

function dropRecord(rel) {
  if (mini.has(rel)) mini.discard(rel);
  notes.delete(rel);
}

/** What the app shows in lists (no body). */
export function summary(record) {
  const kinds = new Set(record.media.map((m) => m.kind));
  return {
    path: record.path,
    title: record.title,
    folder: record.folder,
    tags: record.tags,
    created: record.created,
    updated: record.updated,
    excerpt: record.excerpt,
    media: record.media.slice(0, 4),
    mediaCount: record.media.length,
    kinds: [...kinds],
    tasksOpen: record.tasks.filter((t) => !t.done).length,
    tasksDone: record.tasks.filter((t) => t.done).length,
    source: record.source,
    pinned: record.pinned,
    article: record.article,
    sites: record.sites,
    link: record.link,
  };
}

/* ---------- scanning ---------- */

function readStamp() {
  try {
    return fs.statSync(STAMP_FILE).mtimeMs;
  } catch {
    return 0;
  }
}

const watchers = [];
/** Call `fn` whenever notes change (anything that needs to keep up with the vault). */
export function onChange(fn) {
  watchers.push(fn);
}

async function touchStamp() {
  await writeFileAtomic(STAMP_FILE, String(Date.now()));
  stampSeen = readStamp();
  for (const fn of watchers) {
    try {
      fn();
    } catch {
      /* a watcher's trouble is its own */
    }
  }
}

const isNoteFile = (rel) => rel.toLowerCase().endsWith('.md');
const skipInVault = (rel) => rel === ATTACHMENTS || rel.startsWith(`${ATTACHMENTS}/`);

async function rescan() {
  await ensureDir(path.join(VAULT_DIR, INBOX));
  await ensureDir(path.join(VAULT_DIR, ATTACHMENTS));
  const stamp = readStamp();
  const seen = new Set();
  const dirs = new Set([INBOX]);

  const files = await walk(VAULT_DIR, {
    skip: (rel, entry) => {
      if (skipInVault(rel)) return true;
      if (entry.isDirectory()) dirs.add(rel);
      return false;
    },
  });

  for (const { abs, rel } of files) {
    if (!isNoteFile(rel)) continue;
    seen.add(rel);
    let stat;
    try {
      stat = await fsp.stat(abs);
    } catch {
      continue;
    }
    const cached = notes.get(rel);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      // The note itself is unchanged, but text may since have been read out of its photos or files.
      if (cached.media.length && cached.media.map((m) => fileText(m.path)).filter(Boolean).join('\n\n') !== cached.fileText) indexRecord(cached);
      continue;
    }
    try {
      indexRecord(buildRecord(rel, await fsp.readFile(abs, 'utf8'), stat));
    } catch (err) {
      console.error('Could not read note', rel, err.message);
    }
  }
  for (const rel of [...notes.keys()]) if (!seen.has(rel)) dropRecord(rel);

  folders = dirs;
  scanned = true;
  lastScan = Date.now();
  stampSeen = stamp;
}

/** Make sure the index matches the files on disk (cheap when nothing changed). */
export async function ensureFresh() {
  if (scanned && readStamp() === stampSeen && Date.now() - lastScan < RESCAN_EVERY_MS) return;
  if (!scanning) scanning = rescan().finally(() => (scanning = null));
  await scanning;
}

/** Many files were written straight into the vault (an import): read them all in now. */
export async function reload() {
  await touchStamp(); // other copies of the app look again too
  lastScan = 0;
  await ensureFresh();
}

async function reindexFile(rel) {
  const abs = resolveInside(VAULT_DIR, rel);
  const stat = await fsp.stat(abs);
  const record = buildRecord(rel, await fsp.readFile(abs, 'utf8'), stat);
  indexRecord(record);
  claimed.delete(rel.toLowerCase()); // written and known now: the name no longer needs holding
  return record;
}

/* ---------- reading ---------- */

function mustGet(rel) {
  const record = notes.get(rel);
  if (record) return record;
  let to = rel;
  for (let hop = 0; hop < 6; hop++) {
    const next = moved.get(to);
    if (!next || Date.now() - next.at > MOVED_FOR_MS) break;
    to = next.to;
  }
  throw new HttpError(404, 'That note could not be found. It may have been moved or deleted.', to !== rel && notes.has(to) ? { movedTo: to } : undefined);
}

function titleMap() {
  const map = new Map();
  for (const record of notes.values()) {
    const key = fold(record.title);
    const current = map.get(key);
    if (!current || record.path.length < current.length) map.set(key, record.path);
  }
  return map;
}

export async function listNotes({ folder, tag, type, site, pinned, pinnedFirst, limit = 60, offset = 0 } = {}) {
  await ensureFresh();
  let list = [...notes.values()];
  if (folder !== undefined && folder !== null) list = list.filter((n) => n.folder === folder || n.folder.startsWith(`${folder}/`));
  else list = list.filter((n) => !isTemplatePath(n.path)); // templates show only inside their own folder
  if (pinned) list = list.filter((n) => n.pinned);
  if (tag) {
    const t = normalizeTag(tag);
    list = list.filter((n) => n.tags.includes(t) || n.tags.some((x) => x.startsWith(`${t}/`)));
  }
  if (type === 'link') list = list.filter((n) => (site ? n.sites.includes(site) : n.sites.length > 0));
  else if (type === 'text') list = list.filter((n) => n.media.length === 0);
  else if (type === 'media') list = list.filter((n) => n.media.length > 0);
  else if (type) list = list.filter((n) => n.media.some((m) => m.kind === type));
  list.sort((a, b) => (pinnedFirst ? Number(b.pinned) - Number(a.pinned) : 0) || b.updated - a.updated);
  const total = list.length;
  return { total, notes: list.slice(offset, offset + limit).map(summary) };
}

/** Every note with its words, newest first, templates left out (for the "memory for AI" download). */
export async function everyNote() {
  await ensureFresh();
  return [...notes.values()]
    .filter((n) => !isTemplatePath(n.path))
    .sort((a, b) => b.updated - a.updated)
    .map(({ path: rel, title, folder, tags, created, updated, body, source, fileText }) => ({ path: rel, title, folder, tags, created, updated, body, source, fileText }));
}

/** Which notes show each saved file: "attachments/…" → [{ path, title }]. */
export async function fileUsers() {
  await ensureFresh();
  const users = new Map();
  for (const note of notes.values()) {
    for (const m of note.media || []) {
      if (!m.path.startsWith(`${ATTACHMENTS}/`)) continue;
      const list = users.get(m.path) || [];
      if (!list.some((u) => u.path === note.path)) list.push({ path: note.path, title: note.title });
      users.set(m.path, list);
    }
  }
  return users;
}

/** The path of every note (an import must not write over any of them). */
export async function notePaths() {
  await ensureFresh();
  return [...notes.keys()];
}

export async function getNote(rel) {
  await ensureFresh();
  const record = mustGet(rel);
  const key = fold(record.title);
  const backlinks = [...notes.values()]
    .filter((n) => n.path !== record.path && n.links.some((l) => fold(l) === key))
    .sort((a, b) => b.updated - a.updated)
    .map((n) => ({ path: n.path, title: n.title, excerpt: n.excerpt }));
  const changedBy = history.changeBy(rel);
  return { ...summary(record), content: record.body.replace(/^\n+/, ''), backlinks, ...(changedBy ? { changedBy } : {}) };
}

/* ---------- earlier versions of a note ---------- */

/** The list rows for these paths, in this order; paths with no note are left out. */
export async function summariesOf(paths) {
  await ensureFresh();
  return paths.map((rel) => notes.get(rel)).filter((record) => record && !isTemplatePath(record.path)).map(summary);
}

export async function listVersions(rel) {
  await ensureFresh();
  mustGet(rel);
  return history.list(rel);
}

/** One earlier version, as the note's text without its front matter. */
export async function getVersion(rel, id) {
  await ensureFresh();
  mustGet(rel);
  const version = await history.read(rel, id);
  return { id: version.id, at: version.at, by: version.by, content: splitFile(version.text).body.replace(/^\n+/, '') };
}

/** Put an earlier version back. What the note says now is kept as a version first, so this can be undone too. */
export function restoreVersion(rel, id) {
  return inTurn(rel, async () => {
    await ensureFresh();
    mustGet(rel);
    const version = await history.read(rel, id);
    const abs = resolveInside(VAULT_DIR, rel);
    const raw = await fsp.readFile(abs, 'utf8');
    const old = splitFile(version.text);
    const now = splitFile(raw);
    // The text and tags go back; where the note is pinned or shared from stays as it is today.
    const data = { ...now.data };
    if (old.data.tags) data.tags = old.data.tags;
    else delete data.tags;
    const next = joinFile(data, old.body);
    await history.keep(rel, raw, next, { always: true });
    await history.accept(rel);
    await writeFileAtomic(abs, next);
    const record = await reindexFile(rel);
    await touchStamp();
    return summary(record);
  });
}

/**
 * Words typed on a device that were never saved, because the note changed elsewhere meanwhile and the owner
 * chose that other text. They are kept as a version in the note's history, so they can still be put back.
 */
export function keepDraft(rel, content) {
  return inTurn(rel, async () => {
    await ensureFresh();
    mustGet(rel);
    const raw = await fsp.readFile(resolveInside(VAULT_DIR, rel), 'utf8');
    const { data, body } = splitFile(raw);
    const text = String(content ?? '').replace(/\r\n/g, '\n');
    if (text.trim() === body.trim()) return { kept: false };
    const version = await history.keepCopy(rel, joinFile(data, text), { draft: true });
    return { kept: true, version };
  });
}

/** The owner keeps what an agent changed: stop pointing it out. */
export async function acceptChange(rel) {
  await history.accept(rel);
}

export async function listTitles() {
  await ensureFresh();
  return [...notes.values()].sort((a, b) => b.updated - a.updated).map((n) => ({ path: n.path, title: n.title }));
}

/** Find the note a [[link]] points at. */
export async function resolveTitle(title) {
  await ensureFresh();
  return titleMap().get(fold(String(title).trim())) || null;
}

export async function listFolders() {
  await ensureFresh();
  const counts = new Map([...folders].map((f) => [f, 0]));
  for (const n of notes.values()) if (n.folder) counts.set(n.folder, (counts.get(n.folder) || 0) + 1);
  return [...counts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => (a.name === INBOX ? -1 : b.name === INBOX ? 1 : a.name.localeCompare(b.name)));
}

export async function listTags() {
  await ensureFresh();
  const counts = new Map();
  for (const n of notes.values()) {
    if (isTemplatePath(n.path)) continue; // a template's tags are for the notes made from it
    for (const t of n.tags) counts.set(t, (counts.get(t) || 0) + 1);
  }
  return [...counts.entries()].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

/** The websites the vault has links from, most links first: [{ id, name, count }]. */
export async function listSites() {
  await ensureFresh();
  const counts = new Map();
  for (const n of notes.values()) {
    if (isTemplatePath(n.path)) continue;
    for (const id of n.sites) counts.set(id, (counts.get(id) || 0) + 1);
  }
  return [...counts.entries()].map(([id, count]) => ({ id, name: siteName(id), count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

/**
 * Notes for the words typed in the search bar. A word that names a website the vault has links from
 * ("x", "youtube", "insta", "delfi.lv") finds the notes with links from there first, newest first;
 * the other words narrow them down. Notes that merely mention the words follow.
 */
export async function search(query, limit = 40) {
  await ensureFresh();
  const q = String(query ?? '').trim();
  if (!q) return [];
  const words = q.split(/\s+/).filter(Boolean);
  const terms = fold(q).split(/\s+/).filter(Boolean);
  const out = [];
  const seen = new Set();
  const add = (record, more = {}) => {
    if (!record || seen.has(record.path) || out.length >= limit) return;
    seen.add(record.path);
    out.push({ ...summary(record), snippet: makeSnippet(record, terms), ...more });
  };

  const present = new Set();
  for (const n of notes.values()) for (const id of n.sites) present.add(id);
  const named = words.map((word) => siteForWord(word, present));
  const sites = [...new Set(named.filter(Boolean).map((s) => s.id))];
  if (sites.length > 0) {
    const rest = words.filter((_, i) => !named[i]).join(' ');
    const from = [...notes.values()].filter((n) => !isTemplatePath(n.path) && sites.every((id) => n.sites.includes(id)));
    const allowed = new Set(from.map((n) => n.path));
    const picked = rest ? mini.search(rest, { filter: (hit) => allowed.has(hit.id) }).map((hit) => notes.get(hit.id)) : from.sort((a, b) => b.updated - a.updated);
    for (const record of picked) add(record, { site: sites[0] });
  }

  // A lone "x" or "yt" only ever means the website: looking for the letters would bring up every note.
  const onlySites = named.every((s) => s?.exact);
  if (!onlySites || out.length === 0) {
    let hits = mini.search(q);
    if (hits.length === 0 && out.length === 0) hits = mini.search(q, { combineWith: 'OR' });
    for (const hit of hits) add(notes.get(hit.id));
  }
  return out;
}

/**
 * Search across several related queries / synonyms at once (for AI agents searching by meaning).
 * Notes matching more concepts rank higher; optionally narrowed to a folder or tag.
 */
export async function searchMulti(queries, { folder, tag, limit = 25 } = {}) {
  await ensureFresh();
  const list = [...new Set((Array.isArray(queries) ? queries : [queries]).map((q) => String(q ?? '').trim()).filter(Boolean))].slice(0, 10);
  if (list.length === 0) return [];
  const normTag = tag ? normalizeTag(tag) : null;
  const matchesFilter = (record) => {
    if (!record) return false;
    if (folder && record.folder !== folder && !record.folder.startsWith(`${folder}/`)) return false;
    if (normTag && !record.tags.includes(normTag) && !record.tags.some((x) => x.startsWith(`${normTag}/`))) return false;
    return true;
  };
  const scores = new Map(); // path -> { score, matched: Set<string>, terms: string[] }
  for (const q of list) {
    let hits = mini.search(q);
    if (hits.length === 0) hits = mini.search(q, { combineWith: 'OR' });
    const terms = fold(q).split(/\s+/).filter(Boolean);
    for (const hit of hits.slice(0, 60)) {
      const record = notes.get(hit.id);
      if (!matchesFilter(record)) continue;
      const entry = scores.get(hit.id) || { score: 0, matched: new Set(), terms: [] };
      entry.score += hit.score;
      entry.matched.add(q);
      entry.terms.push(...terms);
      scores.set(hit.id, entry);
    }
  }
  return [...scores.entries()]
    .sort((a, b) => b[1].matched.size - a[1].matched.size || b[1].score - a[1].score)
    .slice(0, limit)
    .map(([id, info]) => {
      const record = notes.get(id);
      return { ...summary(record), matchedQueries: [...info.matched], snippet: makeSnippet(record, [...new Set(info.terms)]) };
    });
}

/**
 * Compact semantic catalog of the vault (titles, folders, tags, short excerpts, links, media kinds)
 * so an AI agent can find notes purely by meaning or triage Inbox in one lightweight call.
 */
export async function vaultCatalog({ folder, includeTemplates = false, limit = 500, offset = 0 } = {}) {
  await ensureFresh();
  let list = [...notes.values()];
  if (folder !== undefined && folder !== null && folder !== '') list = list.filter((n) => n.folder === folder || n.folder.startsWith(`${folder}/`));
  else if (!includeTemplates) list = list.filter((n) => !isTemplatePath(n.path));
  list.sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updated - a.updated);
  const total = list.length;
  const page = list.slice(offset, offset + limit).map((n) => {
    const kinds = [...new Set(n.media.map((m) => m.kind))];
    const open = n.tasks.filter((t) => !t.done).length;
    return {
      path: n.path,
      title: n.title,
      folder: n.folder,
      tags: n.tags,
      updated: new Date(n.updated).toISOString(),
      ...(n.pinned ? { pinned: true } : {}),
      ...(n.excerpt ? { excerpt: n.excerpt.slice(0, 180) } : {}),
      ...(n.links.length ? { links: n.links.slice(0, 15) } : {}),
      ...(open ? { openTasks: open } : {}),
      ...(kinds.length ? { mediaKinds: kinds } : {}),
      ...(n.fileText ? { hasFileText: true } : {}),
      ...(n.source ? { source: n.source } : {}),
    };
  });
  const [folderList, tagList] = await Promise.all([listFolders(), listTags()]);
  return { total, offset, folders: folderList, tags: tagList.slice(0, 100), notes: page };
}

function cutAround(text, terms) {
  const folded = fold(text);
  let at = -1;
  for (const term of terms) {
    const i = folded.indexOf(term);
    if (i >= 0 && (at < 0 || i < at)) at = i;
  }
  if (at < 0) return null;
  const start = Math.max(0, at - 60);
  const end = Math.min(text.length, at + 120);
  return `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`;
}

function makeSnippet(record, terms) {
  const inNote = cutAround(makeExcerptLong(record.body), terms);
  if (inNote) return inNote;
  // Not in the note's own words: look in the text read out of its photos, recordings and documents.
  for (const m of record.media) {
    const found = cutAround(fileText(m.path).replace(/\s+/g, ' '), terms);
    if (found) {
      const label = m.kind === 'image' ? 'In a photo' : m.kind === 'audio' ? 'In a voice note' : m.kind === 'video' ? 'In a video' : 'In a file';
      return `${label}: ${found}`;
    }
  }
  return record.excerpt.slice(0, 160);
}

function makeExcerptLong(body) {
  return body
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2')
    .replace(/\[\[([^\]]+)\]\]/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_~`#>]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export async function listTasks() {
  await ensureFresh();
  const out = [];
  for (const n of [...notes.values()].sort((a, b) => b.updated - a.updated)) {
    if (n.tasks.length === 0 || isTemplatePath(n.path)) continue;
    out.push({ path: n.path, title: n.title, updated: n.updated, tasks: n.tasks });
  }
  return out;
}

/** Every open task that carries a reminder. */
export async function listReminders() {
  await ensureFresh();
  const out = [];
  for (const n of notes.values()) {
    if (isTemplatePath(n.path)) continue;
    for (const t of n.tasks) if (t.remind && !t.done) out.push({ path: n.path, title: n.title, line: t.line, text: t.text, remind: t.remind, repeat: t.repeat });
  }
  return out;
}

export async function graph() {
  await ensureFresh();
  const map = titleMap();
  const nodes = [...notes.values()]
    .filter((n) => !isTemplatePath(n.path))
    .map((n) => ({ id: n.path, title: n.title, folder: n.folder, tags: n.tags, excerpt: n.excerpt.slice(0, 160), links: 0 }));
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const edges = [];
  const seen = new Set();
  for (const n of notes.values()) {
    for (const link of n.links) {
      const target = map.get(fold(link));
      if (!target || target === n.path || !byId.has(n.path) || !byId.has(target)) continue;
      const key = n.path < target ? `${n.path}\n${target}` : `${target}\n${n.path}`;
      if (seen.has(key)) continue;
      seen.add(key);
      edges.push({ source: n.path, target });
      byId.get(n.path).links += 1;
      byId.get(target).links += 1;
    }
  }
  return { nodes, edges };
}

/* ---------- offline copies ---------- */

/** A light list of every note, so a device can tell what it is missing. */
export async function syncIndex() {
  await ensureFresh();
  // The stamp changes when the note changes, and also when text is read out of its photos later.
  return { notes: [...notes.values()].map((n) => [n.path, syncStamp(n)]) };
}

const syncStamp = (n) => `${Math.round(n.updated)}:${n.size}:${n.fileText.length}`;

/** Full copies of the named notes, for reading without a connection. */
export async function syncNotes(paths) {
  await ensureFresh();
  const out = [];
  for (const rel of Array.isArray(paths) ? paths.slice(0, 300) : []) {
    const record = notes.get(rel);
    if (!record) continue;
    out.push({ ...summary(record), content: record.body.replace(/^\n+/, ''), links: record.links, tasks: record.tasks, fileText: record.fileText.slice(0, 20000), stamp: syncStamp(record) });
  }
  return { notes: out };
}

export async function counts() {
  await ensureFresh();
  return { notes: notes.size };
}

/* ---------- writing ---------- */

function cleanFolder(folder) {
  const parts = String(folder ?? INBOX)
    .replace(/\\/g, '/')
    .split('/')
    .map((p) => safeTitle(p, 50))
    .filter(Boolean);
  const joined = parts.join('/');
  if (!joined) return INBOX;
  if (joined === ATTACHMENTS || joined.startsWith(`${ATTACHMENTS}/`)) throw bad('That folder name is reserved.');
  return joined;
}

/**
 * Names given out a moment ago whose notes may not be written yet. Two notes with the same name made at the
 * same moment (an AI agent making several at once) would otherwise both get it, and one would replace the other.
 */
const claimed = new Map(); // lower-case path -> when it was given out
const CLAIM_MS = 60 * 1000;

/** A free file path for this title, never clashing (even by letter case) with another note. */
function freePath(folder, title, ignore = null) {
  const now = Date.now();
  for (const [key, at] of claimed) if (now - at > CLAIM_MS) claimed.delete(key);
  const taken = new Set([...notes.keys()].filter((p) => p !== ignore).map((p) => p.toLowerCase()));
  const used = (candidate) => taken.has(candidate.toLowerCase()) || (candidate !== ignore && (claimed.has(candidate.toLowerCase()) || fs.existsSync(path.join(VAULT_DIR, candidate))));
  let candidate = `${folder}/${title}.md`;
  for (let n = 2; used(candidate); n++) candidate = `${folder}/${title} ${n}.md`;
  claimed.set(candidate.toLowerCase(), now);
  return candidate;
}

/** A sensible title from whatever was captured. */
export function titleFrom(text, fallback = 'Note') {
  const body = splitFile(String(text ?? '')).body;
  for (const raw of body.split('\n')) {
    const line = makeExcerpt(raw.replace(/(^|\s)#[\p{L}\p{N}_/-]+/gu, ' '));
    if (!line || /^https?:\/\/\S+$/.test(line)) continue;
    const t = safeTitle(line, 60);
    if (t) return t;
  }
  return `${fallback} ${friendlyDateTime()}`;
}

/** Markdown that shows a saved file inside a note. */
export function embedMarkdown(relPath) {
  const kind = mediaKind(relPath);
  const label = kind === 'file' ? path.basename(relPath) : '';
  const url = relPath.split('/').map(encodeURIComponent).join('/');
  return `![${label}](${url})`;
}

export async function createNote({ title, content = '', folder = INBOX, tags = [], attachments = [], source = null, fallbackTitle = 'Note' }) {
  await ensureFresh();
  let body = String(content ?? '').replace(/\r\n/g, '\n').trim();
  const embeds = attachments.map(embedMarkdown);
  if (embeds.length) body = [body, embeds.join('\n\n')].filter(Boolean).join('\n\n');

  const kind = attachments.length ? mediaKind(attachments[0]) : null;
  const fallback = kind === 'image' ? 'Photo' : kind === 'audio' ? 'Voice note' : kind === 'video' ? 'Video' : kind === 'file' ? 'File' : fallbackTitle;
  const finalTitle = safeTitle(title) || titleFrom(content, fallback);
  const dir = cleanFolder(folder);
  const rel = freePath(dir, finalTitle);

  const data = { created: new Date() };
  const cleanTags = [...new Set(tags.map(normalizeTag).filter(Boolean))];
  if (cleanTags.length) data.tags = cleanTags;
  if (source) data.source = String(source).slice(0, 2000);

  await writeFileAtomic(resolveInside(VAULT_DIR, rel), joinFile(data, body));
  const record = await reindexFile(rel);
  folders.add(dir);
  await touchStamp();
  return summary(record);
}

/**
 * One change to a note at a time. Two writers that both read the note before either wrote it back
 * would lose one of the changes (an edit from the app or an AI agent while the article arrives).
 */
const turns = new Map();
function inTurn(rel, work) {
  const mine = (turns.get(rel) || Promise.resolve()).then(work, work);
  const tail = mine.catch(() => {});
  turns.set(rel, tail);
  tail.then(() => turns.get(rel) === tail && turns.delete(rel));
  return mine;
}

export function saveNote(rel, changes) {
  return inTurn(rel, () => saveNoteNow(rel, changes));
}

/** `replacing`: the owner chose this text over one saved from another device, which is then always kept as a version. */
async function saveNoteNow(rel, { content, tags, baseUpdated, replacing = false }) {
  await ensureFresh();
  const record = mustGet(rel);
  const abs = resolveInside(VAULT_DIR, rel);
  const raw = await fsp.readFile(abs, 'utf8');
  const { data, body } = splitFile(raw);

  const nextBody = content === undefined ? body : String(content).replace(/\r\n/g, '\n');
  if (baseUpdated && Math.abs(record.updated - Number(baseUpdated)) > 1 && content !== undefined && nextBody.trim() !== body.trim()) {
    throw new HttpError(409, 'This note was changed somewhere else.', { current: await getNote(rel) });
  }
  if (tags !== undefined) {
    const cleanTags = [...new Set(tags.map(normalizeTag).filter(Boolean))];
    if (cleanTags.length) data.tags = cleanTags;
    else delete data.tags;
  }
  if (!data.created) data.created = new Date(record.created);

  const next = joinFile(data, nextBody);
  await history.keep(rel, raw, next, { always: replacing });
  await writeFileAtomic(abs, next);
  const updated = await reindexFile(rel);
  await touchStamp();
  return summary(updated);
}

/** Rewrite [[Old title]] links in every other note after a rename. */
async function rewriteLinks(oldTitle, newTitle) {
  const key = fold(oldTitle);
  const pattern = new RegExp(`\\[\\[\\s*${oldTitle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*(?=[\\]|#])`, 'gi');
  for (const record of [...notes.values()]) {
    if (!record.links.some((l) => fold(l) === key)) continue;
    const abs = resolveInside(VAULT_DIR, record.path);
    const raw = await fsp.readFile(abs, 'utf8');
    const next = raw.replace(pattern, `[[${newTitle}`);
    if (next !== raw) {
      await writeFileAtomic(abs, next);
      await reindexFile(record.path);
    }
  }
}

async function relocate(rel, target) {
  if (target === rel) return summary(mustGet(rel));
  const from = resolveInside(VAULT_DIR, rel);
  const to = resolveInside(VAULT_DIR, target);
  await ensureDir(path.dirname(to));
  await fsp.rename(from, to);
  dropRecord(rel);
  await history.moved(rel, target);
  moved.set(rel, { to: target, at: Date.now() });
  for (const [key, value] of moved) if (Date.now() - value.at > MOVED_FOR_MS) moved.delete(key);
  const record = await reindexFile(target);
  return summary(record);
}

export function renameNote(rel, newTitle) {
  return inTurn(rel, () => renameNoteNow(rel, newTitle));
}

async function renameNoteNow(rel, newTitle) {
  await ensureFresh();
  const record = mustGet(rel);
  const title = safeTitle(newTitle);
  if (!title) throw bad('Please give the note a name.');
  if (title === record.title) return summary(record);
  const target = freePath(record.folder || INBOX, title, rel);
  const oldTitle = record.title;
  const result = await relocate(rel, target);
  await rewriteLinks(oldTitle, result.title);
  await touchStamp();
  return result;
}

export function moveNote(rel, folder) {
  return inTurn(rel, () => moveNoteNow(rel, folder));
}

async function moveNoteNow(rel, folder) {
  await ensureFresh();
  const record = mustGet(rel);
  const dir = cleanFolder(folder);
  if (dir === record.folder) return summary(record);
  const result = await relocate(rel, freePath(dir, record.title, rel));
  folders.add(dir);
  await touchStamp();
  return result;
}

export async function createFolder(name) {
  await ensureFresh();
  const dir = cleanFolder(name);
  await ensureDir(resolveInside(VAULT_DIR, dir));
  folders.add(dir);
  await touchStamp();
  return { name: dir, count: 0 };
}

export async function deleteFolder(name) {
  await ensureFresh();
  const dir = cleanFolder(name);
  if (dir === INBOX || dir === DAILY) throw bad('That folder cannot be removed.');
  const abs = resolveInside(VAULT_DIR, dir);
  let entries = [];
  try {
    entries = (await fsp.readdir(abs)).filter((e) => !e.startsWith('.'));
  } catch {
    throw notFound('That folder could not be found.');
  }
  if (entries.length) throw bad('Move or delete the notes in this folder first.');
  await fsp.rm(abs, { recursive: true, force: true });
  folders.delete(dir);
  await touchStamp();
}

/* ---------- trash ---------- */

export function deleteNote(rel) {
  return inTurn(rel, () => deleteNoteNow(rel));
}

async function deleteNoteNow(rel) {
  await ensureFresh();
  mustGet(rel);
  const id = `${Date.now()}-${randomId(4)}`;
  await ensureDir(TRASH_DIR);
  await fsp.rename(resolveInside(VAULT_DIR, rel), path.join(TRASH_DIR, `${id}.md`));
  dropRecord(rel);
  // The note's earlier versions go to the trash with it: a new note with the same name starts with none.
  const historyId = await history.detach(rel).catch(() => null);
  await writeFileAtomic(path.join(TRASH_DIR, `${id}.json`), JSON.stringify({ path: rel, deleted: Date.now(), ...(historyId ? { historyId } : {}) }));
  await touchStamp();
  return { trashId: id };
}

export async function restoreNote(id) {
  await ensureFresh();
  if (!trashIdOk(id)) throw bad('Invalid id');
  const metaFile = path.join(TRASH_DIR, `${id}.json`);
  const bodyFile = path.join(TRASH_DIR, `${id}.md`);
  if (!(await exists(metaFile)) || !(await exists(bodyFile))) throw notFound('That note is no longer in the trash.');
  const meta = JSON.parse(await fsp.readFile(metaFile, 'utf8'));
  const folder = toPosix(path.dirname(meta.path));
  const target = freePath(folder === '.' ? INBOX : folder, path.basename(meta.path, '.md'));
  const abs = resolveInside(VAULT_DIR, target);
  await ensureDir(path.dirname(abs));
  await fsp.rename(bodyFile, abs);
  await fsp.rm(metaFile, { force: true });
  if (meta.historyId) await history.attach(target, meta.historyId).catch(() => {});
  const record = await reindexFile(target);
  await touchStamp();
  return summary(record);
}

const trashIdOk = (id) => /^[\w-]+$/.test(String(id));

/** What is in the trash, newest first. */
export async function listTrash() {
  let entries = [];
  try {
    entries = await fsp.readdir(TRASH_DIR);
  } catch {
    return [];
  }
  const out = [];
  for (const name of entries) {
    if (!name.endsWith('.json')) continue;
    const id = name.slice(0, -5);
    try {
      const meta = JSON.parse(await fsp.readFile(path.join(TRASH_DIR, name), 'utf8'));
      const { body } = splitFile(await fsp.readFile(path.join(TRASH_DIR, `${id}.md`), 'utf8'));
      const folder = toPosix(path.dirname(meta.path));
      const deleted = Number(meta.deleted) || Number(id.split('-')[0]) || Date.now();
      out.push({
        id,
        title: path.basename(meta.path, '.md'),
        folder: folder === '.' ? '' : folder,
        deleted,
        daysLeft: Math.max(0, Math.ceil((deleted + TRASH_DAYS * DAY_MS - Date.now()) / DAY_MS)),
        excerpt: makeExcerpt(body),
      });
    } catch {
      /* half-written or broken entry: leave it for the clean-up */
    }
  }
  return out.sort((a, b) => b.deleted - a.deleted);
}

/** Saved files mentioned in a piece of Markdown, as vault paths. */
function attachmentsIn(body) {
  const found = new Set();
  for (const m of body.matchAll(MD_EMBED)) {
    const src = decodePath(m[1]).replace(/^\.?\//, '');
    if (src.startsWith(`${ATTACHMENTS}/`)) found.add(src);
  }
  for (const m of body.matchAll(WIKILINK)) {
    const target = m[2].trim();
    if (m[1] === '!' && path.extname(target)) found.add(target.includes('/') ? target : `${ATTACHMENTS}/${target}`);
  }
  return [...found].filter((rel) => rel.startsWith(`${ATTACHMENTS}/`));
}

/**
 * Remove the files a deleted note used, unless something else still mentions
 * them. "Mentions" is checked by file name anywhere in any other note, which
 * errs on the side of keeping a file.
 */
async function removeOrphanFiles(candidates, ignoreTrashId) {
  if (candidates.length === 0) return [];
  const others = [...notes.values()].map((n) => n.body);
  try {
    for (const name of await fsp.readdir(TRASH_DIR)) {
      if (!name.endsWith('.md') || name === `${ignoreTrashId}.md`) continue;
      others.push(await fsp.readFile(path.join(TRASH_DIR, name), 'utf8'));
    }
  } catch {
    /* no trash folder */
  }
  const removed = [];
  for (const rel of candidates) {
    const name = path.basename(rel);
    const encoded = encodeURIComponent(name);
    if (others.some((text) => text.includes(name) || text.includes(encoded))) continue;
    try {
      await fsp.rm(resolveInside(VAULT_DIR, rel), { force: true });
      removed.push(rel);
    } catch {
      /* keep going */
    }
  }
  return removed;
}

/** Which saved files a piece of note text shows. */
export const filesIn = (text) => attachmentsIn(String(text ?? ''));

/** Remove saved files that no note mentions any more (such as the pictures of an article that was fetched again). */
export async function dropUnusedFiles(rels) {
  await ensureFresh();
  const removed = await removeOrphanFiles((rels || []).filter((rel) => typeof rel === 'string' && rel.startsWith(`${ATTACHMENTS}/`)));
  if (removed.length) await touchStamp();
  return removed;
}

/** Delete one trashed note for good, together with files only it used. */
export async function purgeTrash(id) {
  await ensureFresh();
  if (!trashIdOk(id)) throw bad('Invalid id');
  const bodyFile = path.join(TRASH_DIR, `${id}.md`);
  let body = '';
  try {
    body = await fsp.readFile(bodyFile, 'utf8');
  } catch {
    throw notFound('That note is no longer in the trash.');
  }
  let meta = {};
  try {
    meta = JSON.parse(await fsp.readFile(path.join(TRASH_DIR, `${id}.json`), 'utf8'));
  } catch {
    meta = {};
  }
  const removedFiles = await removeOrphanFiles(attachmentsIn(body), id);
  await fsp.rm(bodyFile, { force: true });
  await fsp.rm(path.join(TRASH_DIR, `${id}.json`), { force: true });
  // Deleted for good: its earlier versions go too.
  if (meta.historyId) await history.drop(meta.historyId).catch(() => {});
  else if (typeof meta.path === 'string' && !notes.has(meta.path)) await history.forget(meta.path).catch(() => {}); // deleted before versions moved with notes
  if (removedFiles.length) await touchStamp();
  return { removedFiles };
}

/** Delete everything in the trash for good. */
export async function emptyTrash() {
  const items = await listTrash();
  const removedFiles = [];
  for (const item of items) removedFiles.push(...(await purgeTrash(item.id)).removedFiles);
  return { removed: items.length, removedFiles };
}

/** Notes leave the trash by themselves after 30 days. */
export async function emptyOldTrash() {
  let entries = [];
  try {
    entries = await fsp.readdir(TRASH_DIR);
  } catch {
    return [];
  }
  await ensureFresh();
  const cutoff = Date.now() - TRASH_DAYS * DAY_MS;
  const removedFiles = [];
  for (const name of entries) {
    if (!name.endsWith('.md')) continue;
    const id = name.slice(0, -3);
    const stamp = Number(id.split('-')[0]);
    if (!Number.isFinite(stamp) || stamp >= cutoff) continue;
    try {
      removedFiles.push(...(await purgeTrash(id)).removedFiles);
    } catch {
      /* try again next time */
    }
  }
  return removedFiles;
}

/* ---------- daily notes and tasks ---------- */

export async function dailyNote(date, onDrop = () => {}) {
  await ensureFresh();
  const day = /^\d{4}-\d{2}-\d{2}$/.test(String(date)) ? String(date) : localDate();
  const rel = `${DAILY}/${day}.md`;
  if (!notes.has(rel)) {
    const abs = resolveInside(VAULT_DIR, rel);
    if (!(await exists(abs))) await writeFileAtomic(abs, joinFile({ created: new Date(), tags: ['daily'] }, ''));
    await reindexFile(rel);
    folders.add(DAILY);
    await touchStamp();
  }
  await dropBlankDays(day, onDrop);
  return summary(notes.get(rel));
}

/**
 * Leafing through the days makes a note for each one looked at. The ones nothing was ever written in are
 * removed again when another day is opened: never the day being opened, and never a day around today.
 */
async function dropBlankDays(keep, onDrop) {
  const near = new Set([keep, ...[-1, 0, 1].map((n) => localDate(new Date(Date.now() + n * DAY_MS)))]);
  let dropped = false;
  for (const record of [...notes.values()]) {
    const day = record.folder === DAILY ? /^(\d{4}-\d{2}-\d{2})$/.exec(record.title)?.[1] : null;
    if (!day || near.has(day)) continue;
    const blank = record.body.trim() === '' && record.media.length === 0 && record.tasks.length === 0 && !record.pinned && !record.source && record.tags.every((t) => t === 'daily') && record.size < 300;
    if (!blank) continue;
    try {
      // Look at the file itself once more: it may have been written to a moment ago.
      const abs = resolveInside(VAULT_DIR, record.path);
      const { body } = splitFile(await fsp.readFile(abs, 'utf8'));
      if (body.trim() !== '') continue;
      await fsp.rm(abs);
      dropRecord(record.path);
      dropped = true;
      onDrop(record.path);
    } catch {
      /* leave it */
    }
  }
  if (dropped) await touchStamp();
}

/**
 * Tick a task or untick it. A task with a repeating reminder is not ticked for good: it stays open and
 * its reminder moves to the next time (`nextTime(when, repeat)` says when that is).
 */
export function toggleTask(rel, line, done, nextTime = null) {
  return inTurn(rel, () => toggleTaskNow(rel, line, done, nextTime));
}

async function toggleTaskNow(rel, line, done, nextTime) {
  await ensureFresh();
  mustGet(rel);
  const abs = resolveInside(VAULT_DIR, rel);
  const raw = await fsp.readFile(abs, 'utf8');
  const { data, body } = splitFile(raw);
  const lines = body.split('\n');
  const current = lines[Number(line)];
  const task = current === undefined ? null : TASK.exec(current);
  if (!task) throw new HttpError(409, 'That task has changed. Please refresh.');
  const { remind, repeat } = parseReminder(task[4]);
  const next = done && remind && repeat && nextTime ? nextTime(remind, repeat) : null;
  if (next) lines[Number(line)] = current.replace(REMIND, ` ⏰ ${next}`);
  else lines[Number(line)] = current.replace(/\[( |x|X)\]/, done ? '[x]' : '[ ]');
  const text = joinFile(data, lines.join('\n'));
  await history.keep(rel, raw, text);
  await writeFileAtomic(abs, text);
  const record = await reindexFile(rel);
  await touchStamp();
  return { ...summary(record), ...(next ? { repeated: next } : {}) };
}

/** Tell the index a file changed outside the functions above. */
export async function noteChanged() {
  await touchStamp();
}

/* ---------- small edits to one note ---------- */

/**
 * Read a note, let `change` alter its front matter and/or body, write it back.
 * `keepTime` leaves the "last edited" time alone, for changes that are about
 * the note (pinning it) and not an edit of what it says.
 */
export function editNote(rel, change, options) {
  return inTurn(rel, () => editNoteNow(rel, change, options));
}

async function editNoteNow(rel, change, { keepTime = false } = {}) {
  await ensureFresh();
  mustGet(rel);
  const abs = resolveInside(VAULT_DIR, rel);
  const before = await fsp.stat(abs);
  const raw = await fsp.readFile(abs, 'utf8');
  const { data, body } = splitFile(raw);
  const next = (await change({ data, body })) || {};
  const text = joinFile(next.data ?? data, next.body ?? body);
  if (!keepTime) await history.keep(rel, raw, text); // pinning and the like are not edits of what the note says
  await writeFileAtomic(abs, text);
  if (keepTime) await fsp.utimes(abs, before.atimeMs / 1000, before.mtimeMs / 1000).catch(() => {});
  const record = await reindexFile(rel);
  await touchStamp();
  return summary(record);
}

export function setPinned(rel, pinned) {
  return editNote(
    rel,
    ({ data }) => {
      if (pinned) data.pinned = true;
      else delete data.pinned;
      return { data };
    },
    { keepTime: true },
  );
}

const reminderMark = (when, repeat) => (when ? ` ⏰ ${when}${REPEATS.includes(repeat) ? ` 🔁 every ${repeat}` : ''}` : '');

function checkWhen(when) {
  if (when !== null && !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(String(when))) throw bad('Please choose a date and a time.');
}

/**
 * Set, change or remove (when = null) the reminder on one task. `when` is "YYYY-MM-DD HH:mm";
 * `repeat` ("day", "week", "month" or "year") makes it come round again.
 */
export async function setReminder(rel, line, when, repeat = null) {
  checkWhen(when);
  return editNote(rel, ({ body }) => {
    const lines = body.split('\n');
    const current = lines[Number(line)];
    const task = current === undefined ? null : TASK.exec(current);
    if (!task) throw new HttpError(409, 'That task has changed. Please refresh.');
    const words = task[4].replace(REPEAT, ' ').replace(REMIND, ' ').replace(/\s+$/, '');
    lines[Number(line)] = `${current.slice(0, current.length - task[4].length)}${words}${reminderMark(when, repeat)}`;
    return { body: lines.join('\n') };
  });
}

/** Add a task with a reminder at the end of a note: "remind me about this note". */
export async function addTask(rel, text, when = null, repeat = null) {
  checkWhen(when);
  const words = String(text ?? '').replace(/\s+/g, ' ').replace(/[⏰🔁]/gu, '').trim().slice(0, 300);
  if (!words) throw bad('Please write what to be reminded about.');
  return editNote(rel, ({ body }) => ({ body: `${body.replace(/\s+$/, '')}${body.trim() ? '\n\n' : ''}- [ ] ${words}${reminderMark(when, repeat)}\n` }));
}

/** Re-index the notes that show any of these files, after their text was read (or forgotten). */
export async function refreshFileText(rels) {
  if (!scanned) return 0;
  const wanted = new Set(rels);
  let count = 0;
  for (const record of notes.values()) {
    if (!record.media.some((m) => wanted.has(m.path))) continue;
    indexRecord(record);
    count += 1;
  }
  return count;
}

/** The note as the public "shared by link" page needs it. */
export async function noteForSharing(rel) {
  await ensureFresh();
  const record = notes.get(rel);
  if (!record) return null;
  return { path: record.path, title: record.title, body: record.body, updated: record.updated, media: record.media.map((m) => m.path) };
}

export async function hasNote(rel) {
  await ensureFresh();
  return notes.has(rel);
}

/* ---------- templates ---------- */

const STARTERS = [
  {
    title: 'Meeting notes',
    body: '**Date:** {{date}}\n\n**People:** who was there\n\n## Agenda\n\n- First topic\n\n## Notes\n\n- What was said\n\n## To do\n\n- [ ] Who does what, and by when\n',
    tags: ['meeting'],
  },
  {
    title: 'Journal',
    body: '## How was today?\n\nA few lines about the day.\n\n## Three good things\n\n- One\n- Two\n- Three\n\n## Tomorrow\n\n- [ ] The one thing that matters most\n',
    tags: ['journal'],
  },
  {
    title: 'Project plan',
    body: '## Goal\n\nWhat does “done” look like?\n\n## Steps\n\n- [ ] First step\n- [ ] Second step\n- [ ] Third step\n\n## Notes\n\nAnything worth remembering.\n',
    tags: ['project'],
  },
];

export async function listTemplates() {
  await ensureFresh();
  return [...notes.values()]
    .filter((n) => isTemplatePath(n.path))
    .sort((a, b) => a.title.localeCompare(b.title))
    .map((n) => ({ path: n.path, title: n.title, excerpt: n.excerpt.slice(0, 120) }));
}

/** Put three ready-made templates in the Templates folder (never replacing one that is there). */
export async function addStarterTemplates() {
  await ensureFresh();
  for (const starter of STARTERS) {
    const rel = `${TEMPLATES}/${starter.title}.md`;
    const abs = resolveInside(VAULT_DIR, rel);
    if (notes.has(rel) || (await exists(abs))) continue;
    await writeFileAtomic(abs, joinFile({ created: new Date(), tags: starter.tags }, starter.body));
    await reindexFile(rel);
  }
  folders.add(TEMPLATES);
  await touchStamp();
  return listTemplates();
}

/** Start a new note from a template. `date` and `time` come from the device, so they match its clock. */
export async function createFromTemplate(rel, { date, time, folder } = {}) {
  await ensureFresh();
  const template = mustGet(rel);
  if (!isTemplatePath(template.path)) throw bad('That note is not a template.');
  const day = /^\d{4}-\d{2}-\d{2}$/.test(String(date)) ? String(date) : localDate();
  const clock = /^\d{2}:\d{2}$/.test(String(time)) ? String(time) : '';
  const dir = cleanFolder(folder || INBOX);
  const title = path.basename(freePath(dir, safeTitle(`${template.title} ${day}`)), '.md');
  const content = template.body
    .replace(/\{\{\s*date(?::[^}]*)?\s*\}\}/gi, day)
    .replace(/\{\{\s*time(?::[^}]*)?\s*\}\}/gi, clock)
    .replace(/\{\{\s*title\s*\}\}/gi, title);
  return createNote({ title, content, folder: dir, tags: template.tags });
}

/** Keep a copy of a note as a template. */
export async function saveAsTemplate(rel) {
  await ensureFresh();
  const record = mustGet(rel);
  if (isTemplatePath(record.path)) throw bad('This note is already a template.');
  const target = freePath(TEMPLATES, record.title);
  const { data } = splitFile(await fsp.readFile(resolveInside(VAULT_DIR, rel), 'utf8'));
  await writeFileAtomic(resolveInside(VAULT_DIR, target), joinFile({ created: new Date(), tags: tagsFromData(data.tags) }, record.body));
  const made = await reindexFile(target);
  folders.add(TEMPLATES);
  await touchStamp();
  return summary(made);
}
