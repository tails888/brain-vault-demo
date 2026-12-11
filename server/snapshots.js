import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import archiver from 'archiver';
import { DATA_DIR, IS_PROD, SYSTEM_DIR, VAULT_DIR } from './config.js';
import * as heavy from './heavy.js';
import { JsonFile, ensureDir, notFound, walk } from './util.js';

/**
 * Automatic copies: every night the server copies the whole vault, with what it knows about it (words read
 * out of photos and recordings, version history, the trash, share links, settings), into a folder of its
 * own outside the site's folder. A file that has not changed since the night before is not stored again: the
 * new copy points at the same bytes (a hard link), so a month of nightly copies takes little more room than one.
 *
 * Every copy is a plain folder that can be put back by hand, and can be downloaded as a ZIP from Settings.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const CHECK_EVERY_MS = 30 * 60 * 1000;
const NIGHT_HOUR = 3; // on the owner's clock
const NAME = /^\d{4}-\d{2}-\d{2}$/;

const state = new JsonFile(path.join(SYSTEM_DIR, 'snapshots.json'), { on: true, last: null, error: null, bytes: 0, dir: null });

/** Parts of the system folder that are rebuilt by themselves (models, previews, search numbers) or only last minutes. */
const SKIP_SYSTEM = /^(models|thumbs|meaning|uploads|tessdata)(\/|$)|^(sessions|passkey-tickets|backup-cache|backup-state|snapshots|captures)\.json$|^stamp$|\.tmp$|\.broken-\d+$/;
/** Left out of a ZIP that leaves the server: the password's fingerprint, agent keys, the reminder signing key. */
const SECRET_SYSTEM = /^(config|agents|reminders|agent-links)\.json$/;

/* ---------- where the copies go ---------- */

let place = null;

/** The folder for the copies: outside the site's own folder, so they outlive a move to another address. */
async function folder() {
  if (place) return place;
  const wanted = [];
  if (process.env.BRAIN_VAULT_BACKUPS) wanted.push(path.resolve(process.env.BRAIN_VAULT_BACKUPS));
  else if (IS_PROD) {
    let home = os.homedir();
    try {
      home = os.userInfo().homedir || home; // the account's own home, above the site's folder
    } catch {
      /* not known here */
    }
    wanted.push(path.join(home, 'brain-vault-backups'));
  }
  wanted.push(`${DATA_DIR}-backups`); // next to the vault
  for (const dir of wanted) {
    try {
      await ensureDir(dir);
      await fsp.access(dir, fs.constants.W_OK);
      if (dir === DATA_DIR || dir.startsWith(DATA_DIR + path.sep)) continue; // never inside the vault itself
      place = dir;
      return place;
    } catch {
      /* try the next place */
    }
  }
  throw new Error('No folder for the automatic copies can be written to.');
}

/* ---------- making one ---------- */

const dayOn = (at, zone) => {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: zone || undefined, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
  } catch {
    return new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
  }
};
const hourOn = (at, zone) => {
  try {
    return Number(new Intl.DateTimeFormat('en-GB', { timeZone: zone || undefined, hour: '2-digit', hourCycle: 'h23' }).format(at));
  } catch {
    return new Date(at).getHours();
  }
};

/** The copies there are, newest first. */
async function copies(dir) {
  const names = await fsp.readdir(dir).catch(() => []);
  return names.filter((n) => NAME.test(n)).sort().reverse();
}

/** Files to copy: [{ abs, rel }] with rel starting "vault/" or "system/". */
async function filesToCopy() {
  const out = [];
  for (const { abs, rel } of await walk(VAULT_DIR)) out.push({ abs, rel: `vault/${rel}` });
  for (const { abs, rel } of await walk(SYSTEM_DIR, { skip: (r) => SKIP_SYSTEM.test(r) })) out.push({ abs, rel: `system/${rel}` });
  return out;
}

/** Copy one file, or point at the copy made last time when the file has not changed since. */
async function place1(file, target, previous) {
  const stat = await fsp.stat(file.abs);
  await ensureDir(path.dirname(target));
  if (previous) {
    const before = path.join(previous, file.rel);
    try {
      const old = await fsp.stat(before);
      if (old.size === stat.size && Math.abs(old.mtimeMs - stat.mtimeMs) < 2) {
        await fsp.link(before, target);
        return { size: stat.size, linked: true };
      }
    } catch {
      /* not in last night's copy, or no links here: copy it */
    }
  }
  await fsp.copyFile(file.abs, target);
  await fsp.utimes(target, stat.atime, stat.mtime).catch(() => {});
  return { size: stat.size, linked: false };
}

/** Space the copies take together: each stored file counted once, however many copies point at it. */
async function spaceUsed(dir) {
  const seen = new Set();
  let bytes = 0;
  for (const name of await copies(dir)) {
    for (const { abs } of await walk(path.join(dir, name))) {
      try {
        const stat = await fsp.stat(abs);
        const key = `${stat.dev}:${stat.ino}`;
        if (seen.has(key)) continue;
        seen.add(key);
        bytes += stat.size;
      } catch {
        /* gone meanwhile */
      }
    }
  }
  return bytes;
}

/**
 * Which copies to keep: every one from the last 14 days, then one a week for two months, then one a month
 * for half a year.
 */
export function toKeep(names, today) {
  const keep = new Set();
  const weeks = new Set();
  const months = new Set();
  const now = Date.parse(`${today}T12:00:00Z`);
  for (const name of [...names].sort().reverse()) {
    const age = Math.round((now - Date.parse(`${name}T12:00:00Z`)) / DAY_MS);
    if (age < 14) keep.add(name);
    else if (age < 63) {
      const week = Math.floor(Date.parse(`${name}T12:00:00Z`) / (7 * DAY_MS));
      if (!weeks.has(week)) {
        weeks.add(week);
        keep.add(name);
      }
    } else if (age < 190) {
      const month = name.slice(0, 7);
      if (!months.has(month)) {
        months.add(month);
        keep.add(name);
      }
    }
  }
  return keep;
}

let making = null;

/** Make tonight's copy now (or today's, when asked from Settings). Resolves to what was made. */
export function makeCopy({ zone } = {}) {
  making ||= heavy
    .run('backup', () => makeNow(zone))
    .finally(() => {
      making = null;
    });
  return making;
}

async function makeNow(zone) {
  const started = Date.now();
  try {
    const dir = await folder();
    const today = dayOn(started, zone);
    const earlier = (await copies(dir)).filter((n) => n !== today);
    const previous = earlier.length ? path.join(dir, earlier[0]) : null;
    const building = path.join(dir, `.building-${started}`);
    await fsp.rm(building, { recursive: true, force: true });
    let files = 0;
    let bytes = 0;
    let fresh = 0;
    for (const file of await filesToCopy()) {
      try {
        const done = await place1(file, path.join(building, file.rel), previous);
        files += 1;
        bytes += done.size;
        if (!done.linked) fresh += done.size;
      } catch (err) {
        if (err.code !== 'ENOENT') throw err; // a file that went away meanwhile is simply not in this copy
      }
    }
    await ensureDir(path.join(building, 'vault'));
    // Swap in the finished copy: a copy that stopped half-way never takes the place of a whole one.
    const target = path.join(dir, today);
    const old = path.join(dir, `.old-${started}`);
    if (fs.existsSync(target)) await fsp.rename(target, old);
    await fsp.rename(building, target);
    await fsp.rm(old, { recursive: true, force: true });
    // Old copies go, as the rule above says; leftovers of copies that stopped half-way too.
    const keep = toKeep(await copies(dir), today);
    for (const name of await copies(dir)) if (!keep.has(name)) await fsp.rm(path.join(dir, name), { recursive: true, force: true });
    for (const name of await fsp.readdir(dir)) if (/^\.(building|old)-\d+$/.test(name) && !name.endsWith(String(started))) await fsp.rm(path.join(dir, name), { recursive: true, force: true });
    const total = await spaceUsed(dir);
    const last = { name: today, at: Date.now(), files, bytes, fresh, seconds: Math.round((Date.now() - started) / 1000) };
    await state.update((s) => {
      s.last = last;
      s.error = null;
      s.bytes = total;
      s.dir = dir;
    });
    console.log(`Automatic copy ${today}: ${files} files, ${Math.round(fresh / 1024)} KB new, in ${last.seconds} s.`);
    return last;
  } catch (err) {
    console.error('the automatic copy failed:', err.message);
    await state.update((s) => {
      s.error = { at: Date.now(), message: err.message };
    });
    throw err;
  }
}

/* ---------- every night ---------- */

let timer = null;

/** Look every half hour: after 3 at night on the owner's clock, make that day's copy if there is none yet. */
export function start(zoneOf = () => null) {
  const check = async () => {
    if (state.read().on === false || making) return;
    try {
      const zone = zoneOf();
      const now = Date.now();
      const dir = await folder();
      const names = await copies(dir);
      const today = dayOn(now, zone);
      const lastAt = state.read().last?.at || 0;
      const due = names[0] !== today && (hourOn(now, zone) >= NIGHT_HOUR || now - lastAt > 30 * 60 * 60 * 1000 || names.length === 0);
      if (due) await makeCopy({ zone });
    } catch {
      /* noted in the state; tried again in half an hour */
    }
  };
  clearInterval(timer);
  timer = setInterval(check, CHECK_EVERY_MS);
  timer.unref?.();
  setTimeout(check, 2 * 60 * 1000).unref?.();
}

/* ---------- for Settings ---------- */

export async function status() {
  const s = state.read();
  let list = [];
  let dir = s.dir;
  try {
    dir = await folder();
    list = await copies(dir);
  } catch {
    list = [];
  }
  return { on: s.on !== false, last: s.last, error: s.error, bytes: s.bytes || 0, copies: list, place: dir ? dir.replace(os.homedir(), '~') : null, running: Boolean(making) };
}

export async function setOn(on) {
  await state.update((s) => {
    s.on = Boolean(on);
  });
  return status();
}

/**
 * One copy as a ZIP that opens in Obsidian: the notes and files at the top, what the server knew about them
 * in a hidden ".brain-vault" folder. Keys and the password's fingerprint stay on the server.
 */
export async function streamCopy(name, res) {
  if (!NAME.test(String(name))) throw notFound('That copy is not kept.');
  const dir = await folder();
  const root = path.join(dir, name);
  if (!fs.existsSync(root)) throw notFound('That copy is not kept any more.');
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="Brain Vault ${name}.zip"`);
  const archive = archiver('zip', { zlib: { level: 1 } });
  archive.on('warning', (err) => console.warn('zip warning', err.message));
  archive.on('error', (err) => {
    console.error('zip error', err.message);
    res.destroy(err);
  });
  archive.pipe(res);
  archive.directory(path.join(root, 'vault'), 'Brain Vault');
  await addSystem(archive, path.join(root, 'system'));
  return archive.finalize();
}

/** Add what the server knows about the notes (not its keys) to a ZIP, under "Brain Vault/.brain-vault/". */
export async function addSystem(archive, systemDir) {
  for (const { abs, rel } of await walk(systemDir, { skip: (r) => SKIP_SYSTEM.test(r) })) {
    if (SECRET_SYSTEM.test(rel)) continue;
    archive.file(abs, { name: `Brain Vault/.brain-vault/${rel}` });
  }
}

