import fsp from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { ATTACHMENTS, INBOX, SYSTEM_DIR, VAULT_DIR } from './config.js';
import * as filetext from './filetext.js';
import { fetchPublic } from './net.js';
import * as thumbs from './thumbs.js';
import * as uploads from './uploads.js';
import { HttpError, JsonFile, bad, exists, mediaKind, notFound, randomId, resolveInside, walk } from './util.js';
import * as vault from './vault.js';

/**
 * Saved files (photos, voice notes, videos, PDFs, any document) for AI agents: list them, read them,
 * hand out short-lived links to download or upload one, and add new files to notes.
 * Links live in system/agent-links.json, so they keep working when the server restarts.
 */

const DOWNLOAD_MS = 60 * 60 * 1000; // a download link works for an hour
const UPLOAD_MS = 60 * 60 * 1000; // an upload link works once, within an hour
const MAX_LINKS = 500;
export const MAX_INLINE_BYTES = 10 * 1024 * 1024; // the most an agent gets or sends as base64 inside MCP
export const MAX_URL_BYTES = 50 * 1024 * 1024; // the most fetched from a web address
const IMAGE_FOR_AGENT = /\.(jpe?g|png|gif|webp)$/i; // what agents can look at as it is

const links = new JsonFile(path.join(SYSTEM_DIR, 'agent-links.json'), { links: {} });
let queue = Promise.resolve();
const changeLinks = (mutator) => {
  const run = queue.then(() => links.update(mutator));
  queue = run.catch(() => {});
  return run;
};

const MIME = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif',
  heic: 'image/heic', heif: 'image/heif', bmp: 'image/bmp', svg: 'image/svg+xml', tif: 'image/tiff', tiff: 'image/tiff',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg',
  opus: 'audio/opus', weba: 'audio/webm', flac: 'audio/flac', caf: 'audio/x-caf', amr: 'audio/amr',
  mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mkv: 'video/x-matroska',
  avi: 'video/x-msvideo', ogv: 'video/ogg', '3gp': 'video/3gpp',
  pdf: 'application/pdf', txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', json: 'application/json',
  html: 'text/html', htm: 'text/html', xml: 'application/xml', zip: 'application/zip', rtf: 'application/rtf',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  pages: 'application/vnd.apple.pages', numbers: 'application/vnd.apple.numbers', key: 'application/vnd.apple.keynote',
  epub: 'application/epub+zip',
};

export const mimeOf = (rel) => MIME[path.extname(String(rel)).slice(1).toLowerCase()] || 'application/octet-stream';

export function sizeText(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

/** A path an agent gave, checked: it must be a saved file inside attachments/. */
export function filePath(raw) {
  let rel = String(raw ?? '').trim().replace(/^\/+/, '').replace(/^files\//, '');
  try {
    rel = decodeURIComponent(rel);
  } catch {
    /* keep raw */
  }
  if (!rel.startsWith(`${ATTACHMENTS}/`) || rel.split('/').some((part) => !part || part.startsWith('.'))) {
    throw bad('That is not a saved file. File paths start with "attachments/"; find them with list_files or in read_note.');
  }
  resolveInside(VAULT_DIR, rel);
  return rel;
}

async function stat(rel) {
  try {
    const info = await fsp.stat(resolveInside(VAULT_DIR, rel));
    if (!info.isFile()) throw new Error('not a file');
    return info;
  } catch {
    throw notFound('No saved file at that path. Use list_files to find it.');
  }
}

function describe(rel, info, users) {
  const text = filetext.textFor(rel);
  const kind = mediaKind(rel);
  const speechState = kind === 'audio' || kind === 'video' ? filetext.stateFor(rel).state : null;
  return {
    path: rel,
    name: path.basename(rel),
    kind,
    type: mimeOf(rel),
    bytes: info.size,
    size: sizeText(info.size),
    saved: new Date(info.mtimeMs).toISOString(),
    notes: users.get(rel) || [],
    ...(text ? { hasText: true, textPreview: text.replace(/\s+/g, ' ').slice(0, 220) } : {}),
    ...(speechState ? { speechState } : {}),
  };
}

/** Every saved file, newest first. `kind` is image, audio, video or file; `query` matches the name or the notes. */
export async function listFiles({ kind, query, speechState, limit = 50, offset = 0 } = {}) {
  const users = await vault.fileUsers();
  const found = await walk(path.join(VAULT_DIR, ATTACHMENTS), {}, VAULT_DIR);
  const words = String(query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  const all = [];
  for (const { abs, rel } of found) {
    if (kind && mediaKind(rel) !== kind) continue;
    if (words.length) {
      const hay = `${path.basename(rel)} ${(users.get(rel) || []).map((u) => u.title).join(' ')}`.toLowerCase();
      if (!words.every((w) => hay.includes(w))) continue;
    }
    try {
      const item = describe(rel, await fsp.stat(abs), users);
      if (speechState === 'transcribed' && !item.hasText) continue;
      if (speechState === 'untranscribed' && item.hasText) continue;
      if (speechState === 'failed' && item.speechState !== 'failed') continue;
      all.push(item);
    } catch {
      /* removed meanwhile */
    }
  }
  all.sort((a, b) => (a.saved < b.saved ? 1 : a.saved > b.saved ? -1 : 0));
  return { total: all.length, offset, files: all.slice(offset, offset + limit) };
}

/** One file's details, with the text read out of it. */
export async function fileInfo(raw) {
  const rel = filePath(raw);
  const info = await stat(rel);
  const users = await vault.fileUsers();
  const text = filetext.textFor(rel);
  const details = { ...describe(rel, info, users), ...(text ? { textInFile: text } : {}) };
  if (!text && ['audio', 'video'].includes(details.kind)) {
    const { state } = filetext.stateFor(rel);
    details.speech = { waiting: 'not written down yet; it will be soon', listening: 'being written down right now', none: 'no speech was heard in it', failed: 'could not be written down', off: 'speech to text is switched off in Settings' }[state] || state;
  }
  return { rel, info, details };
}

/** The picture an agent can look at: the original when it is a plain format and not too big, else a 1600 px copy. */
export async function imageForAgent(rel, info) {
  const abs = resolveInside(VAULT_DIR, rel);
  if (IMAGE_FOR_AGENT.test(rel) && info.size <= 3.5 * 1024 * 1024) return { data: await fsp.readFile(abs), type: mimeOf(rel) };
  const small = await thumbs.get(abs, rel, 'large').catch(() => null);
  if (small) return { data: await fsp.readFile(small), type: 'image/webp' };
  return null;
}

export async function readBytes(rel) {
  return fsp.readFile(resolveInside(VAULT_DIR, rel));
}

/* ---------- links ---------- */

async function newLink(entry) {
  const id = randomId(24);
  const now = Date.now();
  await changeLinks((state) => {
    state.links = state.links || {};
    for (const [key, link] of Object.entries(state.links)) if (link.expires < now) delete state.links[key];
    const keys = Object.keys(state.links);
    if (keys.length >= MAX_LINKS) for (const key of keys.sort((a, b) => state.links[a].expires - state.links[b].expires).slice(0, keys.length - MAX_LINKS + 1)) delete state.links[key];
    state.links[id] = { ...entry, created: now };
  });
  return id;
}

/** A link that downloads one file, without a key, for an hour. */
export async function downloadLink(rel, origin, agentId) {
  const expires = Date.now() + DOWNLOAD_MS;
  const id = await newLink({ kind: 'download', path: rel, agent: agentId, expires });
  return { url: `${origin}/api/agent/download/${id}/${encodeURIComponent(path.basename(rel))}`, expires: new Date(expires).toISOString() };
}

export function useDownloadLink(id, stillAllowed) {
  const link = links.read().links?.[String(id)];
  if (!link || link.kind !== 'download' || link.expires < Date.now() || !stillAllowed(link.agent)) {
    throw new HttpError(404, 'This download link has expired. Ask for the file again to get a new one.');
  }
  return link.path;
}

/** A link that takes one file of any kind, once, within an hour, and adds it to a note. */
export async function uploadLink(spec, origin, agentId) {
  const expires = Date.now() + UPLOAD_MS;
  const id = await newLink({ kind: 'upload', agent: agentId, expires, spec });
  return { url: `${origin}/api/agent/upload/${id}/`, expires: new Date(expires).toISOString() };
}

/** Claim an upload link: it works only once. */
export async function takeUploadLink(id, stillAllowed) {
  let found = null;
  await changeLinks((state) => {
    const link = state.links?.[String(id)];
    if (link && link.kind === 'upload' && link.expires >= Date.now() && stillAllowed(link.agent)) {
      found = link;
      delete state.links[String(id)];
    }
  });
  if (!found) throw new HttpError(404, 'This upload link has expired or was already used. Ask for a new one.');
  return found;
}

/** Put a claimed link back when nothing arrived, so the agent can try again. */
export async function returnUploadLink(id, link) {
  await changeLinks((state) => {
    state.links = state.links || {};
    state.links[String(id)] = link;
  });
}

/* ---------- saving ---------- */

/** What to do with new files: add them to a note, or start a new note. */
export function cleanSpec(raw = {}) {
  const text = String(raw.text ?? '').trim().slice(0, 50_000);
  const tags = (Array.isArray(raw.tags) ? raw.tags : String(raw.tags ?? '').split(/[,\s]+/))
    .map((t) => String(t).replace(/^#/, '').trim())
    .filter(Boolean)
    .slice(0, 30);
  const note = String(raw.note ?? raw.note_path ?? '').trim().replace(/^\/+/, '');
  return {
    ...(note ? { note } : {}),
    ...(String(raw.title ?? '').trim() ? { title: String(raw.title).trim().slice(0, 200) } : {}),
    ...(String(raw.folder ?? '').trim() ? { folder: String(raw.folder).trim().slice(0, 200) } : {}),
    ...(text ? { text } : {}),
    ...(tags.length ? { tags } : {}),
  };
}

/** A file name with an extension that says what it is. */
export function fileName(name, type) {
  const clean = String(name ?? '').trim().slice(0, 150) || 'file';
  if (path.extname(clean)) return clean;
  const byType = Object.entries(MIME).find(([, mime]) => mime === String(type ?? '').split(';')[0].trim().toLowerCase());
  return byType ? `${clean}.${byType[0]}` : clean;
}

export function saveBuffer(buffer, name, type) {
  if (!buffer?.length) throw bad('That file was empty.');
  return uploads.saveStream(Readable.from([buffer]), fileName(name, type), type || '');
}

export function saveStream(stream, name, type) {
  return uploads.saveStream(stream, fileName(name, type), type || '');
}

/** Fetch a file from a public web address and keep it. */
export async function saveFromUrl(url, name) {
  const got = await fetchPublic(url, { maxBytes: MAX_URL_BYTES, timeoutMs: 120_000 }).catch((err) => {
    if (/too big/.test(err?.message || '')) throw new HttpError(413, `That file is bigger than ${sizeText(MAX_URL_BYTES)}. Use create_upload_link to send it instead.`);
    throw err;
  });
  const type = String(got.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  let fromUrl = 'file';
  try {
    fromUrl = decodeURIComponent(path.basename(new URL(got.url).pathname)) || 'file';
  } catch {
    fromUrl = 'file';
  }
  return saveBuffer(got.body, name || fromUrl, type);
}

/** Add saved files to a note (spec.note), or make a new note that shows them. */
export async function attach(rels, spec = {}) {
  const files = [];
  for (const rel of rels) {
    const checked = filePath(rel);
    if (!(await exists(resolveInside(VAULT_DIR, checked)))) throw notFound(`No saved file at ${checked}.`);
    files.push(checked);
  }
  if (!files.length) throw bad('There was no file to add.');
  let note;
  if (spec.note) {
    const add = [spec.text, ...files.map(vault.embedMarkdown)].filter(Boolean).join('\n\n');
    note = await vault.editNote(spec.note, ({ data, body }) => {
      // A saved web article sits at the end of the note: new things go above it.
      const article = data.article === 'saved' ? /\n---\n+## [^\n]*\n[\s\S]*$/.exec(body) : null;
      const head = (article ? body.slice(0, article.index) : body).trimEnd();
      const tail = article ? body.slice(article.index) : '';
      return { body: `${head}${head ? '\n\n' : ''}${add}\n${tail}` };
    });
    if (spec.tags?.length) note = await vault.saveNote(note.path, { tags: [...new Set([...(note.tags || []), ...spec.tags])] });
  } else {
    note = await vault.createNote({ title: spec.title, content: spec.text || '', folder: spec.folder || INBOX, tags: spec.tags || [], attachments: files });
  }
  for (const rel of files) filetext.enqueue(rel); // words in photos and documents become searchable
  return { path: note.path, title: note.title };
}
