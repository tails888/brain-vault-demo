import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { ATTACHMENTS, CHUNK_BYTES, MAX_UPLOAD_BYTES, UPLOAD_TMP_DIR, VAULT_DIR } from './config.js';
import { HttpError, bad, ensureDir, extensionForMime, localStamp, mediaKind, notFound, randomId, safeFileName, walk } from './util.js';

/** Where a new attachment goes: attachments/2026-12/20261209-181605-photo.jpg */
async function attachmentPath(originalName, mime) {
  let name = safeFileName(originalName || 'file');
  if (!path.extname(name)) name += extensionForMime(mime);
  const now = new Date();
  const month = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  const dir = path.join(VAULT_DIR, ATTACHMENTS, month);
  await ensureDir(dir);
  const ext = path.extname(name);
  const base = path.basename(name, ext);
  // The name is taken on disk at once (an empty file), so two files with the same name in the same second never share it.
  for (let n = 1; ; n++) {
    const file = `${localStamp(now)}-${base}${n > 1 ? `-${n}` : ''}${ext}`;
    try {
      await (await fsp.open(path.join(dir, file), 'wx')).close();
      return { abs: path.join(dir, file), rel: `${ATTACHMENTS}/${month}/${file}` };
    } catch (err) {
      if (err.code !== 'EEXIST' || n > 500) throw err;
    }
  }
}

function describe(rel, size) {
  return { path: rel, kind: mediaKind(rel), size, name: path.basename(rel) };
}

/** Save a whole file from a stream in one go (small files, shares, shortcuts). */
export async function saveStream(stream, originalName, mime) {
  const { abs, rel } = await attachmentPath(originalName, mime);
  let size = 0;
  stream.on('data', (chunk) => {
    size += chunk.length;
    if (size > MAX_UPLOAD_BYTES) stream.destroy(new HttpError(413, 'That file is too big (the limit is 500 MB).'));
  });
  try {
    await pipeline(stream, fs.createWriteStream(abs));
  } catch (err) {
    await fsp.rm(abs, { force: true });
    throw err;
  }
  if (size === 0) {
    await fsp.rm(abs, { force: true });
    throw bad('That file was empty.');
  }
  return describe(rel, size);
}

/* ---------- resumable uploads for big files ---------- */

const partFile = (id) => path.join(UPLOAD_TMP_DIR, `${id}.part`);
const metaFile = (id) => path.join(UPLOAD_TMP_DIR, `${id}.json`);

function checkId(id) {
  if (!/^[\w-]{8,40}$/.test(String(id))) throw bad('Invalid upload');
  return String(id);
}

async function readMeta(id) {
  try {
    return JSON.parse(await fsp.readFile(metaFile(checkId(id)), 'utf8'));
  } catch {
    throw notFound('That upload has expired. Please try again.');
  }
}

async function currentOffset(id) {
  try {
    return (await fsp.stat(partFile(id))).size;
  } catch {
    return 0;
  }
}

export async function startUpload({ name, size, type }) {
  const total = Number(size);
  if (!Number.isFinite(total) || total <= 0) throw bad('That file was empty.');
  if (total > MAX_UPLOAD_BYTES) throw new HttpError(413, 'That file is too big (the limit is 500 MB).');
  await ensureDir(UPLOAD_TMP_DIR);
  const id = randomId(12);
  await fsp.writeFile(metaFile(id), JSON.stringify({ name: String(name || 'file').slice(0, 200), size: total, type: String(type || ''), started: Date.now() }));
  await fsp.writeFile(partFile(id), '');
  return { id, chunkSize: CHUNK_BYTES, offset: 0 };
}

export async function uploadStatus(id) {
  const meta = await readMeta(id);
  return { id, offset: await currentOffset(id), size: meta.size };
}

export async function appendChunk(id, offset, stream) {
  const meta = await readMeta(id);
  const have = await currentOffset(id);
  if (Number(offset) !== have) throw new HttpError(409, 'Upload is out of step.', { offset: have });
  let received = 0;
  stream.on('data', (chunk) => {
    received += chunk.length;
    if (have + received > meta.size) stream.destroy(new HttpError(413, 'More data than expected.'));
  });
  try {
    await pipeline(stream, fs.createWriteStream(partFile(id), { flags: 'a' }));
  } catch (err) {
    // Cut back to the last good position so the client can resume cleanly.
    await fsp.truncate(partFile(id), have).catch(() => {});
    throw err;
  }
  return { id, offset: have + received, size: meta.size };
}

export async function finishUpload(id) {
  const meta = await readMeta(id);
  const have = await currentOffset(id);
  if (have !== meta.size) throw new HttpError(409, 'Upload is not complete yet.', { offset: have });
  const { abs, rel } = await attachmentPath(meta.name, meta.type);
  try {
    await fsp.rename(partFile(id), abs);
  } catch (err) {
    await fsp.rm(abs, { force: true });
    throw err;
  }
  await fsp.rm(metaFile(id), { force: true });
  return describe(rel, meta.size);
}

/**
 * A finished upload that is not kept as a file in the vault (something to import). Answers where it
 * is, to read, and `done` to throw it away afterwards. Left behind, it goes with the stale uploads.
 */
export async function takeUpload(id) {
  const meta = await readMeta(id);
  const have = await currentOffset(id);
  if (have !== meta.size) throw new HttpError(409, 'Upload is not complete yet.', { offset: have });
  const abs = path.join(UPLOAD_TMP_DIR, `${checkId(id)}.import`);
  await fsp.rename(partFile(id), abs);
  await fsp.rm(metaFile(id), { force: true });
  return { abs, name: meta.name, size: meta.size, done: () => fsp.rm(abs, { force: true }) };
}

/** Remove unfinished uploads older than two days. */
export async function cleanStaleUploads() {
  let entries = [];
  try {
    entries = await fsp.readdir(UPLOAD_TMP_DIR);
  } catch {
    return;
  }
  const cutoff = Date.now() - 48 * 60 * 60 * 1000;
  for (const name of entries) {
    const file = path.join(UPLOAD_TMP_DIR, name);
    try {
      if ((await fsp.stat(file)).mtimeMs < cutoff) await fsp.rm(file, { force: true });
    } catch {
      /* already gone */
    }
  }
}

let storageCache = { at: 0, value: null };

/** How much space saved files use (cached for a minute). */
export async function storageUsed() {
  if (storageCache.value && Date.now() - storageCache.at < 60_000) return storageCache.value;
  const files = await walk(path.join(VAULT_DIR, ATTACHMENTS));
  let bytes = 0;
  for (const { abs } of files) {
    try {
      bytes += (await fsp.stat(abs)).size;
    } catch {
      /* skip */
    }
  }
  storageCache = { at: Date.now(), value: { files: files.length, bytes } };
  return storageCache.value;
}
