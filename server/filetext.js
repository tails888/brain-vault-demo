import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { ATTACHMENTS, SYSTEM_DIR, VAULT_DIR } from './config.js';
import * as heavy from './heavy.js';
import { JsonFile, ensureDir, mediaKind, resolveInside, walk, writeFileAtomic } from './util.js';
import * as speech from './speech.js';
import * as vault from './vault.js';

/**
 * Reading the words out of saved photos (text recognition) and documents
 * (PDF and plain text), and writing down what is said in voice notes and
 * videos (speech to text, server/speech.js), so search and AI agents can
 * find a screenshot by what it says and a recording by what was said.
 *
 * Nothing in the vault is changed: the text is kept beside it in
 * system/filetext and can be rebuilt at any time. Files are read one at a
 * time in the background, a moment after they are saved.
 */

const TEXT_DIR = path.join(SYSTEM_DIR, 'filetext');
const LANG_DIR = path.join(SYSTEM_DIR, 'tessdata');
const indexFile = new JsonFile(path.join(SYSTEM_DIR, 'filetext.json'), { languages: ['eng'], speech: { on: true, language: 'auto' }, files: {} });

const READABLE_IMAGE = /\.(jpe?g|png|webp|bmp|gif|avif|tiff?|heic|heif)$/i;
const PLAIN_TEXT = /\.(txt|md|markdown|csv|tsv|log|json|xml|rtf)$/i;
const MAX_IMAGE_BYTES = 40 * 1024 * 1024;
const MAX_PDF_BYTES = 60 * 1024 * 1024;
const MAX_TEXT = 100_000;
const OCR_TIMEOUT_MS = 150_000;
const MAX_SPEECH_SECONDS = 2 * 60 * 60; // the first two hours of a recording

/** Languages for speech, as Whisper names them. "auto" lets the model tell from the first 30 seconds. */
export const SPEECH_LANGUAGES = {
  auto: 'Detect by itself',
  lv: 'Latvian',
  en: 'English',
  lt: 'Lithuanian',
  et: 'Estonian',
  ru: 'Russian',
  uk: 'Ukrainian',
  pl: 'Polish',
  de: 'German',
  fr: 'French',
  es: 'Spanish',
  it: 'Italian',
  pt: 'Portuguese',
  nl: 'Dutch',
  sv: 'Swedish',
  no: 'Norwegian',
  fi: 'Finnish',
  da: 'Danish',
  tr: 'Turkish',
};

/** Languages a person can pick in Settings: the code text recognition uses, and its name. */
export const LANGUAGES = {
  eng: 'English',
  lav: 'Latvian',
  lit: 'Lithuanian',
  est: 'Estonian',
  rus: 'Russian',
  ukr: 'Ukrainian',
  pol: 'Polish',
  deu: 'German',
  fra: 'French',
  spa: 'Spanish',
  ita: 'Italian',
  por: 'Portuguese',
  nld: 'Dutch',
  swe: 'Swedish',
  nor: 'Norwegian',
  fin: 'Finnish',
  dan: 'Danish',
  tur: 'Turkish',
};

const OTHER_RECORDINGS = /\.(aiff?|wma|m4b|mpga|mpe?g|mka|wmv|flv|mts|m2ts|3g2)$/i; // shown as files, but ffmpeg reads them
const isSpeech = (rel) => ['audio', 'video'].includes(mediaKind(rel)) || OTHER_RECORDINGS.test(rel);
const speechSettings = () => ({ on: true, language: 'auto', ...(indexFile.read().speech || {}) });
const canRead = (rel) => READABLE_IMAGE.test(rel) || PLAIN_TEXT.test(rel) || /\.pdf$/i.test(rel) || (isSpeech(rel) && speechSettings().on);
const textPath = (rel) => path.join(TEXT_DIR, `${crypto.createHash('sha1').update(rel).digest('hex')}.txt`);

/** Changes to the index, one after another (two readers run side by side: words in pictures, and speech). */
let changing = Promise.resolve();
function change(mutator) {
  const run = changing.then(() => indexFile.update(mutator));
  changing = run.catch(() => {});
  return run;
}

function languages() {
  const list = (indexFile.read().languages || []).filter((code) => Object.hasOwn(LANGUAGES, code));
  return list.length ? list.slice(0, 3) : ['eng'];
}

/* ---------- the text, as search uses it ---------- */

const memory = new Map(); // rel -> { at, text }

/** Words found in one saved file ('' when none, or not read yet). */
export function textFor(rel) {
  const entry = indexFile.read().files?.[rel];
  if (!entry || entry.st !== 'text') return '';
  const cached = memory.get(rel);
  if (cached && cached.at === entry.at) return cached.text;
  let text = '';
  try {
    text = fs.readFileSync(textPath(rel), 'utf8');
  } catch {
    text = '';
  }
  memory.set(rel, { at: entry.at, text });
  return text;
}

/* ---------- reading one file ---------- */

let sharpLib;
async function loadSharp() {
  if (sharpLib === undefined) sharpLib = await import('sharp').then((m) => m.default).catch(() => null);
  return sharpLib;
}

let worker = null;
let workerLangs = '';
let idleTimer = null;

async function getWorker() {
  const want = languages().join('+');
  if (worker && workerLangs !== want) await stopWorker();
  if (!worker) {
    const { createWorker } = await import('tesseract.js');
    await ensureDir(LANG_DIR);
    worker = await createWorker(languages(), 1, { cachePath: LANG_DIR, errorHandler: () => {} });
    workerLangs = want;
  }
  return worker;
}

async function stopWorker() {
  const old = worker;
  worker = null;
  workerLangs = '';
  if (old) await old.terminate().catch(() => {});
}

const tidy = (text) =>
  String(text || '')
    .replace(/\r/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, MAX_TEXT);

/** Text recognition makes up "words" on a photo with no writing in it: keep only lines that read like language. */
function realWords(text) {
  const lines = tidy(text)
    .split('\n')
    .filter((line) => {
      const letters = (line.match(/\p{L}/gu) || []).length;
      return letters >= 3 && letters / line.replace(/\s/g, '').length > 0.55;
    });
  const words = lines.join(' ').match(/\p{L}{3,}/gu) || [];
  return words.length >= 2 ? lines.join('\n') : '';
}

async function readImage(abs, size) {
  if (size > MAX_IMAGE_BYTES) return { st: 'none' };
  const sharp = await loadSharp();
  let input = abs;
  if (sharp) {
    // A steady size and plain grey make recognition both quicker and better.
    input = await sharp(abs, { failOn: 'none', limitInputPixels: 120_000_000 })
      .rotate()
      .resize({ width: 2400, height: 2400, fit: 'inside', withoutEnlargement: true })
      .flatten({ background: '#ffffff' })
      .grayscale()
      .normalize()
      .png()
      .toBuffer();
  } else if (!/\.(jpe?g|png|bmp|webp)$/i.test(abs)) {
    return { st: 'none' };
  }
  const engine = await getWorker();
  let timer;
  const result = await Promise.race([
    engine.recognize(input),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('text recognition took too long')), OCR_TIMEOUT_MS);
    }),
  ]).catch(async (err) => {
    await stopWorker(); // a stuck engine is not reused
    throw err;
  });
  clearTimeout(timer);
  const confident = Number(result?.data?.confidence) >= 45;
  const text = confident ? realWords(result.data.text) : '';
  return text ? { st: 'text', text } : { st: 'none' };
}

async function readPdf(abs, size) {
  if (size > MAX_PDF_BYTES) return { st: 'none' };
  const { extractText, getDocumentProxy } = await import('unpdf');
  const pdf = await getDocumentProxy(new Uint8Array(await fsp.readFile(abs)));
  try {
    const { text } = await extractText(pdf, { mergePages: true });
    const clean = tidy(Array.isArray(text) ? text.join('\n\n') : text);
    return clean.length >= 3 ? { st: 'text', text: clean } : { st: 'none' };
  } finally {
    await pdf.destroy?.().catch(() => {});
  }
}

async function readPlain(abs) {
  const handle = await fsp.open(abs, 'r');
  try {
    const buffer = Buffer.alloc(300 * 1024);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const clean = tidy(buffer.subarray(0, bytesRead).toString('utf8').replace(/�/g, ''));
    return clean ? { st: 'text', text: clean } : { st: 'none' };
  } finally {
    await handle.close();
  }
}

let listening = null; // { rel, seconds } while a recording is being written down

async function readSpeech(abs, rel) {
  listening = { rel, seconds: 0 };
  try {
    const { text, language } = await speech.transcribe(abs, {
      language: speechSettings().language,
      maxSeconds: MAX_SPEECH_SECONDS,
      onProgress: (info) => {
        if (listening?.rel === rel && info.seconds) listening.seconds = info.seconds;
      },
    });
    const clean = String(text || '').trim().slice(0, MAX_TEXT * 4);
    return clean ? { st: 'text', text: clean, lang: language } : { st: 'none', lang: language };
  } finally {
    listening = null;
  }
}

async function readOne(rel) {
  const abs = resolveInside(VAULT_DIR, rel);
  let stat;
  try {
    stat = await fsp.stat(abs);
  } catch {
    await forget([rel]);
    return;
  }
  const known = indexFile.read().files?.[rel];
  if (known && known.s === stat.size && known.st !== 'wait') return; // already read (perhaps by another server process)

  if (isSpeech(rel) && !(await speech.available())) return; // no speech here (yet): left unread, so it is tried after an update
  let result;
  try {
    // Recordings, PDFs and photos take turns with the other heavy work, so they never all run at once.
    if (isSpeech(rel)) result = await heavy.run('speech', () => readSpeech(abs, rel));
    else if (/\.pdf$/i.test(rel)) result = await heavy.run('pdf', () => readPdf(abs, stat.size));
    else if (PLAIN_TEXT.test(rel)) result = await readPlain(abs);
    else result = await heavy.run('photo', () => readImage(abs, stat.size));
  } catch (err) {
    console.error('could not read text from', rel, '-', err.message);
    result = { st: 'failed' };
  }

  if (result.st === 'text') {
    await ensureDir(TEXT_DIR);
    await writeFileAtomic(textPath(rel), result.text);
  }
  const at = Date.now();
  await change((index) => {
    index.files ||= {};
    index.files[rel] = { s: stat.size, st: result.st, n: result.st === 'text' ? result.text.length : 0, at, ...(result.lang ? { lang: result.lang } : {}) };
  });
  memory.delete(rel);
  if (result.st === 'text') {
    await vault.refreshFileText([rel]);
    await vault.noteChanged(); // other server processes pick the new text up on their next look
  }
}

/* ---------- the queue ---------- */

const waiting = [];
const queued = new Set();
let running = false;
const speechWaiting = []; // recordings have their own line, so a long video does not hold up the photos
let speechRunning = false;

async function drainSpeech() {
  if (speechRunning) return;
  speechRunning = true;
  try {
    while (speechWaiting.length) {
      const rel = speechWaiting.shift();
      queued.delete(rel);
      await readOne(rel).catch((err) => console.error('speech:', err.message));
    }
  } finally {
    speechRunning = false;
  }
}

async function drain() {
  if (running) return;
  running = true;
  clearTimeout(idleTimer);
  try {
    while (waiting.length) {
      const rel = waiting.shift();
      queued.delete(rel);
      await readOne(rel).catch((err) => console.error('file text:', err.message));
      await new Promise((resolve) => setTimeout(resolve, 150)); // leave room for the people using the app
    }
  } finally {
    running = false;
    // The recognition engine holds a lot of memory: let it go once the work is done.
    idleTimer = setTimeout(() => stopWorker(), 60_000);
    idleTimer.unref?.();
  }
}

/** Ask for a saved file to be read soon. Safe to call for any file. */
export function enqueue(rel) {
  if (typeof rel !== 'string' || !rel.startsWith(`${ATTACHMENTS}/`) || !canRead(rel) || queued.has(rel)) return;
  queued.add(rel);
  if (isSpeech(rel)) {
    speechWaiting.push(rel);
    setTimeout(() => drainSpeech().catch(() => {}), 1500).unref?.();
    return;
  }
  waiting.push(rel);
  setTimeout(() => drain().catch(() => {}), 1500).unref?.();
}

/** Queue every saved file that has not been read yet (after a start, or an import). */
export async function catchUp() {
  const files = await walk(path.join(VAULT_DIR, ATTACHMENTS));
  const known = indexFile.read().files || {};
  const present = new Set();
  for (const file of files) {
    const rel = `${ATTACHMENTS}/${file.rel}`;
    present.add(rel);
    if (!known[rel] && canRead(rel)) enqueue(rel);
  }
  const gone = Object.keys(known).filter((rel) => !present.has(rel));
  if (gone.length) await forget(gone);
}

/** Drop what was read from files that no longer exist. */
export async function forget(rels) {
  const list = (rels || []).filter((rel) => indexFile.read().files?.[rel]);
  if (list.length === 0) return;
  await change((index) => {
    for (const rel of list) delete index.files[rel];
  });
  for (const rel of list) {
    memory.delete(rel);
    await fsp.rm(textPath(rel), { force: true }).catch(() => {});
  }
}

/* ---------- settings ---------- */

let speechHere = null;
speech
  .available()
  .then((yes) => {
    speechHere = yes;
  })
  .catch(() => {
    speechHere = false;
  });

export function status() {
  const index = indexFile.read();
  const entries = Object.entries(index.files || {});
  const photos = entries.filter(([rel]) => mediaKind(rel) === 'image');
  const recordings = entries.filter(([rel]) => isSpeech(rel));
  const documents = entries.filter(([rel]) => !isSpeech(rel)); // photos, scans and documents
  const settings = speechSettings();
  return {
    languages: languages(),
    choices: Object.entries(LANGUAGES).map(([code, name]) => ({ code, name })),
    read: documents.length,
    withText: documents.filter(([, e]) => e.st === 'text').length,
    photosWithText: photos.filter(([, e]) => e.st === 'text').length,
    failed: documents.filter(([, e]) => e.st === 'failed').length,
    waiting: waiting.length + (running ? 1 : 0),
    speech: {
      on: settings.on,
      language: settings.language,
      choices: Object.entries(SPEECH_LANGUAGES).map(([code, name]) => ({ code, name })),
      available: speechHere,
      modelReady: speech.modelReady(),
      written: recordings.filter(([, e]) => e.st === 'text').length,
      silent: recordings.filter(([, e]) => e.st === 'none').length,
      failed: recordings.filter(([, e]) => e.st === 'failed').length,
      waiting: speechWaiting.length + (listening ? 1 : 0),
      listening: listening ? { seconds: listening.seconds } : null,
    },
  };
}

/** Where one file stands, for the note screen: text, none, failed, waiting, listening or off. */
export function stateFor(rel) {
  const entry = indexFile.read().files?.[rel];
  if (listening?.rel === rel) return { state: 'listening', seconds: listening.seconds };
  if (entry) return { state: entry.st, language: entry.lang || null, text: entry.st === 'text' ? textFor(rel) : '' };
  if (isSpeech(rel) && !speechSettings().on) return { state: 'off' };
  if (queued.has(rel)) return { state: 'waiting' };
  return { state: canRead(rel) ? 'waiting' : 'none' };
}

/** Switch speech to text on or off, or change its language (recordings are then written down again). */
export async function setSpeech({ on, language } = {}) {
  const now = speechSettings();
  const next = {
    on: typeof on === 'boolean' ? on : now.on,
    language: typeof language === 'string' && Object.hasOwn(SPEECH_LANGUAGES, language) ? language : now.language,
  };
  const again = [];
  await change((index) => {
    index.speech = next;
    if (next.language !== now.language) {
      for (const rel of Object.keys(index.files || {})) {
        if (!isSpeech(rel)) continue;
        delete index.files[rel];
        again.push(rel);
      }
    }
  });
  for (const rel of again) memory.delete(rel);
  if (again.length) await vault.refreshFileText(again);
  if (!next.on) {
    for (const rel of speechWaiting.splice(0)) queued.delete(rel);
  } else {
    await catchUp();
  }
  return status();
}

/** Change the languages to look for, and read the photos again with them. */
export async function setLanguages(list) {
  const next = [...new Set((Array.isArray(list) ? list : []).filter((code) => Object.hasOwn(LANGUAGES, code)))].slice(0, 3);
  if (next.length === 0) next.push('eng');
  const changed = next.join('+') !== languages().join('+');
  if (changed) {
    const again = [];
    await change((index) => {
      index.languages = next;
      for (const rel of Object.keys(index.files || {})) {
        if (mediaKind(rel) !== 'image') continue;
        delete index.files[rel];
        again.push(rel);
      }
    });
    for (const rel of again) {
      memory.delete(rel);
      enqueue(rel);
    }
    await vault.refreshFileText(again);
  }
  return status();
}

/** Try the files that failed once more. */
export async function retryFailed() {
  const again = Object.entries(indexFile.read().files || {})
    .filter(([, e]) => e.st === 'failed')
    .map(([rel]) => rel);
  if (again.length) {
    await change((index) => {
      for (const rel of again) delete index.files[rel];
    });
    for (const rel of again) enqueue(rel);
  }
  return status();
}

/**
 * Store a transcript or extracted text produced externally (e.g., by an AI agent over MCP).
 * Kept beside the vault in system/filetext, shown under the player and indexed for search.
 */
export async function saveManualText(rel, text, { language } = {}) {
  const abs = resolveInside(VAULT_DIR, rel);
  const stat = await fsp.stat(abs);
  if (!stat.isFile()) throw new Error('Not a file');
  const clean = String(text ?? '').replace(/\r/g, '').trim().slice(0, MAX_TEXT * 4);
  if (clean) {
    await ensureDir(TEXT_DIR);
    await writeFileAtomic(textPath(rel), clean);
  } else {
    await fsp.rm(textPath(rel), { force: true }).catch(() => {});
  }
  const lang = typeof language === 'string' && /^[a-z]{2,8}$/i.test(language.trim()) ? language.trim().toLowerCase() : null;
  const at = Date.now();
  await change((index) => {
    index.files ||= {};
    index.files[rel] = { s: stat.size, st: clean ? 'text' : 'none', n: clean.length, at, ...(lang ? { lang } : {}), by: 'agent' };
  });
  memory.delete(rel);
  await vault.refreshFileText([rel]);
  await vault.noteChanged();
  return { path: rel, state: clean ? 'text' : 'none', length: clean.length, ...(lang ? { language: lang } : {}) };
}
