import { fork } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { SYSTEM_DIR } from './config.js';
import * as heavy from './heavy.js';
import { ensureDir, writeFileAtomic } from './util.js';
import * as vault from './vault.js';

/**
 * Search by meaning: "remonts" also finds the note about tiles, and each note shows the notes most like it.
 * Every note is read once by a small multilingual model on this server (no AI account, nothing leaves
 * the server) and remembered as rows of numbers; a search turns the question into the same kind of
 * numbers and looks for the notes whose numbers are closest.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const WORKER = path.join(here, 'meaning-worker.js');
const MODEL = process.env.MEANING_MODEL || 'Xenova/paraphrase-multilingual-MiniLM-L12-v2';
const MODELS_DIR = path.join(SYSTEM_DIR, 'models');
const FILE = path.join(SYSTEM_DIR, 'meaning', 'notes.json');

const PIECE_CHARS = 420; // the model reads about this much at a time
const MAX_PIECES = 8; // of one note
const IDLE_MS = 10 * 60 * 1000;
const LOAD_MS = 20 * 60 * 1000; // the first time, the model (about 135 MB) is downloaded
const CLOSE_ENOUGH = 0.27; // how alike a note must be to the words searched for
const ALIKE_ENOUGH = 0.5; // how alike two notes must be to be shown as similar

let libraryOk = null;
export function available() {
  if (libraryOk === null) {
    try {
      require.resolve('@huggingface/transformers');
      libraryOk = process.env.MEANING !== 'off';
    } catch {
      libraryOk = false;
    }
  }
  return libraryOk;
}

/* ---------- the worker ---------- */

let child = null;
let warm = false; // the model has answered at least once since the worker started
let crashes = 0;
let idleTimer = null;
let jobs = 0;
const waiting = new Map(); // job id -> { resolve, reject, timer }
let line = Promise.resolve(); // one piece of work at a time

function stop() {
  clearTimeout(idleTimer);
  const old = child;
  child = null;
  warm = false;
  if (old) {
    try {
      old.send({ type: 'exit' });
    } catch {
      /* gone already */
    }
    setTimeout(() => old.kill('SIGKILL'), 5000).unref?.();
  }
}

function start() {
  const worker = fork(WORKER, [], {
    env: { ...process.env, MEANING_MODELS: MODELS_DIR, MEANING_MODEL: MODEL, ORT_LOG_LEVEL: '3' },
    execArgv: [],
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  try {
    os.setPriority(worker.pid, 10); // the people using the vault come first
  } catch {
    /* not allowed here */
  }
  worker.stderr?.on('data', (chunk) => {
    const text = String(chunk).trim();
    if (text && !/warn/i.test(text)) console.warn('meaning:', text.slice(0, 300));
  });
  worker.on('message', (msg) => {
    const job = waiting.get(msg?.id);
    if (!job) return;
    waiting.delete(msg.id);
    clearTimeout(job.timer);
    if (msg.type === 'done') {
      warm = true;
      crashes = 0;
      const all = new Float32Array(new Uint8Array(Buffer.from(msg.data, 'base64')).buffer);
      job.resolve(Array.from({ length: msg.count }, (_, i) => all.slice(i * msg.size, (i + 1) * msg.size)));
    } else job.reject(new Error(msg.message || 'the model failed'));
  });
  const gone = (why) => {
    if (child === worker) {
      child = null;
      warm = false;
      crashes += 1; // not stopped by us: perhaps the server has too little memory for it
    }
    for (const [id, job] of waiting) {
      clearTimeout(job.timer);
      job.reject(new Error(`the model's process stopped (${why})`));
      waiting.delete(id);
    }
  };
  worker.on('exit', (code, signal) => gone(signal || code));
  // The host may refuse to start another process: that is an answer, not a reason to stop the whole server.
  worker.on('error', (err) => {
    console.error('meaning: the model process failed:', err.message);
    gone(err.code || err.message);
  });
  return worker;
}

/** The numbers for each text. Queued: the model does one thing at a time. */
function embed(texts) {
  const work = line.then(async () => {
    if (!available() || crashes >= 3) throw new Error('search by meaning does not run on this server');
    clearTimeout(idleTimer);
    await ensureDir(MODELS_DIR);
    child ||= start();
    const id = ++jobs;
    const result = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiting.delete(id);
        reject(new Error('the model did not answer'));
        child?.kill('SIGKILL');
      }, LOAD_MS);
      waiting.set(id, { resolve, reject, timer });
    });
    child.send({ type: 'embed', id, texts });
    try {
      return await result;
    } finally {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(stop, IDLE_MS);
      idleTimer.unref?.();
    }
  });
  line = work.catch(() => {});
  return work;
}

/* ---------- what is remembered about each note ---------- */

// path -> { hash, vectors: Float32Array[] } (one row of numbers per piece of the note)
let known = null;
let saveTimer = null;
let changes = 0; // goes up whenever what is remembered changes, so worked-out pairs can be kept until then

async function load() {
  if (known) return known;
  known = new Map();
  try {
    const saved = JSON.parse(await fsp.readFile(FILE, 'utf8'));
    if (saved.model === MODEL) {
      for (const [rel, entry] of Object.entries(saved.notes || {})) {
        const all = new Float32Array(new Uint8Array(Buffer.from(entry.v, 'base64')).buffer);
        const size = all.length / entry.n;
        if (Number.isInteger(size) && size > 0) known.set(rel, { hash: entry.h, vectors: Array.from({ length: entry.n }, (_, i) => all.subarray(i * size, (i + 1) * size)) });
      }
    }
  } catch {
    /* nothing remembered yet */
  }
  return known;
}

function saveSoon() {
  changes += 1;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    const notes = {};
    for (const [rel, entry] of known) {
      const all = new Float32Array(entry.vectors.length * (entry.vectors[0]?.length || 0));
      entry.vectors.forEach((v, i) => all.set(v, i * v.length));
      notes[rel] = { h: entry.hash, n: entry.vectors.length, v: Buffer.from(all.buffer).toString('base64') };
    }
    await writeFileAtomic(FILE, JSON.stringify({ model: MODEL, notes })).catch((err) => console.error('meaning: could not save:', err.message));
  }, 5000);
  saveTimer.unref?.();
}

/** A note's words without the marks around them. */
function plain(text) {
  return String(text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)|!\[\[[^\]]*\]\]/g, ' ')
    .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2')
    .replace(/\[\[([^\]]+)\]\]/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[⏰🔁📎]|\d{4}-\d{2}-\d{2}( \d{2}:\d{2})?/gu, ' ')
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+[.)])\s+(\[[ xX]\]\s+)?/gm, '')
    .replace(/[*_~`|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** A note cut into pieces the model can read, each starting with the note's name. */
function piecesOf(note) {
  const words = plain(`${note.body}\n${note.fileText || ''}`);
  const out = [];
  let rest = words;
  while (rest && out.length < MAX_PIECES) {
    let cut = rest.length <= PIECE_CHARS ? rest.length : rest.lastIndexOf(' ', PIECE_CHARS);
    if (cut < PIECE_CHARS / 2) cut = Math.min(rest.length, PIECE_CHARS);
    out.push(`${note.title}. ${rest.slice(0, cut)}`);
    rest = rest.slice(cut).trim();
  }
  return out.length ? out : [note.title];
}

const hashOf = (pieces) => crypto.createHash('sha1').update(pieces.join('\n')).digest('hex').slice(0, 20);

/* ---------- reading the notes, in the background ---------- */

let reading = false;
let again = false;
const state = { total: 0, read: 0, failed: null };

/** Read every note that is new or has changed since it was last read; forget the ones that are gone. */
export async function catchUp() {
  if (!available()) return;
  if (reading) {
    again = true;
    return;
  }
  reading = true;
  try {
    const index = await load();
    const notes = (await vault.everyNote()).filter((n) => !n.path.startsWith('Templates/'));
    const present = new Set(notes.map((n) => n.path));
    for (const rel of [...index.keys()]) {
      if (!present.has(rel)) {
        index.delete(rel);
        saveSoon();
      }
    }
    state.total = notes.length;
    const todo = [];
    for (const note of notes) {
      const pieces = piecesOf(note);
      const hash = hashOf(pieces);
      if (index.get(note.path)?.hash !== hash) todo.push({ rel: note.path, pieces, hash });
    }
    state.read = notes.length - todo.length;
    for (const item of todo) {
      const vectors = await heavy.run('meaning', () => embed(item.pieces)); // takes turns with the other heavy work
      index.set(item.rel, { hash: item.hash, vectors });
      state.read += 1;
      state.failed = null;
      saveSoon();
      await new Promise((resolve) => setTimeout(resolve, 20)); // let a search in between
    }
    if (todo.length) console.log(`Search by meaning: read ${todo.length} ${todo.length === 1 ? 'note' : 'notes'} (${index.size} known).`);
  } catch (err) {
    state.failed = err.message;
    console.error('meaning: reading the notes stopped:', err.message);
  } finally {
    reading = false;
    if (again) {
      again = false;
      later();
    }
  }
}

let laterTimer = null;
/** Notes changed: read them again, once things have been quiet for a little while. */
export function later(ms = 15_000) {
  if (!available()) return;
  clearTimeout(laterTimer);
  laterTimer = setTimeout(() => catchUp(), ms);
  laterTimer.unref?.();
}

/* ---------- asking ---------- */

function dot(a, b) {
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) sum += a[i] * b[i];
  return sum;
}

/**
 * The notes closest in meaning to the words: [{ path, score }], best first. Returns nothing rather than
 * making a search wait: when the model is not running yet it is started for the next search.
 */
export async function search(query, { limit = 8, skip = [] } = {}) {
  const q = plain(query).slice(0, 300);
  if (!available() || crashes >= 3 || q.length < 3) return [];
  const index = await load();
  if (index.size === 0) return [];
  const asked = embed([q]);
  asked.catch(() => {});
  // A model that is still starting gets a moment; after that this search goes without it and the next one has it.
  const answer = warm ? await asked : await Promise.race([asked, new Promise((resolve) => setTimeout(() => resolve(null), 2500).unref?.())]);
  if (!answer) return [];
  const [vector] = answer;
  const left = new Set(skip);
  const scored = [];
  for (const [rel, entry] of index) {
    if (left.has(rel)) continue;
    let best = -1;
    for (const v of entry.vectors) best = Math.max(best, dot(vector, v));
    if (best >= CLOSE_ENOUGH) scored.push({ path: rel, score: best });
  }
  scored.sort((a, b) => b.score - a.score);
  // Only the ones that stand out: well below the best match is noise.
  return scored.filter((s) => s.score >= scored[0].score - 0.12).slice(0, limit);
}

/** The notes most like this one: [{ path, score }], most alike first. Needs no model: the numbers are compared. */
export async function similar(rel, limit = 5) {
  if (!available()) return [];
  const index = await load();
  const mine = index.get(rel);
  if (!mine) return [];
  const scored = [];
  for (const [other, entry] of index) {
    if (other === rel) continue;
    let best = -1;
    for (const a of mine.vectors) for (const b of entry.vectors) best = Math.max(best, dot(a, b));
    if (best >= ALIKE_ENOUGH) scored.push({ path: other, score: best });
  }
  return scored.sort((a, b) => b.score - a.score).slice(0, limit);
}

/**
 * Notes that are alike, for the graph: each note keeps its few closest, so a note that is about
 * everything does not join to every other one. [{ source, target, score }], each pair once.
 */
export function alikePairs(index, { perNote = 3, min = ALIKE_ENOUGH } = {}) {
  const items = [...index].filter(([, e]) => e.vectors.length > 0);
  // A big vault compares the first pieces only, so the graph still opens quickly.
  const pieces = items.length > 400 ? 2 : MAX_PIECES;
  const best = items.map(() => []);
  for (let i = 0; i < items.length; i += 1) {
    const a = items[i][1].vectors.slice(0, pieces);
    for (let j = i + 1; j < items.length; j += 1) {
      const b = items[j][1].vectors.slice(0, pieces);
      let score = -1;
      for (const x of a) for (const y of b) score = Math.max(score, dot(x, y));
      if (score < min) continue;
      best[i].push({ other: j, score });
      best[j].push({ other: i, score });
    }
  }
  const out = new Map();
  best.forEach((list, i) => {
    list.sort((x, y) => y.score - x.score);
    for (const { other, score } of list.slice(0, perNote)) {
      const [s, t] = items[i][0] < items[other][0] ? [items[i][0], items[other][0]] : [items[other][0], items[i][0]];
      out.set(`${s}\n${t}`, { source: s, target: t, score: Math.round(score * 100) / 100 });
    }
  });
  return [...out.values()];
}

let pairsKept = { changes: -1, pairs: [] };
/** The alike pairs of every note read so far. Needs no model: the remembered numbers are compared. */
export async function graphPairs() {
  if (!available()) return [];
  const index = await load();
  if (pairsKept.changes !== changes) pairsKept = { changes, pairs: alikePairs(index) };
  return pairsKept.pairs;
}

/** Where things stand, for Settings. */
export function status() {
  let modelReady = false;
  try {
    modelReady = fs.readdirSync(path.join(MODELS_DIR, ...MODEL.split('/'), 'onnx')).length > 0;
  } catch {
    modelReady = false;
  }
  return { available: available() && crashes < 3, modelReady, total: state.total, read: state.read, reading, failed: crashes >= 3 ? 'The server does not have the memory for it.' : state.failed };
}

export { stop };
