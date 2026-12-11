import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

export class HttpError extends Error {
  constructor(status, message, extra) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

export const bad = (message, extra) => new HttpError(400, message, extra);
export const notFound = (message = 'Not found') => new HttpError(404, message);

/** Wrap an async route so thrown errors reach the error handler. */
export const route = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

export function randomId(bytes = 16) {
  return crypto.randomBytes(bytes).toString('base64url');
}

export function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

export async function ensureDir(dir) {
  await fsp.mkdir(dir, { recursive: true });
}

export async function exists(file) {
  try {
    await fsp.access(file);
    return true;
  } catch {
    return false;
  }
}

/** Write a file so a crash can never leave it half-written. */
export async function writeFileAtomic(file, data) {
  await ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    await fsp.writeFile(tmp, data);
    await fsp.rename(tmp, file);
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => {}); // a full disk leaves no half-written copy behind
    throw err;
  }
}

/**
 * A small JSON file store. Reads are cached but re-checked against the file's
 * modification time, so several server processes can share one file.
 */
export class JsonFile {
  constructor(file, fallback) {
    this.file = file;
    this.fallback = fallback;
    this.cache = null;
    this.mtime = -1;
    this.queue = Promise.resolve();
  }

  read() {
    let mtime = 0;
    try {
      mtime = fs.statSync(this.file).mtimeMs;
    } catch {
      mtime = 0;
    }
    if (this.cache === null || mtime !== this.mtime) {
      try {
        this.cache = mtime ? JSON.parse(fs.readFileSync(this.file, 'utf8')) : structuredClone(this.fallback);
      } catch (err) {
        // A file that cannot be read is put aside, not written over: what was in it can still be looked at.
        try {
          fs.copyFileSync(this.file, `${this.file}.broken-${Date.now()}`);
          console.error(`${path.basename(this.file)} could not be read (${err.message}); a copy was put aside.`);
        } catch {
          /* nothing to keep */
        }
        this.cache = structuredClone(this.fallback);
      }
      this.mtime = mtime;
    }
    return this.cache;
  }

  async write(value) {
    await writeFileAtomic(this.file, JSON.stringify(value, null, 2));
    this.cache = value;
    try {
      this.mtime = fs.statSync(this.file).mtimeMs;
    } catch {
      this.mtime = -1;
    }
  }

  /** Read, change in place, write back. One change at a time, so two quick changes cannot undo each other. */
  update(mutator) {
    const run = this.queue.then(async () => {
      const value = structuredClone(this.read());
      const result = await mutator(value);
      await this.write(value);
      return result;
    });
    this.queue = run.catch(() => {});
    return run;
  }
}

const pad = (n) => String(n).padStart(2, '0');

export function localDate(d = new Date()) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function localStamp(d = new Date()) {
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

export function friendlyDateTime(d = new Date()) {
  return `${localDate(d)} ${pad(d.getHours())}.${pad(d.getMinutes())}`;
}

/** Turn any text into a safe note title / file name (no extension). */
export function safeTitle(text, max = 80) {
  let t = String(text ?? '')
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/[\\/:*?"<>|#^[\]]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+/, '') // no hidden files: ". . name" loses its dots too
    .trim();
  if (t.length > max) t = t.slice(0, max).trim();
  return t.replace(/[. ]+$/, '');
}

/** Safe file name for attachments: no spaces, keeps the extension. */
export function safeFileName(name) {
  const raw = String(name ?? 'file').normalize('NFC');
  const ext = path.extname(raw).toLowerCase().replace(/[^.a-z0-9]/g, '').slice(0, 12);
  const base = path
    .basename(raw, path.extname(raw))
    .replace(/[^\p{L}\p{N}_-]+/gu, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 60);
  return `${base || 'file'}${ext}`;
}

/** Resolve a vault-relative path and refuse anything that escapes the root. */
export function resolveInside(root, relative) {
  const rel = String(relative ?? '').replace(/\\/g, '/');
  if (rel.includes('\0')) throw bad('Invalid path');
  const abs = path.resolve(root, rel);
  if (abs !== root && !abs.startsWith(root + path.sep)) throw bad('Invalid path');
  return abs;
}

export function toPosix(p) {
  return p.split(path.sep).join('/');
}

const IMAGE = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'avif', 'heic', 'heif', 'bmp', 'svg']);
const AUDIO = new Set(['mp3', 'm4a', 'm4b', 'm4r', 'aac', 'wav', 'ogg', 'oga', 'opus', 'weba', 'flac', 'caf', 'amr', 'aiff', 'aif', 'wma', 'mp2', '3ga']);
const VIDEO = new Set(['mp4', 'm4v', 'mov', 'webm', 'mkv', 'avi', 'ogv', '3gp', 'wmv', 'flv', 'ts']);

/** image | audio | video | file */
export function mediaKind(fileName) {
  const ext = path.extname(String(fileName)).slice(1).toLowerCase();
  if (IMAGE.has(ext)) return 'image';
  if (AUDIO.has(ext)) return 'audio';
  if (VIDEO.has(ext)) return 'video';
  return 'file';
}

const MIME_EXT = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/heic': '.heic',
  'image/heif': '.heif',
  'image/avif': '.avif',
  'image/svg+xml': '.svg',
  'audio/mpeg': '.mp3',
  'audio/mp4': '.m4a',
  'audio/x-m4a': '.m4a',
  'audio/aac': '.aac',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
  'audio/ogg': '.ogg',
  'audio/opus': '.opus',
  'audio/flac': '.flac',
  'audio/aiff': '.aiff',
  'audio/x-aiff': '.aiff',
  'audio/webm': '.weba',
  'video/mp4': '.mp4',
  'video/quicktime': '.mov',
  'video/webm': '.webm',
  'video/x-matroska': '.mkv',
  'video/x-msvideo': '.avi',
  'application/pdf': '.pdf',
  'text/plain': '.txt',
};

/** Pick a file extension from a MIME type when the name has none. */
export function extensionForMime(mime) {
  const clean = String(mime ?? '').split(';')[0].trim().toLowerCase();
  return MIME_EXT[clean] || '';
}

/** Strip accents and lowercase so "gramata" finds "grāmata". */
export function fold(text) {
  return String(text ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase();
}

export async function walk(dir, { skip = () => false } = {}, base = dir, out = []) {
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const abs = path.join(dir, entry.name);
    const rel = toPosix(path.relative(base, abs));
    if (skip(rel, entry)) continue;
    if (entry.isDirectory()) await walk(abs, { skip }, base, out);
    else if (entry.isFile()) out.push({ abs, rel });
  }
  return out;
}
