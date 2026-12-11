import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import busboy from 'busboy';
import express from 'express';
import * as agentFiles from './agentfiles.js';
import * as agents from './agents.js';
import * as articles from './articles.js';
import * as auth from './auth.js';
import * as backup from './backup.js';
import { APP_ROOT, ATTACHMENTS, DATA_DIR, DEMO_MODE, IS_PROD, MAX_UPLOAD_BYTES, PORT, SYSTEM_DIR, TRASH_DIR, UPLOAD_TMP_DIR, VAULT_DIR } from './config.js';
import * as demo from './demo.js';
import * as filetext from './filetext.js';
import * as mcp from './mcp.js';
import * as meaning from './meaning.js';
import * as passkeys from './passkeys.js';
import * as memory from './memory.js';
import * as reminders from './reminders.js';
import * as shares from './shares.js';
import * as snapshots from './snapshots.js';
import * as speech from './speech.js';
import * as thumbs from './thumbs.js';
import * as uploads from './uploads.js';
import { HttpError, JsonFile, bad, ensureDir, exists, mediaKind, notFound, resolveInside, route } from './util.js';
import * as vault from './vault.js';

/*
 * One failed piece of background work (a full disk while a file is saved, a process the host would not start)
 * is written to the log, and the server goes on. Notes are written whole or not at all, so nothing is left
 * half-done by carrying on.
 */
process.on('unhandledRejection', (err) => {
  console.error('A background task failed:', err instanceof Error ? err.stack || err.message : err);
});
process.on('uncaughtException', (err) => {
  console.error('Unexpected error (the server keeps running):', err?.stack || err);
});

const DIST = path.join(APP_ROOT, 'dist');
const VERSION = JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'package.json'), 'utf8')).version;

const app = express();
app.set('trust proxy', true);
app.disable('x-powered-by');
app.disable('etag');

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('X-Frame-Options', 'DENY');
  next();
});
// AI agents (Claude, ChatGPT, Claude Code) reach /mcp and the OAuth addresses from anywhere. They prove who
// they are with a key or a one-time code, never with the browser's sign-in, so the cookie is dropped here.
app.use((req, res, next) => {
  if (!agents.AGENT_PATHS.test(req.path)) return next();
  delete req.headers.cookie;
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Expose-Headers', 'WWW-Authenticate, Mcp-Session-Id, Mcp-Protocol-Version');
  if (req.method === 'OPTIONS') {
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Mcp-Protocol-Version, Mcp-Session-Id, Last-Event-ID');
    res.setHeader('Access-Control-Max-Age', '600');
    res.status(204).end();
    return;
  }
  next();
});
app.use(auth.sameOriginOnly);

const DEMO_BLOCKED_API =
  /^\/(setup|login|logout|password|passkeys|sessions|agents|tokens|agent|attachments|uploads|import|backup|copies|shares|reminders)(\/|$)/;

const json = express.json({ limit: '8mb' });
const api = express.Router();
app.use('/api', (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  if (DEMO_MODE) {
    if (DEMO_BLOCKED_API.test(req.path)) return next(new HttpError(403, 'Disabled in public demo mode.'));
    if (req.method !== 'GET' && req.method !== 'HEAD' && /^\/(settings|filetext|speech|note\/share)(\/|$)/.test(req.path)) {
      return next(new HttpError(403, 'Disabled in public demo mode.'));
    }
  }
  next();
}, api);

if (DEMO_MODE) {
  app.use(['/mcp', '/oauth', '/share'], (_req, _res, next) => next(new HttpError(403, 'Disabled in public demo mode.')));
}

/* ---------- open endpoints ---------- */

api.get('/health', route(async (req, res) => {
  let writable = false;
  try {
    await ensureDir(SYSTEM_DIR);
    await fsp.access(SYSTEM_DIR, fs.constants.W_OK);
    writable = true;
  } catch {
    writable = false;
  }
  res.json({ ok: writable, app: 'brain-vault', version: VERSION, storage: writable ? 'ready' : 'not writable', previews: await thumbs.available(), speech: await speech.available(), meaning: meaning.status().available });
}));

api.get('/session', (req, res) => {
  res.json({ setUp: auth.isSetUp(), signedIn: auth.isSignedIn(req), needsCode: !auth.isSetUp() && auth.setupNeedsCode(), passkey: !DEMO_MODE && passkeys.any(), demo: DEMO_MODE });
});

api.post('/setup', json, route(async (req, res) => {
  await auth.setUp(req.body?.password, req.body?.code);
  await auth.createSession(res, req);
  res.json({ ok: true });
}));

api.post('/login', json, route(async (req, res) => {
  if (!auth.isSetUp()) throw new HttpError(409, 'This vault has no password yet.');
  await auth.logIn(req.body?.password, req.ip || 'unknown');
  await auth.createSession(res, req);
  res.json({ ok: true });
}));

/** Signing in with Face ID, a fingerprint or the screen lock, on a device that was added in Settings. */
api.post('/login/passkey/options', json, route(async (req, res) => {
  auth.tries.check(req.ip || 'unknown');
  res.json(await passkeys.startSignIn(req));
}));
api.post('/login/passkey', json, route(async (req, res) => {
  const ip = req.ip || 'unknown';
  auth.tries.check(ip);
  if (!(await passkeys.finishSignIn(req.body?.ticket, req.body?.response))) {
    auth.tries.failed(ip);
    throw new HttpError(401, 'That did not work. Try again, or sign in with the password.');
  }
  auth.tries.good(ip);
  await auth.createSession(res, req, 'passkey');
  res.json({ ok: true });
}));

api.post('/logout', route(async (req, res) => {
  await auth.destroySession(req, res);
  res.json({ ok: true });
}));

/* ---------- capture: browser session OR a phone capture token ---------- */

/** Read a multipart form: text fields into an object, files saved as attachments. */
const TEXT_UPLOAD = /^text\/(plain|uri-list)\b/i;
const TEXT_NAME = /\.(txt|url|webloc)$/i;

/**
 * The iPhone shortcut sends whatever was shared as one "file". When that is
 * really just text or a link, keep it as the note's text, not as a file.
 */
async function streamToText(stream, name) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size <= 1024 * 1024) chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (/\.(url|webloc)$/i.test(name || '')) return /https?:\/\/[^\s<"]+/.exec(text)?.[0] || text;
  return text;
}

const PAGE_UPLOAD = /^(text\/html|application\/xhtml\+xml|application\/x-webarchive)\b/i;
const PAGE_NAME = /\.(html?|xhtml|webarchive)$/i;

/** Read a small upload fully into memory (anything past the cap is dropped). */
async function streamToBuffer(stream, cap = 20 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size <= cap) chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function pageTitle(buffer) {
  const head = buffer.subarray(0, 512 * 1024).toString('utf8');
  const match = /<title[^>]*>([^<]{1,300})<\/title>/i.exec(head);
  if (!match) return '';
  return match[1]
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** The address a saved web page gives for itself, if any. */
function pageLink(buffer) {
  const head = buffer.subarray(0, 512 * 1024).toString('utf8');
  const tag =
    /<link\b[^>]*\brel=["']?canonical["']?[^>]*>/i.exec(head)?.[0] ||
    /<meta\b[^>]*\bproperty=["']?og:url["']?[^>]*>/i.exec(head)?.[0] ||
    '';
  const value = /\b(?:href|content)=["']([^"']+)["']/i.exec(tag)?.[1] || '';
  return /^https?:\/\//i.test(value) ? value.replace(/&amp;/g, '&') : '';
}

/** The first real web link in a form field (the phone may also send file:// addresses). */
function firstWebLink(value) {
  return /https?:\/\/[^\s<>"]+/i.exec(String(value ?? ''))?.[0] || '';
}

function readForm(req, { textFiles = false } = {}) {
  return new Promise((resolve, reject) => {
    let bb;
    try {
      bb = busboy({ headers: req.headers, limits: { fileSize: MAX_UPLOAD_BYTES, files: 30, fields: 30, fieldSize: 2 * 1024 * 1024 } });
    } catch {
      reject(bad('Could not read that upload.'));
      return;
    }
    const fields = {};
    const saving = [];
    const pages = []; // web pages the phone sent as files: kept only if no link came with them
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    // Files of a form that never arrives whole are not kept: they would sit in the vault shown by no note.
    const dropSaved = () =>
      Promise.allSettled(saving).then((results) => {
        for (const r of results) if (r.status === 'fulfilled' && r.value?.path) fsp.rm(resolveInside(VAULT_DIR, r.value.path), { force: true }).catch(() => {});
      });
    const keep = (promise) => {
      promise.catch(() => {}); // a failure is answered below, once the form is read: never left unhandled meanwhile
      saving.push(promise);
    };
    // The phone lost its connection half-way: stop reading, and throw away what came of it.
    req.on('close', () => {
      if (req.complete || settled) return;
      const err = bad('The upload was cut off. Please try again.');
      bb.destroy(err);
      fail(err);
      dropSaved();
    });
    bb.on('field', (name, value) => {
      fields[name] = value;
    });
    bb.on('file', (name, stream, info) => {
      if (!info.filename && !info.mimeType) {
        stream.resume();
        return;
      }
      if (textFiles && (TEXT_UPLOAD.test(info.mimeType || '') || TEXT_NAME.test(info.filename || ''))) {
        keep(
          streamToText(stream, info.filename).then((text) => {
            if (text) fields.text = fields.text ? `${fields.text}\n\n${text}` : text;
            return null;
          }),
        );
        return;
      }
      if (textFiles && (PAGE_UPLOAD.test(info.mimeType || '') || PAGE_NAME.test(info.filename || ''))) {
        keep(
          streamToBuffer(stream).then((buffer) => {
            pages.push({ buffer, name: info.filename || 'page.html', mime: info.mimeType });
            return null;
          }),
        );
        return;
      }
      keep(
        uploads.saveStream(stream, info.filename || 'file', info.mimeType).catch((err) => {
          stream.resume();
          if (err instanceof HttpError && err.status === 400) return null; // empty file field
          throw err;
        }),
      );
    });
    bb.on('error', (err) => {
      fail(err);
      dropSaved();
    });
    bb.on('close', () => {
      if (settled) return;
      Promise.all(saving)
        .then(async (files) => {
          const kept = files.filter(Boolean);
          if (textFiles) {
            // Sharing a web page from the phone: keep the link and the page's name, not a copy of its code.
            fields.url = firstWebLink(fields.url);
            for (const page of pages) {
              if (!fields.url) fields.url = pageLink(page.buffer); // the page usually says where it lives
              if (fields.url) {
                if (!fields.title) fields.title = pageTitle(page.buffer);
              } else if (page.buffer.length > 0) {
                kept.push(await uploads.saveStream(Readable.from([page.buffer]), page.name, page.mime));
              }
            }
          }
          settled = true;
          resolve({ fields, files: kept });
        })
        .catch((err) => {
          fail(err);
          dropSaved();
        });
    });
    req.pipe(bb);
  });
}

async function keepExistingAttachments(list) {
  const out = [];
  for (const item of Array.isArray(list) ? list : []) {
    const rel = typeof item === 'string' ? item : item?.path;
    if (typeof rel !== 'string' || !rel.startsWith(`${ATTACHMENTS}/`)) continue;
    if (await exists(resolveInside(VAULT_DIR, rel))) out.push(rel);
  }
  return out;
}

function splitTags(value) {
  if (Array.isArray(value)) return value;
  return String(value ?? '').split(/[,\s]+/).filter(Boolean);
}

/*
 * A note sent twice is saved once. On a weak connection the phone may not hear that a note arrived and send it
 * again later; each note carries an id the phone made for it, and an id seen in the last two weeks gets back
 * the note it made the first time.
 */
const sentCaptures = new JsonFile(path.join(SYSTEM_DIR, 'captures.json'), { seen: {} });
const capturing = new Map(); // id -> the save under way
const CAPTURE_MEMORY_MS = 14 * 24 * 60 * 60 * 1000;

function captureOnce(clientId, work) {
  const id = typeof clientId === 'string' && /^[\w-]{8,64}$/.test(clientId) ? clientId : null;
  if (!id) return work();
  if (capturing.has(id)) return capturing.get(id);
  const run = (async () => {
    const earlier = sentCaptures.read().seen?.[id];
    if (earlier?.path && (await vault.hasNote(earlier.path))) {
      const [note] = await vault.summariesOf([earlier.path]);
      if (note) return { ...note, repeated: true };
    }
    const note = await work();
    const now = Date.now();
    await sentCaptures
      .update((state) => {
        state.seen ||= {};
        for (const [key, value] of Object.entries(state.seen)) if (now - value.at > CAPTURE_MEMORY_MS) delete state.seen[key];
        state.seen[id] = { path: note.path, at: now };
      })
      .catch(() => {});
    return note;
  })().finally(() => capturing.delete(id));
  capturing.set(id, run);
  return run;
}

async function capture({ text, title, url, tags, attachments, folder, source, article }) {
  let content = String(text ?? '').trim();
  const link = String(url ?? '').trim();
  if (link && !content.includes(link)) content = content ? `${content}\n\n${link}` : link;
  if (!content && attachments.length === 0 && !String(title ?? '').trim()) throw bad('There was nothing to save.');
  // A note that is nothing but a web link counts as "saved from" that link.
  const only = /^(https?:\/\/\S+)$/i.exec(content.replace(/(^|\s)#[\p{L}\p{N}_/-]+/gu, ' ').trim())?.[1];
  const from = String(source || link || only || '').trim();
  const note = await vault.createNote({
    title,
    content,
    tags: splitTags(tags),
    attachments,
    folder: folder || undefined,
    source: from || null,
  });
  backup.markDirty();
  for (const rel of attachments) filetext.enqueue(rel); // read the words in photos and documents, in the background
  // Keep the article's text too, so the note outlives the page. Runs after the answer has gone out.
  note.fetching = /^https?:\/\//i.test(from) && articles.autoEnabled() && article !== false;
  if (note.fetching) articles.queueFor(note.path, (result) => result.saved && backup.markDirty());
  return note;
}

api.post('/capture', auth.requireSessionOrToken, json, route(async (req, res) => {
  if (req.is('multipart/form-data')) {
    const { fields, files } = await readForm(req, { textFiles: Boolean(req.viaToken) });
    const note = await captureOnce(fields.clientId, () => capture({ ...fields, attachments: files.map((f) => f.path) }));
    // Sent again: the files came twice too, and the first copies are the ones the note shows.
    if (note.repeated) for (const f of files) await fsp.rm(resolveInside(VAULT_DIR, f.path), { force: true }).catch(() => {});
    res.json({ ok: true, note, message: 'Saved to Brain Vault' });
    return;
  }
  const body = req.body || {};
  const attachments = await keepExistingAttachments(body.attachments);
  const note = await captureOnce(body.clientId, () => capture({ ...body, attachments, folder: req.viaToken ? undefined : body.folder }));
  res.json({ ok: true, note });
}));

/** Small files in one request. */
api.post('/attachments', auth.requireSessionOrToken, route(async (req, res) => {
  const saved = await uploads.saveStream(req, String(req.query.name || 'file'), String(req.query.type || req.get('content-type') || ''));
  filetext.enqueue(saved.path);
  res.json(saved);
}));

/** Signed-in browser, capture key, or an AI agent that may write (agents send big files in pieces too). */
function sessionTokenOrWriter(req, res, next) {
  const agent = agents.agentFor(req);
  if (!agent) return auth.requireSessionOrToken(req, res, next);
  if (!agent.write) return next(new HttpError(403, 'This agent may only read. Allow writing for it in Brain Vault → Settings → AI agents.'));
  req.agent = agent;
  next();
}

/** Big files in resumable pieces. */
api.post('/uploads', sessionTokenOrWriter, json, route(async (req, res) => {
  res.json(await uploads.startUpload(req.body || {}));
}));
api.get('/uploads/:id', sessionTokenOrWriter, route(async (req, res) => {
  res.json(await uploads.uploadStatus(req.params.id));
}));
api.put('/uploads/:id', sessionTokenOrWriter, route(async (req, res) => {
  res.json(await uploads.appendChunk(req.params.id, req.query.offset, req));
}));
api.post('/uploads/:id/finish', sessionTokenOrWriter, route(async (req, res) => {
  const saved = await uploads.finishUpload(req.params.id);
  filetext.enqueue(saved.path);
  res.json(saved);
}));

/* ---------- files for AI agents: an agent key (Authorization: Bearer bva_…) or a link an agent was given ---------- */

/** The agent behind a request. Writing needs the owner's permission. */
function needAgent(write = false) {
  return (req, res, next) => {
    const agent = agents.agentFor(req);
    if (!agent) return next(new HttpError(401, 'Send an agent key: Authorization: Bearer bva_… (Brain Vault → Settings → AI agents).'));
    if (write && !agent.write) return next(new HttpError(403, 'This agent may only read. Allow writing for it in Brain Vault → Settings → AI agents.'));
    req.agent = agent;
    next();
  };
}

const agentStillThere = (id) => Boolean(agents.agentById(id));
const agentMayWrite = (id) => Boolean(agents.agentById(id)?.write);

/** One upload or a form with files: saved, and described. A raw upload is named by the link, the address or ?name=. */
async function receiveFiles(req, name) {
  if (req.is('multipart/form-data')) {
    const { fields, files } = await readForm(req);
    if (!files.length) throw bad('The form had no file in it.');
    return { files, text: typeof fields.text === 'string' ? fields.text : '', title: typeof fields.title === 'string' ? fields.title : '' };
  }
  const type = String(req.get('content-type') || '').split(';')[0].trim().toLowerCase();
  const given = name || req.params.name || req.query.name || /filename\*?=(?:UTF-8'')?"?([^";]+)/i.exec(req.get('content-disposition') || '')?.[1];
  let clean = 'file';
  try {
    clean = decodeURIComponent(String(given || 'file'));
  } catch {
    clean = String(given || 'file');
  }
  const saved = await agentFiles.saveStream(req, clean, /^(application\/octet-stream|application\/x-www-form-urlencoded)$/.test(type) ? '' : type);
  return { files: [saved], text: '', title: path.parse(clean).name };
}

const fileLine = (origin) => (f) => ({ path: f.path, name: f.name, kind: f.kind, bytes: f.size, size: agentFiles.sizeText(f.size), url: `${origin}/api/agent/files/${f.path}` });

/** Every saved file: ?kind=image|audio|video|file, ?q=words, ?limit=, ?offset= */
api.get('/agent/files', needAgent(), route(async (req, res) => {
  const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 100));
  const offset = Math.max(0, Number(req.query.offset) || 0);
  const kind = ['image', 'audio', 'video', 'file'].includes(String(req.query.kind)) ? String(req.query.kind) : undefined;
  const list = await agentFiles.listFiles({ kind, query: req.query.q, limit, offset });
  const origin = publicOrigin(req);
  res.json({ ...list, files: list.files.map((f) => ({ ...f, url: `${origin}/api/agent/files/${f.path}` })) });
}));

/** One saved file itself. ?size=large gives a 1600 px copy of a photo; ?info=1 gives its details and the text read out of it. */
api.get(/^\/agent\/files\/(attachments\/.+)$/, needAgent(), route(async (req, res, next) => {
  const rel = agentFiles.filePath(req.params[0]);
  if (req.query.info) {
    const { details } = await agentFiles.fileInfo(rel);
    res.json(details);
    return;
  }
  sendSaved(req, res, next, rel, req.query.size, 'private, no-store');
}));

/** Save a file (the raw bytes as the body, or a form with files) and show it in a note: ?note=Inbox/X.md, or ?title=&folder=&text=&tags= for a new one. */
api.post('/agent/files', needAgent(true), route(async (req, res) => {
  const got = await receiveFiles(req, req.query.name);
  const spec = agentFiles.cleanSpec({ ...req.query, text: [req.query.text, got.text].filter(Boolean).join('\n\n') });
  if (!spec.note && !spec.title && got.files.length === 1) spec.title = got.title || path.parse(got.files[0].name).name.replace(/^\d{8}-\d{6}-/, '');
  const note = await agentFiles.attach(got.files.map((f) => f.path), spec);
  backup.markDirty();
  res.json({ ok: true, files: got.files.map(fileLine(publicOrigin(req))), note });
}));

/** Show files that are already saved (from /api/uploads/…/finish) in a note. JSON: { files: [paths], note | title, folder, text, tags }. */
api.post('/agent/attach', needAgent(true), json, route(async (req, res) => {
  const body = req.body || {};
  const note = await agentFiles.attach(Array.isArray(body.files) ? body.files.map((f) => (typeof f === 'string' ? f : f?.path)) : [], agentFiles.cleanSpec(body));
  backup.markDirty();
  res.json({ ok: true, note });
}));

/** A download link an agent was given (read_file): works without a key for an hour. */
api.get('/agent/download/:id{/:name}', route(async (req, res, next) => {
  const rel = agentFiles.useDownloadLink(req.params.id, agentStillThere);
  res.set('X-Robots-Tag', 'noindex, nofollow');
  sendSaved(req, res, next, rel, req.query.size, 'private, no-store');
}));

/** An upload link an agent was given (create_upload_link): takes one file, once, within an hour. */
const uploadByLink = route(async (req, res) => {
  const link = await agentFiles.takeUploadLink(req.params.id, agentMayWrite);
  let got;
  try {
    got = await receiveFiles(req, link.spec?.name);
  } catch (err) {
    await agentFiles.returnUploadLink(req.params.id, link).catch(() => {});
    throw err;
  }
  const spec = { ...link.spec };
  if (got.text) spec.text = [spec.text, got.text].filter(Boolean).join('\n\n');
  if (!spec.note && !spec.title && got.files.length === 1) spec.title = got.title || path.parse(got.files[0].name).name.replace(/^\d{8}-\d{6}-/, '');
  const note = await agentFiles.attach(got.files.map((f) => f.path), spec);
  backup.markDirty();
  res.json({ ok: true, files: got.files.map((f) => ({ path: f.path, kind: f.kind, size: agentFiles.sizeText(f.size) })), note });
});
api.put('/agent/upload/:id{/:name}', uploadByLink);
api.post('/agent/upload/:id{/:name}', uploadByLink);

/* ---------- everything below needs a signed-in browser ---------- */

api.use(auth.requireSession);
api.use((req, res, next) => {
  backup.catchUpBackup();
  next();
});
api.use(json);

const needPath = (value) => {
  if (typeof value !== 'string' || !value) throw bad('Missing note.');
  return value;
};

/** Devices that may sign in with Face ID or a fingerprint. Adding one asks for the password again. */
api.get('/passkeys', (req, res) => res.json(passkeys.list()));
api.post('/passkeys/options', route(async (req, res) => {
  await auth.confirmPassword(req.body?.password, req.ip || 'unknown');
  res.json(await passkeys.startAdding(req));
}));
api.post('/passkeys', route(async (req, res) => {
  res.json(await passkeys.finishAdding(req, req.body?.ticket, req.body?.response));
}));
api.delete('/passkeys/:id', route(async (req, res) => {
  res.json(await passkeys.remove(req.params.id));
}));

/** The devices that are signed in, and signing one of them out. */
api.get('/sessions', (req, res) => res.json(auth.listSessions(req)));
api.delete('/sessions/:id', route(async (req, res) => {
  await auth.endSession(String(req.params.id));
  res.json(auth.listSessions(req));
}));

api.post('/password', route(async (req, res) => {
  await auth.changePassword(req.body?.current, req.body?.next);
  await auth.createSession(res, req);
  res.json({ ok: true });
}));

api.get('/notes', route(async (req, res) => {
  const { folder, tag, type, site } = req.query;
  res.json(
    await vault.listNotes({
      folder: typeof folder === 'string' ? folder : undefined,
      tag: typeof tag === 'string' ? tag : undefined,
      type: typeof type === 'string' ? type : undefined,
      site: typeof site === 'string' ? site : undefined,
      pinned: req.query.pinned === '1',
      pinnedFirst: req.query.pinnedFirst === '1',
      limit: Math.min(200, Number(req.query.limit) || 60),
      offset: Math.max(0, Number(req.query.offset) || 0),
    }),
  );
}));

api.get('/note', route(async (req, res) => {
  const note = await vault.getNote(needPath(req.query.path));
  res.json({ ...note, shared: Boolean(shares.tokenFor(note.path)) }); // so the note can say it has a public link
}));

/** Earlier versions of a note: the list, one of them, putting one back, and keeping what an AI agent changed. */
api.get('/note/history', route(async (req, res) => {
  res.json(await vault.listVersions(needPath(req.query.path)));
}));
api.get('/note/version', route(async (req, res) => {
  res.json(await vault.getVersion(needPath(req.query.path), String(req.query.id || '')));
}));
api.post('/note/restore', route(async (req, res) => {
  const note = await vault.restoreVersion(needPath(req.body?.path), String(req.body?.id || ''));
  backup.markDirty();
  res.json(note);
}));
/** Words typed on a device that were never saved, kept in the note's history before the other text is shown. */
api.post('/note/keep-draft', route(async (req, res) => {
  if (typeof req.body?.content !== 'string') throw bad('There was no text to keep.');
  res.json(await vault.keepDraft(needPath(req.body?.path), req.body.content));
}));

api.post('/note/accept', route(async (req, res) => {
  await vault.acceptChange(needPath(req.body?.path));
  res.json({ ok: true });
}));

api.put('/note', route(async (req, res) => {
  const { path: rel, content, tags, baseUpdated, replacing } = req.body || {};
  const note = await vault.saveNote(needPath(rel), { content, tags, baseUpdated, replacing: replacing === true });
  backup.markDirty();
  res.json(note);
}));

api.post('/note/rename', route(async (req, res) => {
  const from = needPath(req.body?.path);
  const note = await vault.renameNote(from, req.body?.title);
  await shares.moved(from, note.path);
  backup.markDirty();
  res.json(note);
}));

api.post('/note/move', route(async (req, res) => {
  const from = needPath(req.body?.path);
  const note = await vault.moveNote(from, req.body?.folder);
  await shares.moved(from, note.path);
  backup.markDirty();
  res.json(note);
}));

api.post('/note/pin', route(async (req, res) => {
  const note = await vault.setPinned(needPath(req.body?.path), Boolean(req.body?.pinned));
  backup.markDirty();
  res.json(note);
}));

api.delete('/note', route(async (req, res) => {
  const rel = needPath(req.query.path);
  const result = await vault.deleteNote(rel);
  await shares.remove(rel); // a deleted note is no longer shared
  backup.markDirty();
  res.json(result);
}));

/** Fetch the article a note links to and keep its text in the note. Waits for the result. */
api.post('/article', route(async (req, res) => {
  const from = needPath(req.body?.path);
  const result = await articles.saveFor(from);
  if (result.note.path !== from) await shares.moved(from, result.note.path);
  if (result.saved) backup.markDirty();
  res.json(result);
}));
api.put('/articles', route(async (req, res) => {
  res.json(await articles.setAuto(req.body?.auto));
}));

/* ---------- templates ---------- */

api.get('/templates', route(async (req, res) => {
  res.json(await vault.listTemplates());
}));
api.post('/templates/starters', route(async (req, res) => {
  const list = await vault.addStarterTemplates();
  backup.markDirty();
  res.json(list);
}));
api.post('/templates/use', route(async (req, res) => {
  const note = await vault.createFromTemplate(needPath(req.body?.path), { date: req.body?.date, time: req.body?.time });
  backup.markDirty();
  res.json(note);
}));
api.post('/templates/save', route(async (req, res) => {
  const note = await vault.saveAsTemplate(needPath(req.body?.path));
  backup.markDirty();
  res.json(note);
}));

/* ---------- sharing one note by link ---------- */

// The app turns a link's token into the full address itself: /s/<token> on the site it is open on.
api.get('/share', route(async (req, res) => {
  res.json({ token: shares.tokenFor(needPath(req.query.path)) });
}));
api.post('/share', route(async (req, res) => {
  res.json({ token: await shares.create(needPath(req.body?.path)) });
}));
api.delete('/share', route(async (req, res) => {
  await shares.remove(needPath(req.query.path));
  res.json({ token: null });
}));
api.get('/shares', route(async (req, res) => {
  res.json(await shares.list());
}));

api.get('/trash', route(async (req, res) => {
  res.json(await vault.listTrash());
}));
api.delete('/trash', route(async (req, res) => {
  const result = await vault.emptyTrash();
  thumbs.forget(result.removedFiles);
  await filetext.forget(result.removedFiles);
  backup.markDirty();
  res.json({ removed: result.removed });
}));
api.delete('/trash/:id', route(async (req, res) => {
  const result = await vault.purgeTrash(req.params.id);
  thumbs.forget(result.removedFiles);
  await filetext.forget(result.removedFiles);
  backup.markDirty();
  res.json({ ok: true });
}));
api.post('/trash/restore', route(async (req, res) => {
  const note = await vault.restoreNote(req.body?.trashId);
  backup.markDirty();
  res.json(note);
}));

api.get('/titles', route(async (req, res) => {
  res.json(await vault.listTitles());
}));

api.get('/resolve', route(async (req, res) => {
  res.json({ path: await vault.resolveTitle(String(req.query.title || '')) });
}));

api.get('/folders', route(async (req, res) => {
  res.json(await vault.listFolders());
}));
api.post('/folders', route(async (req, res) => {
  res.json(await vault.createFolder(req.body?.name));
}));
api.delete('/folders', route(async (req, res) => {
  await vault.deleteFolder(String(req.query.name || ''));
  res.json({ ok: true });
}));

api.get('/tags', route(async (req, res) => {
  res.json(await vault.listTags());
}));

/** The small picture of the web page a note was saved from (its sharing picture, a video's still, a post's photo). */
api.get('/link-preview', route(async (req, res) => {
  const note = await vault.getNote(needPath(req.query.path));
  const file = note.link ? await thumbs.getLink(note.link) : null;
  if (!file) {
    res.set('Cache-Control', 'private, max-age=3600');
    throw notFound('That page has no picture.');
  }
  res.sendFile(file, { headers: { 'Cache-Control': 'private, max-age=2592000', 'Content-Type': 'image/webp' } });
}));

/** The websites the vault has links from, most links first. */
api.get('/sites', route(async (req, res) => {
  res.json(await vault.listSites());
}));

api.get('/search', route(async (req, res) => {
  const q = String(req.query.q || '');
  const found = await vault.search(q);
  // After the notes that have the words: the ones that are about the same thing in other words.
  const close = await meaning.search(q, { skip: found.map((n) => n.path) }).catch(() => []);
  const more = (await vault.summariesOf(close.map((c) => c.path))).map((note) => ({ ...note, meaning: true }));
  res.json([...found, ...more]);
}));

/** The notes most like one note. */
api.get('/note/similar', route(async (req, res) => {
  const rel = needPath(req.query.path);
  const alike = await meaning.similar(rel).catch(() => []);
  res.json((await vault.summariesOf(alike.map((a) => a.path))).map(({ path: p, title, excerpt, folder }) => ({ path: p, title, excerpt, folder })));
}));
api.get('/meaning', (req, res) => res.json(meaning.status()));

api.get('/tasks', route(async (req, res) => {
  res.json(await vault.listTasks());
}));
api.post('/tasks/toggle', route(async (req, res) => {
  const note = await vault.toggleTask(needPath(req.body?.path), req.body?.line, Boolean(req.body?.done), reminders.nextTime);
  backup.markDirty();
  res.json(note);
}));
api.post('/tasks/remind', route(async (req, res) => {
  await reminders.setTimezone(req.body?.timezone); // so "09:00" means nine on the user's clock, not the server's
  const note = await vault.setReminder(needPath(req.body?.path), req.body?.line, req.body?.when ?? null, req.body?.repeat ?? null);
  backup.markDirty();
  res.json(note);
}));
/** A new task with a reminder, at the end of a note. */
api.post('/tasks/add', route(async (req, res) => {
  await reminders.setTimezone(req.body?.timezone);
  const note = await vault.addTask(needPath(req.body?.path), req.body?.text, req.body?.when ?? null, req.body?.repeat ?? null);
  backup.markDirty();
  res.json(note);
}));

/* ---------- reminders (notifications) ---------- */

api.get('/reminders', route(async (req, res) => {
  res.json(await reminders.status());
}));
api.post('/reminders/device', route(async (req, res) => {
  res.json(await reminders.addDevice(req.body?.subscription, { agent: req.get('user-agent'), zone: req.body?.timezone, origin: req.get('origin') }));
}));
api.delete('/reminders/device', route(async (req, res) => {
  res.json(await reminders.removeDevice({ endpoint: req.body?.endpoint, id: req.body?.id }));
}));
api.post('/reminders/test', route(async (req, res) => {
  res.json(await reminders.sendTest());
}));

/* ---------- text found in photos and documents ---------- */

api.get('/filetext', (req, res) => res.json(filetext.status()));
api.put('/filetext', route(async (req, res) => {
  res.json(await filetext.setLanguages(req.body?.languages));
}));
api.put('/filetext/speech', route(async (req, res) => {
  res.json(await filetext.setSpeech({ on: req.body?.on, language: req.body?.language }));
}));
/** What was read out of one saved file, or what was said in it: for the note screen. */
api.get('/filetext/file', (req, res) => {
  let rel = String(req.query.path || '').replace(/^\/+/, '');
  try {
    rel = decodeURIComponent(rel);
  } catch {
    throw bad('Invalid path');
  }
  if (!rel.startsWith(`${ATTACHMENTS}/`) || rel.split('/').some((part) => !part || part.startsWith('.'))) throw bad('Invalid path');
  res.json(filetext.stateFor(rel));
});
api.post('/filetext/retry', route(async (req, res) => {
  res.json(await filetext.retryFailed());
}));

api.get('/sync', route(async (req, res) => {
  res.json(await vault.syncIndex());
}));
api.post('/sync', route(async (req, res) => {
  res.json(await vault.syncNotes(req.body?.paths));
}));
api.get('/graph', route(async (req, res) => {
  const [graph, pairs] = await Promise.all([vault.graph(), meaning.graphPairs().catch(() => [])]);
  // Notes alike in meaning are joined too, more lightly, unless one already links to the other.
  const here = new Set(graph.nodes.map((n) => n.id));
  const linked = new Set(graph.edges.flatMap((e) => [`${e.source}\n${e.target}`, `${e.target}\n${e.source}`]));
  const alike = pairs.filter((p) => here.has(p.source) && here.has(p.target) && !linked.has(`${p.source}\n${p.target}`));
  res.json({ ...graph, alike });
}));

api.post('/daily', route(async (req, res) => {
  // A day note that was only looked at and is cleared away again is no longer shared either.
  res.json(await vault.dailyNote(req.body?.date, (rel) => void shares.remove(rel).catch(() => {})));
}));

api.get('/stats', route(async (req, res) => {
  const [{ notes }, storage] = await Promise.all([vault.counts(), uploads.storageUsed()]);
  res.json({ notes, files: storage.files, bytes: storage.bytes, version: VERSION, articlesAuto: articles.autoEnabled() });
}));

api.get('/tokens', (req, res) => res.json(auth.listTokens()));
api.post('/tokens', route(async (req, res) => {
  res.json(await auth.createToken(req.body?.label));
}));
api.delete('/tokens/:id', route(async (req, res) => {
  await auth.deleteToken(req.params.id);
  res.json({ ok: true });
}));

/* ---------- AI agents ---------- */

api.get('/agents', (req, res) => res.json(agents.listAgents()));
api.post('/agents', route(async (req, res) => {
  res.json(await agents.createKey(req.body?.label, Boolean(req.body?.write)));
}));
/** The "Connect …?" page: what is asking, and the owner's answer. */
api.get('/agents/request', (req, res) => res.json(agents.describeRequest(String(req.query.r || ''))));
api.post('/agents/request', route(async (req, res) => {
  res.json(await agents.decide(String(req.body?.r || ''), Boolean(req.body?.allow), Boolean(req.body?.write)));
}));
api.put('/agents/:id', route(async (req, res) => {
  res.json(await agents.setWrite(req.params.id, Boolean(req.body?.write)));
}));
api.delete('/agents/:id', route(async (req, res) => {
  await agents.removeAgent(req.params.id);
  res.json({ ok: true });
}));
/** Disconnect every AI agent at once (after a key may have got out, say). */
api.post('/agents/disconnect-all', route(async (req, res) => {
  res.json({ ok: true, removed: await agents.removeAll() });
}));

api.get('/export.zip', route(async (req, res) => {
  await backup.streamZip(res);
}));

/* ---------- automatic copies made every night ---------- */

api.get('/copies', route(async (req, res) => {
  res.json(await snapshots.status());
}));
api.put('/copies', route(async (req, res) => {
  res.json(await snapshots.setOn(Boolean(req.body?.on)));
}));
api.post('/copies/now', route(async (req, res) => {
  await snapshots.makeCopy({ zone: reminders.timezone() });
  res.json(await snapshots.status());
}));
api.get('/copies/:name.zip', route(async (req, res) => {
  await snapshots.streamCopy(String(req.params.name), res);
}));

/** Every note in one Markdown file, to give to ChatGPT or Claude. */
api.get('/memory.md', route(async (req, res) => {
  const { name, text } = await memory.memoryForAi();
  res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
  res.setHeader('Cache-Control', 'no-store');
  res.send(text);
}));

/** Save what ChatGPT or Claude remembers about you as a note. */
api.post('/memory/ai', route(async (req, res) => {
  const note = await memory.saveAiMemory(req.body || {});
  backup.markDirty();
  res.json({ ok: true, note });
}));

/** Bring in a file sent with the resumable upload: a ZIP, or a Markdown or text file. */
api.post('/import', route(async (req, res) => {
  const upload = await uploads.takeUpload(req.body?.upload);
  try {
    const result = await memory.importFile(upload);
    backup.markDirty();
    filetext.catchUp().catch(() => {}); // read the words in imported photos and documents, in the background
    res.json({ ok: true, ...result });
  } finally {
    await upload.done();
  }
}));

api.get('/backup', (req, res) => res.json(backup.backupStatus()));
api.put('/backup', route(async (req, res) => {
  res.json(await backup.saveBackupSettings(req.body || {}));
}));
api.post('/backup/test', route(async (req, res) => {
  res.json(await backup.testBackup());
}));
api.post('/backup/run', (req, res) => res.json(backup.startBackup()));

api.use((req, res, next) => next(notFound()));

/* ---------- "Share to Brain Vault" from the phone's share sheet ---------- */

app.post('/share', route(async (req, res) => {
  if (!auth.isSignedIn(req)) {
    res.redirect(303, '/?share=signin');
    return;
  }
  try {
    const { fields, files } = await readForm(req);
    const note = await capture({ title: fields.title, text: fields.text, url: fields.url, attachments: files.map((f) => f.path) });
    res.redirect(303, `/?shared=${encodeURIComponent(note.path)}`);
  } catch (err) {
    console.error('share failed:', err.message);
    res.redirect(303, '/?share=failed');
  }
}));

/* ---------- saved files (photos, audio, video, documents) ---------- */

const AUDIO_MIME = {
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.m4b': 'audio/mp4',
  '.m4r': 'audio/mp4',
  '.aac': 'audio/aac',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/opus',
  '.weba': 'audio/webm',
  '.flac': 'audio/flac',
  '.caf': 'audio/x-caf',
  '.amr': 'audio/amr',
  '.aiff': 'audio/aiff',
  '.aif': 'audio/aiff',
  '.wma': 'audio/x-ms-wma',
  '.mp2': 'audio/mpeg',
  '.3ga': 'audio/3gpp',
};

const VIDEO_MIME = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.ogv': 'video/ogg',
  '.3gp': 'video/3gpp',
  '.wmv': 'video/x-ms-wmv',
  '.flv': 'video/x-flv',
  '.ts': 'video/mp2t',
};

/** Send one saved file. Photos can be sent as a lighter copy ("small" or "large"); audio/video can ask for ?play=1 universal stream. */
function sendSaved(req, res, next, rel, size, cache = 'private, max-age=31536000, immutable', play = false) {
  let abs;
  try {
    abs = resolveInside(VAULT_DIR, rel);
  } catch (err) {
    return next(err);
  }
  const kind = mediaKind(rel);
  const ext = path.extname(rel).toLowerCase();
  const isPdf = ext === '.pdf';
  const headers = { 'Cache-Control': cache };
  if (kind === 'audio' && AUDIO_MIME[ext]) headers['Content-Type'] = AUDIO_MIME[ext];
  if (kind === 'video' && VIDEO_MIME[ext]) headers['Content-Type'] = VIDEO_MIME[ext];
  // Saved files can never run scripts as this site.
  if (!isPdf) headers['Content-Security-Policy'] = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
  if (kind === 'file' && !isPdf) headers['Content-Disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(rel))}`;
  const sendOriginal = () =>
    res.sendFile(abs, { headers, dotfiles: 'deny' }, (err) => {
      if (!err) return;
      if (res.headersSent) return;
      next(err.code === 'ENOENT' || err.status === 404 ? notFound('That file could not be found.') : err);
    });

  if (kind === 'audio' && play) {
    thumbs
      .playableAudio(abs, rel)
      .then((mp3) => {
        if (!mp3) return sendOriginal();
        res.sendFile(mp3, { headers: { ...headers, 'Content-Type': 'audio/mpeg' } }, (err) => {
          if (err && !res.headersSent) sendOriginal();
        });
      })
      .catch(() => sendOriginal());
    return;
  }
  if (kind === 'video' && play) {
    thumbs
      .playableVideo(abs, rel)
      .then((mp4) => {
        if (!mp4) return sendOriginal();
        res.sendFile(mp4, { headers: { ...headers, 'Content-Type': 'video/mp4' } }, (err) => {
          if (err && !res.headersSent) sendOriginal();
        });
      })
      .catch(() => sendOriginal());
    return;
  }

  if ((kind === 'video' || kind === 'audio') && size === 'small') {
    // A frame of the video, the sound wave of the recording. Never the recording itself: a list only wants a picture.
    thumbs
      .get(abs, rel, 'small')
      .then((small) => {
        if (!small) return next(notFound('There is no preview of that file.'));
        res.sendFile(small, { headers: { 'Cache-Control': cache, 'Content-Type': 'image/webp' } }, (err) => {
          if (err && !res.headersSent) next(notFound('There is no preview of that file.'));
        });
      })
      .catch(() => next(notFound('There is no preview of that file.')));
    return;
  }
  if (kind === 'image' && thumbs.isSize(size)) {
    thumbs
      .get(abs, rel, String(size))
      .then((small) => {
        if (!small) return sendOriginal();
        res.sendFile(small, { headers: { ...headers, 'Content-Type': 'image/webp' } }, (err) => {
          if (err && !res.headersSent) sendOriginal();
        });
      })
      .catch(() => sendOriginal());
    return;
  }
  sendOriginal();
}

function savedPath(raw) {
  let rel;
  try {
    rel = decodeURIComponent(String(raw).replace(/^\/+/, ''));
  } catch {
    throw bad('Invalid path');
  }
  if (!rel.startsWith(`${ATTACHMENTS}/`) || rel.split('/').some((part) => part.startsWith('.'))) throw notFound();
  return rel;
}

app.use('/files', (req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next(new HttpError(405, 'Not allowed'));
  if (!auth.isSignedIn(req)) return next(new HttpError(401, 'Please sign in.'));
  let rel;
  try {
    rel = savedPath(req.path);
  } catch (err) {
    return next(err);
  }
  // ?size=small or ?size=large asks for a lighter copy of a photo; ?play=1 asks for universal MP3 audio.
  sendSaved(req, res, next, rel, req.query.size, undefined, req.query.play === '1');
});

/* ---------- notes shared by link: open to anyone who has the address ---------- */

const SHARE_CSP = "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

function sharedGone(res) {
  res
    .status(404)
    .set({ 'Content-Security-Policy': SHARE_CSP, 'X-Robots-Tag': 'noindex, nofollow', 'Cache-Control': 'no-store' })
    .type('html')
    .send('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Not shared</title><body style="font:18px/1.6 system-ui,sans-serif;max-width:32rem;margin:18vh auto;padding:0 1.25rem"><h1 style="font-size:1.6rem">This note is not shared</h1><p>The link is wrong, or its owner has stopped sharing the note.</p></body>');
}

app.use('/s', route(async (req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next(new HttpError(405, 'Not allowed'));
  const m = /^\/([\w-]{20,64})(?:\/f\/(.+))?\/?$/.exec(req.path);
  if (!m) return sharedGone(res);
  const token = m[1];
  res.set({ 'X-Robots-Tag': 'noindex, nofollow', 'Referrer-Policy': 'no-referrer' });

  if (m[2]) {
    let rel;
    try {
      rel = savedPath(m[2]);
    } catch {
      return sharedGone(res);
    }
    if (!(await shares.allows(token, rel))) return sharedGone(res);
    // Checked again on every visit, so a file stops showing as soon as sharing stops.
    return sendSaved(req, res, next, rel, mediaKind(rel) === 'image' ? 'large' : undefined, 'private, no-cache');
  }

  const page = await shares.renderPage(token);
  if (!page) return sharedGone(res);
  res.set({ 'Content-Security-Policy': SHARE_CSP, 'Cache-Control': 'no-store' }).type('html').send(page.html);
}));

/* ---------- AI agents: MCP and the OAuth sign-in for connectors ---------- */

/** This vault's own address, as the agent sees it (behind the host's proxy, the public one). */
function publicOrigin(req) {
  return `${IS_PROD ? 'https' : req.protocol}://${req.host}`;
}

function plainPage(res, status, title, text) {
  res
    .status(status)
    .set({ 'Content-Security-Policy': SHARE_CSP, 'Cache-Control': 'no-store' })
    .type('html')
    .send(
      `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title><body style="font:17px/1.55 system-ui,-apple-system,sans-serif;max-width:30rem;margin:16vh auto;padding:0 1.5rem;color:#111"><h1 style="font-size:1.7rem;letter-spacing:-.02em;margin:0 0 .5rem">${title}</h1><p style="color:#666">${text}</p></body>`,
    );
}

/** Answers in the shape OAuth clients expect: { error, error_description }. */
const oauth = (fn) => async (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  try {
    await fn(req, res);
  } catch (err) {
    if (err instanceof agents.OAuthError) res.status(err.status).json({ error: err.code, error_description: err.message });
    else next(err);
  }
};

const oauthBody = [express.json({ limit: '64kb' }), express.urlencoded({ extended: false, limit: '64kb' })];

/** A client that sends "Authorization: Basic id:secret" anyway: take the id, the secret is not used. */
function basicClientId(req) {
  const m = /^Basic\s+(\S+)$/i.exec(req.get('authorization') || '');
  if (!m) return '';
  try {
    return decodeURIComponent(Buffer.from(m[1], 'base64').toString('utf8').split(':')[0]);
  } catch {
    return '';
  }
}

app.get(['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp'], (req, res) => {
  res.json(agents.resourceMetadata(publicOrigin(req)));
});
app.get(['/.well-known/oauth-authorization-server', '/.well-known/oauth-authorization-server/mcp'], (req, res) => {
  res.json(agents.serverMetadata(publicOrigin(req)));
});
app.post('/oauth/register', oauthBody, oauth(async (req, res) => {
  res.status(201).json(await agents.registerClient(req.body));
}));
app.get('/oauth/authorize', async (req, res, next) => {
  try {
    const { redirect } = await agents.startAuthorization(req.query);
    res.set('Cache-Control', 'no-store').redirect(302, redirect);
  } catch (err) {
    if (err.status && err.status < 500) plainPage(res, err.status, 'Nothing was connected', err.message);
    else next(err);
  }
});
app.post('/oauth/token', oauthBody, oauth(async (req, res) => {
  res.json(await agents.exchange(req.body, basicClientId(req)));
}));
app.post('/oauth/revoke', oauthBody, oauth(async (req, res) => {
  await agents.revoke(req.body?.token);
  res.json({ ok: true });
}));

app.post('/mcp', express.json({ limit: '16mb' }), route(async (req, res) => {
  const agent = agents.agentFor(req);
  if (!agent) {
    const metadata = `${publicOrigin(req)}/.well-known/oauth-protected-resource/mcp`;
    res.set('WWW-Authenticate', `Bearer resource_metadata="${metadata}"${agents.bearer(req) ? ', error="invalid_token"' : ''}`);
    res.status(401).json({ error: 'Connect this agent first: add a connector in your AI app, or create an agent key in Brain Vault Settings.' });
    return;
  }
  await mcp.handle(req, res, agent, VERSION, publicOrigin(req));
}));
// One request at a time, no sessions: there is no event stream to open and nothing to close.
app.all('/mcp', (req, res) => {
  res.set('Allow', 'POST').status(405).json({ error: 'Send MCP requests with POST.' });
});

/* ---------- the web app ---------- */

const APP_CSP = [
  "default-src 'self'",
  "img-src 'self' data: blob: https:",
  "media-src 'self' blob:",
  "style-src 'self' 'unsafe-inline'",
  "script-src 'self'",
  "connect-src 'self'",
  "worker-src 'self'",
  "manifest-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join('; ');

app.use(
  express.static(DIST, {
    index: false,
    setHeaders(res, file) {
      const name = path.basename(file);
      if (file.includes(`${path.sep}assets${path.sep}`)) res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      else if (name === 'sw.js' || name === 'push-sw.js' || name.endsWith('.webmanifest') || name.startsWith('workbox-')) res.setHeader('Cache-Control', 'no-cache');
      else res.setHeader('Cache-Control', 'public, max-age=3600');
    },
  }),
);

app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next(notFound());
  const index = path.join(DIST, 'index.html');
  if (!fs.existsSync(index)) {
    res.status(503).type('text/plain').send('Brain Vault is starting up. The app has not been built yet (run "npm run build").');
    return;
  }
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Content-Security-Policy', APP_CSP);
  res.sendFile(index);
});

/* ---------- errors ---------- */

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  const status = err.status || err.statusCode || 500;
  if (status >= 500) console.error(err);
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const message = status >= 500 ? 'Something went wrong on the server. Please try again.' : err.type === 'entity.parse.failed' ? 'Could not read that request.' : err.message;
  // For requests made with a capture key, "message" repeats the error: the phone shortcut shows that field.
  const forShortcut = /^Bearer\s/i.test(req.get('authorization') || '') ? { message: `Not saved. ${message}` } : {};
  if (req.path.startsWith('/api') || req.path.startsWith('/files')) res.status(status).json({ error: message, ...forShortcut, ...(err.extra || {}) });
  else res.status(status).type('text/plain').send(message);
});

/* ---------- start ---------- */

async function prepare() {
  for (const dir of [DATA_DIR, VAULT_DIR, SYSTEM_DIR, TRASH_DIR, UPLOAD_TMP_DIR]) await ensureDir(dir);
  const dropped = await auth.dropRemovedSettings().catch((err) => console.error('could not remove settings of removed features:', err.message));
  if (dropped?.gemini) console.log(`Removed the unused Gemini settings from this vault (${dropped.gemini.hadKey ? 'an API key was stored' : 'no API key was stored'}).`);
  if (dropped?.browsers) console.log(`The browser extension was removed: ${dropped.browsers} connected ${dropped.browsers === 1 ? 'browser' : 'browsers'} can no longer save.`);
  vault.setFileTextSource(filetext.textFor); // search also looks at words read out of photos and documents
  vault
    .emptyOldTrash()
    .then((files) => {
      thumbs.forget(files);
      return filetext.forget(files);
    })
    .catch(() => {});
  uploads.cleanStaleUploads().catch(() => {});
  agents
    .tidyKeys()
    .then((gone) => gone && console.log(`${gone} AI agent ${gone === 1 ? 'key' : 'keys'} that had stopped working were cleared away.`))
    .catch((err) => console.error('agent keys not tidied:', err.message));
  // Kept awake around the clock, the server also does its daily tidying while it runs, not only when it starts.
  setInterval(() => {
    vault
      .emptyOldTrash()
      .then((files) => {
        thumbs.forget(files);
        return filetext.forget(files);
      })
      .catch(() => {});
    uploads.cleanStaleUploads().catch(() => {});
  }, 6 * 60 * 60 * 1000).unref();
  if (DEMO_MODE) {
    demo.startDemo();
  } else {
    snapshots.start(() => reminders.timezone());
    vault
      .ensureFresh()
      .then(() => filetext.catchUp())
      .catch((err) => console.error('first scan failed:', err.message));
    // Search by meaning: read the notes a little after starting, and again whenever some change.
    vault.onChange(() => meaning.later());
    meaning.later(30_000);
    reminders.start();
  }
}

prepare().catch((err) => console.error('startup problem:', err.message));

// A while after starting, once: links saved before links got names are named after their video, post or page.
setTimeout(() => {
  articles
    .nameOldLinks()
    .then((done) => {
      if (done?.waiting) console.log(`Old saved links: ${done.named} of ${done.waiting} named after their video, post or page${done.again ? ' (the web could not be reached; trying again at the next start)' : ''}.`);
      if (done?.named) backup.markDirty();
    })
    .catch((err) => console.error('old links not named:', err.message));
}, 20_000).unref();

app
  .listen(PORT, () => {
    console.log(`Brain Vault ${VERSION} is running (data in ${DATA_DIR})`);
  })
  .on('error', (err) => {
    // Without its address the server can do nothing: stop, so the host starts it again.
    console.error(`Brain Vault could not listen on port ${PORT}:`, err.message);
    process.exit(1);
  });
