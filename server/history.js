import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { SYSTEM_DIR } from './config.js';
import { JsonFile, ensureDir, notFound, writeFileAtomic } from './util.js';

/**
 * Version history: before a note's text is replaced, the text it had is kept. The owner can look at how a
 * note read yesterday or last week and put that back, and can undo what an AI agent changed.
 *
 * A version is the whole file as it was, with the moment it was replaced and who replaced it
 * (`by`: an agent's name, or null for the owner in the app).
 */

const DIR = path.join(SYSTEM_DIR, 'history');
// notes[path] = { id: the note's folder here, changed: the latest change by an agent the owner has not answered }
const index = new JsonFile(path.join(DIR, 'index.json'), { notes: {} });

const OWNER_EVERY_MS = 10 * 60 * 1000; // while the owner types, one version per ten minutes is plenty
const KEEP_PER_NOTE = 60;
const KEEP_DAYS = 90;
const ALWAYS_KEEP = 5;
const MAX_CHARS = 2_000_000;

/* ---------- who is changing things ---------- */

const actor = new AsyncLocalStorage();

/** Run `work` as an AI agent: every note it changes is remembered as changed by `name`. */
export const as = (name, work) => actor.run({ name: String(name || 'An AI agent').slice(0, 60) }, work);
const who = () => actor.getStore()?.name ?? null;

/* ---------- keeping ---------- */

const lastKept = new Map(); // path -> { at, by }: the newest version kept since the app started
const hex = (bytes) => crypto.randomBytes(bytes).toString('hex');
const fileOk = (name) => /^\d{13}-[a-f0-9]{6}\.json$/.test(name);

async function versionFiles(id) {
  const names = await fsp.readdir(path.join(DIR, id)).catch(() => []);
  return names.filter(fileOk).sort().reverse(); // newest first
}

/**
 * Called just before a note is written. Keeps the text it had, unless nothing changes or the owner's
 * last version is only minutes old (`always` keeps it even then: used when a version is put back).
 */
export async function keep(rel, before, after, { always = false } = {}) {
  if (typeof before !== 'string' || before === after || before.length > MAX_CHARS) return;
  const by = who();
  const now = Date.now();
  const recent = lastKept.get(rel);
  const skip = !always && by === null && recent && recent.by === null && now - recent.at < OWNER_EVERY_MS;
  try {
    let entry = index.read().notes?.[rel];
    if (!skip) {
      const id = entry?.id || hex(8);
      const name = `${String(now).padStart(13, '0')}-${hex(3)}.json`;
      await ensureDir(path.join(DIR, id));
      await writeFileAtomic(path.join(DIR, id, name), JSON.stringify({ at: now, by, text: before }));
      lastKept.set(rel, { at: now, by });
      entry = { ...(entry || {}), id };
      // An agent's change waits for the owner's answer; the owner's own change is the answer.
      if (by !== null) entry.changed = { by, at: now, version: entry.changed?.version || name.slice(0, -5) };
      else delete entry.changed;
      await index.update((state) => {
        state.notes ||= {};
        state.notes[rel] = entry;
      });
      await prune(id);
    } else if (entry?.changed) {
      await index.update((state) => {
        if (state.notes?.[rel]) delete state.notes[rel].changed;
      });
    }
  } catch (err) {
    console.error('a version could not be kept:', err.message); // the note itself is still saved
  }
}

async function prune(id) {
  const files = await versionFiles(id);
  const tooOld = Date.now() - KEEP_DAYS * 24 * 60 * 60 * 1000;
  const drop = files.filter((name, i) => i >= KEEP_PER_NOTE || (i >= ALWAYS_KEEP && Number(name.slice(0, 13)) < tooOld));
  for (const name of drop) await fsp.rm(path.join(DIR, id, name), { force: true });
}

/** A note got a new name or folder: its history goes with it. */
export async function moved(from, to) {
  if (!index.read().notes?.[from]) return;
  if (lastKept.has(from)) lastKept.set(to, lastKept.get(from));
  lastKept.delete(from);
  await index
    .update((state) => {
      state.notes[to] = state.notes[from];
      delete state.notes[from];
    })
    .catch(() => {});
}

/**
 * Keep one text as a version whatever the timing: words typed on a device that were never saved, put aside
 * when the owner chose the other device's text instead. Marked as a draft so the list can say so.
 */
export async function keepCopy(rel, text, { draft = false } = {}) {
  if (typeof text !== 'string' || text.length > MAX_CHARS) throw new Error('That text is too long to keep.');
  const now = Date.now();
  const id =
    index.read().notes?.[rel]?.id ||
    (await index.update((state) => {
      state.notes ||= {};
      state.notes[rel] ||= {};
      state.notes[rel].id ||= hex(8);
      return state.notes[rel].id;
    }));
  const name = `${String(now).padStart(13, '0')}-${hex(3)}.json`;
  await ensureDir(path.join(DIR, id));
  await writeFileAtomic(path.join(DIR, id, name), JSON.stringify({ at: now, by: null, ...(draft ? { draft: true } : {}), text }));
  await prune(id);
  return name.slice(0, -5);
}

/**
 * A note went to the trash: its history leaves the note's place with it, so a new note with the same name
 * starts with none. Answers the history's own name, to give back (`attach`) or remove (`drop`) later.
 */
export async function detach(rel) {
  const entry = index.read().notes?.[rel];
  lastKept.delete(rel);
  if (!entry?.id) return null;
  await index.update((state) => {
    delete state.notes[rel];
  });
  return entry.id;
}

/** A note came back from the trash, perhaps under another name: its history comes back with it. */
export async function attach(rel, id) {
  if (!/^[a-f0-9]{16}$/.test(String(id || ''))) return;
  await index.update((state) => {
    state.notes ||= {};
    const current = state.notes[rel];
    if (current?.id && current.id !== id) return; // something else has a history here now: keep that one
    state.notes[rel] = { id };
  });
}

/** A note was deleted for good: so is every earlier version of it. */
export async function drop(id) {
  if (!/^[a-f0-9]{16}$/.test(String(id || ''))) return;
  const stillUsed = Object.values(index.read().notes || {}).some((entry) => entry?.id === id);
  if (stillUsed) return;
  await fsp.rm(path.join(DIR, id), { recursive: true, force: true });
}

/** The history kept under a note's place, if any (for notes that went to the trash before histories moved with them). */
export const idOf = (rel) => index.read().notes?.[rel]?.id || null;

/** Forget that a place has a history (its note is gone for good), and remove the history. */
export async function forget(rel) {
  const id = await detach(rel);
  if (id) await drop(id);
}

/* ---------- reading ---------- */

/** What an agent last changed in this note, while the owner has not edited it since or said it is fine. */
export function changeBy(rel) {
  const changed = index.read().notes?.[rel]?.changed;
  return changed ? { by: changed.by, at: changed.at, version: changed.version } : null;
}

/** The owner has seen the agent's change and keeps it. */
export async function accept(rel) {
  if (!index.read().notes?.[rel]?.changed) return;
  await index.update((state) => {
    if (state.notes?.[rel]) delete state.notes[rel].changed;
  });
}

/** The versions kept for a note, newest first: { id, at, by, chars }. */
export async function list(rel) {
  const id = index.read().notes?.[rel]?.id;
  if (!id) return [];
  const out = [];
  for (const name of await versionFiles(id)) {
    try {
      const version = JSON.parse(await fsp.readFile(path.join(DIR, id, name), 'utf8'));
      out.push({ id: name.slice(0, -5), at: version.at, by: version.by ?? null, chars: String(version.text ?? '').length, ...(version.draft ? { draft: true } : {}) });
    } catch {
      /* a broken file is left out */
    }
  }
  return out;
}

/** One version: { id, at, by, text } where text is the whole file as it was. */
export async function read(rel, versionId) {
  const id = index.read().notes?.[rel]?.id;
  if (!id || !fileOk(`${versionId}.json`)) throw notFound('That version is no longer kept.');
  try {
    const version = JSON.parse(await fsp.readFile(path.join(DIR, id, `${versionId}.json`), 'utf8'));
    return { id: versionId, at: version.at, by: version.by ?? null, text: String(version.text ?? ''), ...(version.draft ? { draft: true } : {}) };
  } catch {
    throw notFound('That version is no longer kept.');
  }
}
