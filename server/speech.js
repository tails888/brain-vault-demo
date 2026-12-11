import { execFile, fork } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { SYSTEM_DIR } from './config.js';
import { ensureDir } from './util.js';

/**
 * Speech to text for voice notes and videos. The work happens in server/speech-worker.js, a separate
 * process at low priority that is started when there is something to write down and stopped a little
 * after, so the memory the model needs (about 700 MB) is only taken while it works.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const WORKER = path.join(here, 'speech-worker.js');
export const MODELS_DIR = path.join(SYSTEM_DIR, 'models');
const LOAD_MS = 30 * 60 * 1000; // the first time, the model (about 240 MB) is downloaded
const QUIET_MS = 20 * 60 * 1000; // no sign of life for this long: the job is given up
const IDLE_MS = 90 * 1000;

/**
 * Whisper small writes down Latvian and the other languages well enough to search by. If the server
 * cannot give it the memory it needs (the process is killed mid-way), the base model, which needs
 * about a third less, takes over from then on.
 */
const MODELS = { small: 'onnx-community/whisper-small', base: 'onnx-community/whisper-base' };
const SMALLER = path.join(MODELS_DIR, 'use-smaller-model');
let size = fs.existsSync(SMALLER) ? 'base' : 'small';
export const modelName = () => size;

/* ---------- ffmpeg ---------- */

let ffmpegCheck = null;

function ffmpegPath() {
  try {
    const found = require('@ffmpeg-installer/ffmpeg').path;
    // Some installs skip the package's own "chmod u+x": make sure it can run.
    try {
      fs.chmodSync(found, 0o755);
    } catch {
      /* read-only: try it as it is */
    }
    return found;
  } catch {
    return 'ffmpeg'; // one on the system, if there is one
  }
}

/** The ffmpeg to use, or null when none runs here. */
export function ffmpeg() {
  ffmpegCheck ||= new Promise((resolve) => {
    const file = ffmpegPath();
    execFile(file, ['-hide_banner', '-version'], { timeout: 15_000 }, (err, out) => resolve(!err && /ffmpeg version/.test(out) ? file : null));
  });
  return ffmpegCheck;
}

let libraryCheck = null;

/** True when speech can be written down here: ffmpeg runs and the speech library is installed. */
export function available() {
  libraryCheck ||= (async () => {
    try {
      require.resolve('@huggingface/transformers');
    } catch {
      return false;
    }
    return Boolean(await ffmpeg());
  })();
  return libraryCheck;
}

/** True once the model has been downloaded. */
export function modelReady() {
  try {
    return fs.readdirSync(path.join(MODELS_DIR, ...MODELS[size].split('/'), 'onnx')).some((name) => name.startsWith('decoder_model_merged'));
  } catch {
    return false;
  }
}

/* ---------- the worker ---------- */

let child = null;
let job = null; // { id, resolve, reject, timer, onProgress }
let idleTimer = null;
let jobs = 0;

function finish(err, value) {
  const current = job;
  job = null;
  if (!current) return;
  clearTimeout(current.timer);
  if (err) current.reject(err);
  else current.resolve(value);
}

function stop() {
  clearTimeout(idleTimer);
  const old = child;
  child = null;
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
    env: { ...process.env, SPEECH_MODELS: MODELS_DIR, SPEECH_MODEL: MODELS[size], ORT_LOG_LEVEL: '3' },
    execArgv: [],
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  try {
    os.setPriority(worker.pid, 15); // the people using the vault come first
  } catch {
    /* not allowed here */
  }
  worker.stderr?.on('data', (chunk) => {
    const text = String(chunk).trim();
    if (text && !/warn|No language specified/i.test(text)) console.warn('speech:', text.slice(0, 300));
  });
  worker.on('message', (msg) => {
    if (!job || msg?.id !== job.id) return;
    if (msg.type === 'progress') {
      clearTimeout(job.timer);
      job.timer = setTimeout(() => {
        finish(new Error('writing down the recording took too long'));
        worker.kill('SIGKILL');
      }, QUIET_MS);
      job.onProgress?.(msg);
    } else if (msg.type === 'done') finish(null, { text: msg.text || '', language: msg.language || null, seconds: msg.seconds || 0 });
    else if (msg.type === 'error') finish(new Error(msg.message || 'speech failed'));
  });
  worker.on('exit', (code, signal) => {
    const unexpected = child === worker; // not stopped by us
    if (unexpected) child = null;
    const err = new Error(`the speech process stopped (${signal || code})${signal === 'SIGKILL' ? ', perhaps for lack of memory' : ''}`);
    err.crashed = unexpected;
    finish(err);
  });
  // The host may refuse to start another process: the recording is tried again later, the server goes on.
  worker.on('error', (err) => {
    console.error('speech: the speech process failed:', err.message);
    if (child === worker) child = null;
    finish(new Error(`the speech process could not run (${err.code || err.message})`));
  });
  return worker;
}

/**
 * Write down what is said in one recording. `language` is a Whisper language name or code
 * ("latvian", "lv"), or "auto" to let the model tell. Resolves to { text, language, seconds }.
 */
export async function transcribe(file, options = {}) {
  try {
    return await run(file, options);
  } catch (err) {
    if (!err.crashed || size !== 'small') throw err;
    console.warn(`speech: ${err.message}; switching to the smaller model`);
    size = 'base';
    try {
      fs.writeFileSync(SMALLER, `The speech process stopped while using Whisper small (${new Date().toISOString()}). Delete this file to try small again.\n`);
    } catch {
      /* remembered until the next restart */
    }
    return run(file, options);
  }
}

async function run(file, { language = 'auto', maxSeconds = 7200, onProgress } = {}) {
  const ff = await ffmpeg();
  if (!ff) throw new Error('ffmpeg does not run on this server');
  if (job) throw new Error('busy');
  clearTimeout(idleTimer);
  await ensureDir(MODELS_DIR);
  child ||= start();
  const id = ++jobs;
  const threads = 1; // gentle on a shared server: a little slower, never in the way
  const result = new Promise((resolve, reject) => {
    job = {
      id,
      resolve,
      reject,
      onProgress,
      timer: setTimeout(() => {
        finish(new Error('the speech model did not get ready'));
        child?.kill('SIGKILL');
      }, LOAD_MS),
    };
  });
  child.send({ type: 'transcribe', id, file, ffmpeg: ff, language, maxSeconds, threads });
  try {
    return await result;
  } finally {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(stop, IDLE_MS);
    idleTimer.unref?.();
  }
}

export { stop };
