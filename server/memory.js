import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import yauzl from 'yauzl';
import { ATTACHMENTS, INBOX, VAULT_DIR } from './config.js';
import * as vault from './vault.js';
import { HttpError, bad, ensureDir, localDate, mediaKind, randomId, resolveInside, safeTitle, writeFileAtomic } from './util.js';

/**
 * Memory in and out of the vault:
 * - one Markdown file with every note, to hand to ChatGPT or Claude;
 * - importing a ZIP (a Brain Vault download, an Obsidian vault) or loose Markdown and text files;
 * - saving what ChatGPT or Claude remembers about you as a note.
 * An import only adds: a note that is already here stays as it is.
 */

/* ---------- one file for an AI ---------- */

const decoded = (text) => {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
};
const day = (ms) => new Date(ms).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
const KIND_WORD = { image: 'photo', video: 'video', audio: 'voice note' };

/** A file inside a note becomes a word in brackets: an AI reading text cannot open it. */
function fileWord(target) {
  const kind = mediaKind(target);
  return KIND_WORD[kind] ? `[${KIND_WORD[kind]}]` : `[file: ${path.posix.basename(target)}]`;
}

function plainBody(body) {
  return String(body || '')
    .replace(/!\[\[([^\]|#\n]+)(?:#[^\]|\n]*)?(?:\|[^\]\n]*)?\]\]/g, (m, target) => fileWord(target.trim()))
    .replace(/!\[[^\]\n]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g, (m, src) => (/^[a-z][a-z0-9+.-]*:/i.test(src) ? m : fileWord(decoded(src))))
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Every note as one Markdown file, newest first. Answers { name, text }. */
export async function memoryForAi() {
  const list = await vault.everyNote();
  const parts = [
    '# My memory',
    '',
    `My own notes from Brain Vault, exported on ${day(Date.now())}: ${list.length} ${list.length === 1 ? 'note' : 'notes'}, newest first. ` +
      'Use them to understand me: what I think about, work on, plan and care about. ' +
      'Each note starts with its title, then a line with its folder, tags and dates.',
  ];
  for (const note of list) {
    const about = [note.folder || 'Notes', note.tags.length ? note.tags.map((t) => `#${t}`).join(' ') : '', `created ${day(note.created)}`, note.updated - note.created > 60_000 ? `edited ${day(note.updated)}` : '']
      .filter(Boolean)
      .join(' · ');
    parts.push('', '---', '', `## ${note.title}`, about);
    if (note.source) parts.push(`From: ${note.source}`);
    const body = plainBody(note.body);
    if (body) parts.push('', body);
    const words = String(note.fileText || '').trim();
    if (words) parts.push('', 'Words in its photos and files:', '', words.length > 4000 ? `${words.slice(0, 4000)}…` : words);
  }
  return { name: `Brain Vault memory ${localDate()}.md`, text: `${parts.join('\n')}\n` };
}

/* ---------- what ChatGPT or Claude remembers ---------- */

const AI_NAMES = { chatgpt: 'ChatGPT', claude: 'Claude', gemini: 'Gemini', other: 'AI' };
export const MEMORY_FOLDER = 'Memory';

export async function saveAiMemory({ text, source }) {
  const clean = String(text ?? '')
    .replace(/\r\n/g, '\n')
    .trim();
  if (!clean) throw bad('Paste what your AI answered first.');
  if (clean.length > 200_000) throw bad('That is too long for one note. Paste it in parts.');
  const key = typeof source === 'string' && Object.hasOwn(AI_NAMES, source) ? source : 'other';
  return vault.createNote({ title: `${AI_NAMES[key]} memory`, content: clean, folder: MEMORY_FOLDER, tags: key === 'other' ? ['memory'] : ['memory', key] });
}

/* ---------- importing ---------- */

const NOTE_EXT = new Set(['.md', '.markdown', '.txt']);
const MAX_ENTRIES = 20_000;
const MAX_BYTES = 2 * 1024 ** 3; // unpacked
const MAX_NOTE_BYTES = 10 * 1024 * 1024; // larger "notes" are kept as files
const IMPORTED = `${ATTACHMENTS}/imported`;

/** One part of a path, made safe to use as a folder or file name on any system. */
function cleanPart(part, max = 150) {
  const t = String(part)
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f<>:"|?*\\]/g, '-')
    .trim()
    .replace(/^\.+/, '')
    .slice(0, max)
    .replace(/[. ]+$/, '');
  return t || 'file';
}

const encodePath = (rel) => rel.split('/').map(encodeURIComponent).join('/');

/** Writes what an import brings, never over something that is already here. */
class Writer {
  constructor(existingNotes) {
    this.taken = new Set(existingNotes.map((p) => p.toLowerCase()));
    this.notes = 0;
    this.files = 0;
    this.same = 0;
    this.renamed = 0;
  }

  async note(rel, text, when) {
    const dir = path.posix.dirname(rel);
    const base = path.posix.basename(rel, '.md');
    let target = rel;
    if (this.taken.has(rel.toLowerCase()) || fs.existsSync(resolveInside(VAULT_DIR, rel))) {
      const current = await fsp.readFile(resolveInside(VAULT_DIR, rel), 'utf8').catch(() => null);
      if (current !== null && current.trim() === text.trim()) {
        this.same += 1;
        return rel;
      }
      for (let n = 2; ; n++) {
        target = `${dir === '.' ? '' : `${dir}/`}${base} ${n}.md`;
        if (!this.taken.has(target.toLowerCase()) && !fs.existsSync(resolveInside(VAULT_DIR, target))) break;
      }
      this.renamed += 1;
    }
    const abs = resolveInside(VAULT_DIR, target);
    await ensureDir(path.dirname(abs));
    await writeFileAtomic(abs, text);
    if (when) await fsp.utimes(abs, when, when).catch(() => {});
    this.taken.add(target.toLowerCase());
    this.notes += 1;
    return target;
  }

  /** `open` gives the file's bytes as a stream. Answers where the file now is. */
  async file(rel, size, open, when) {
    const ext = path.posix.extname(rel);
    const stem = rel.slice(0, rel.length - ext.length);
    let target = rel;
    for (let n = 2; ; n++) {
      const abs = resolveInside(VAULT_DIR, target);
      const stat = await fsp.stat(abs).catch(() => null);
      if (!stat) break;
      if (stat.size === size) {
        this.same += 1; // the same file was brought in before
        return target;
      }
      target = `${stem}-${n}${ext}`;
    }
    const abs = resolveInside(VAULT_DIR, target);
    await ensureDir(path.dirname(abs));
    const temp = `${abs}.${randomId(4)}.part`;
    try {
      await pipeline(await open(), fs.createWriteStream(temp));
      await fsp.rename(temp, abs);
    } catch (err) {
      await fsp.rm(temp, { force: true });
      throw err;
    }
    if (when) await fsp.utimes(abs, when, when).catch(() => {});
    if (target !== rel) this.renamed += 1;
    this.files += 1;
    return target;
  }

  result() {
    return { notes: this.notes, files: this.files, same: this.same, renamed: this.renamed };
  }
}

/**
 * Pictures and files in imported notes point to where they now are. Obsidian's ![[picture.png]] and
 * Markdown's ![](images/picture.png), relative to the note or to the vault, both become Brain Vault embeds.
 */
function relink(body, noteRel, moved, byName) {
  const dir = path.posix.dirname(noteRel);
  const find = (raw) => {
    let target = String(raw).trim().replace(/^<|>$/g, '');
    try {
      target = decodeURI(target);
    } catch {
      /* keep it as written */
    }
    const plain = path.posix.normalize(target.replace(/^\.?\//, ''));
    // Next to the note, from the top of the vault, and (Brain Vault's own rule for ![[name]]) in attachments/.
    for (const candidate of [path.posix.normalize(path.posix.join(dir, target)), plain, `${ATTACHMENTS}/${plain}`]) {
      const hit = moved.get(candidate) || moved.get(candidate.toLowerCase());
      if (hit) return hit;
    }
    return byName.get(path.posix.basename(target).toLowerCase()) || null;
  };
  return body
    .replace(/!\[\[([^\]|#\n]+)(?:#[^\]|\n]*)?(?:\|[^\]\n]*)?\]\]/g, (m, target) => {
      const hit = find(target);
      return hit ? `![](${encodePath(hit)})` : m;
    })
    .replace(/!\[([^\]\n]*)\]\(\s*<?([^)\s>]+)>?(\s+"[^"]*")?\s*\)/g, (m, alt, src) => {
      if (/^[a-z][a-z0-9+.-]*:/i.test(src)) return m; // on the web
      const hit = find(src);
      return hit && encodePath(hit) !== src ? `![${alt}](${encodePath(hit)})` : m;
    });
}

const readStream = (stream) =>
  new Promise((resolve, reject) => {
    const chunks = [];
    stream.on('data', (c) => chunks.push(c));
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
  });

const asNoteText = (buffer) => buffer.toString('utf8').replace(/^﻿/, '').replace(/\r\n/g, '\n');

async function importZip(abs, writer) {
  let zip;
  try {
    zip = await yauzl.openPromise(abs, { autoClose: false, strictFileNames: false, decodeStrings: true, validateEntrySizes: true });
  } catch {
    throw bad('That ZIP file could not be opened. Download it again and try once more.');
  }
  try {
    const entries = [];
    let total = 0;
    try {
      for await (const entry of zip.eachEntry()) {
        const name = entry.fileName.replace(/\\/g, '/');
        if (name.endsWith('/')) continue; // a folder
        const parts = name.split('/').filter(Boolean);
        // Hidden things (.obsidian settings, .DS_Store, .trash) and the Mac's extra folder stay out.
        if (parts.length === 0 || parts.some((p) => p.startsWith('.') || p === '__MACOSX' || p === '..')) continue;
        if (entries.length >= MAX_ENTRIES) throw bad(`That ZIP holds more than ${MAX_ENTRIES.toLocaleString('en')} files. Split it into smaller ones.`);
        total += entry.uncompressedSize;
        if (total > MAX_BYTES) throw new HttpError(413, 'That ZIP unpacks to more than 2 GB. Split it into smaller ones.');
        entries.push({ entry, parts });
      }
    } catch (err) {
      if (err instanceof HttpError) throw err;
      // yauzl refuses names like ../../file or /etc/file, which would land outside the vault.
      if (/relative path|absolute path/i.test(String(err?.message))) throw bad('Some files in that ZIP point outside it, so nothing was brought in.');
      throw bad('That ZIP file is damaged or uses a kind of ZIP that cannot be read.');
    }
    if (entries.length === 0) throw bad('There is nothing in that ZIP to bring in.');

    // A download of a whole folder ("Brain Vault/…", "My Obsidian vault/…"): its contents go in, not the folder.
    const top = entries[0].parts[0];
    if (entries.every((e) => e.parts.length > 1 && e.parts[0] === top)) for (const e of entries) e.parts = e.parts.slice(1);

    const notes = [];
    const files = [];
    for (const e of entries) {
      const rel = e.parts.join('/');
      const ext = path.posix.extname(rel).toLowerCase();
      const inAttachments = e.parts[0] === ATTACHMENTS;
      if (!inAttachments && NOTE_EXT.has(ext) && e.entry.uncompressedSize <= MAX_NOTE_BYTES) notes.push({ ...e, rel });
      else files.push({ ...e, rel });
    }

    // Files first, so the notes can be pointed at where their pictures ended up.
    const moved = new Map();
    const byName = new Map();
    for (const f of files) {
      const clean = f.parts.map((p) => cleanPart(p)).join('/');
      const wanted = f.parts[0] === ATTACHMENTS ? clean : `${IMPORTED}/${clean}`;
      const placed = await writer.file(wanted, f.entry.uncompressedSize, () => zip.openReadStreamPromise(f.entry), f.entry.getLastModDate());
      moved.set(f.rel, placed);
      moved.set(f.rel.toLowerCase(), placed);
      const name = path.posix.basename(f.rel).toLowerCase();
      byName.set(name, byName.has(name) && byName.get(name) !== placed ? null : placed); // a name used twice cannot be guessed
    }

    for (const n of notes) {
      const folders = n.parts.slice(0, -1).map((p) => safeTitle(p, 80)).filter(Boolean);
      const ext = path.posix.extname(n.rel);
      const title = safeTitle(path.posix.basename(n.rel, ext), 200) || 'Imported note';
      const text = relink(asNoteText(await readStream(await zip.openReadStreamPromise(n.entry))), n.rel, moved, byName);
      // Every note sits in a folder; loose ones at the top go to the Inbox, like anything new.
      await writer.note([...(folders.length ? folders : [INBOX]), `${title}.md`].join('/'), text, n.entry.getLastModDate());
    }
  } finally {
    zip.close();
  }
}

let running = false;

/**
 * Bring in one uploaded file: a ZIP, or a Markdown or text file. Answers how many notes and
 * files came in, how many were already here, and how many got a new name to sit beside one.
 */
export async function importFile({ abs, name }) {
  if (running) throw new HttpError(409, 'An import is already running. Wait for it to finish.');
  running = true;
  try {
    const writer = new Writer(await vault.notePaths());
    const ext = path.extname(String(name)).toLowerCase();
    const head = Buffer.alloc(4);
    const fd = await fsp.open(abs, 'r');
    try {
      await fd.read(head, 0, 4, 0);
    } finally {
      await fd.close();
    }
    if (ext === '.zip' || head.toString('latin1') === 'PK\u0003\u0004') {
      await importZip(abs, writer);
    } else if (NOTE_EXT.has(ext)) {
      const { size } = await fsp.stat(abs);
      if (size > MAX_NOTE_BYTES) throw new HttpError(413, 'That file is too big to be a note (the limit is 10 MB).');
      const title = safeTitle(path.basename(String(name), ext), 200) || 'Imported note';
      await writer.note(`${INBOX}/${title}.md`, asNoteText(await fsp.readFile(abs)));
    } else {
      throw bad('Choose a ZIP file, or Markdown or text files.');
    }
    await vault.reload(); // read in everything that came, so it shows at once
    return writer.result();
  } finally {
    running = false;
  }
}
