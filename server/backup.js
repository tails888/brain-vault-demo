import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import archiver from 'archiver';
import { configFile } from './auth.js';
import { GIT_MAX_FILE_BYTES, SYSTEM_DIR, VAULT_DIR } from './config.js';
import { addSystem } from './snapshots.js';
import { HttpError, JsonFile, bad, localDate, walk } from './util.js';

/* ---------- ZIP download ---------- */

/**
 * Stream the whole vault as a ZIP that opens directly in Obsidian. What the server knows about the notes
 * (words read out of photos and recordings, version history, the trash, share links) rides along in a hidden
 * ".brain-vault" folder, so nothing is lost when the vault is moved; keys and the password stay out.
 */
export async function streamZip(res) {
  const name = `Brain Vault ${localDate()}.zip`;
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
  const archive = archiver('zip', { zlib: { level: 1 } });
  archive.on('warning', (err) => console.warn('zip warning', err.message));
  archive.on('error', (err) => {
    console.error('zip error', err.message);
    res.destroy(err);
  });
  archive.pipe(res);
  archive.directory(VAULT_DIR, 'Brain Vault');
  await addSystem(archive, SYSTEM_DIR);
  return archive.finalize();
}

/* ---------- GitHub backup ---------- */

/**
 * Backs the vault up to a private GitHub repository through GitHub's web API.
 * No git program is needed and nothing is stored twice on the server.
 * Files bigger than 25 MB are skipped and listed in a small text file instead.
 */

const stateFile = new JsonFile(path.join(SYSTEM_DIR, 'backup-state.json'), {
  running: false,
  startedAt: 0,
  lastRun: 0,
  lastOk: 0,
  lastError: null,
  lastCommit: null,
  lastSummary: null,
  dirtySince: 0,
});
/** path -> { size, mtimeMs, sha } for files already uploaded to GitHub. */
const cacheFile = new JsonFile(path.join(SYSTEM_DIR, 'backup-cache.json'), {});

const API = 'https://api.github.com';
const STALE_RUN_MS = 20 * 60 * 1000;
const AUTO_DELAY_MS = 3 * 60 * 1000;
const SKIPPED_LIST = '_Large files not in this backup.md';

function settings() {
  const b = configFile.read().backup || {};
  return { repo: b.repo || '', branch: b.branch || 'main', token: b.token || '', auto: b.auto !== false };
}

export function backupStatus() {
  const s = settings();
  const state = stateFile.read();
  const running = state.running && Date.now() - state.startedAt < STALE_RUN_MS;
  return {
    configured: Boolean(s.repo && s.token),
    repo: s.repo,
    hasToken: Boolean(s.token),
    auto: s.auto,
    running,
    lastOk: state.lastOk || null,
    lastError: state.lastError,
    lastSummary: state.lastSummary,
    pending: Boolean(state.dirtySince),
  };
}

export async function saveBackupSettings({ repo, token, auto }) {
  let cleanRepo;
  if (repo !== undefined) {
    cleanRepo = String(repo)
      .trim()
      .replace(/^https?:\/\/github\.com\//i, '')
      .replace(/\.git$/i, '')
      .replace(/\/+$/, '');
    if (cleanRepo && !/^[\w.-]+\/[\w.-]+$/.test(cleanRepo)) throw bad('The repository should look like "your-name/brain-vault-backup".');
  }
  await configFile.update((cfg) => {
    cfg.backup = cfg.backup || {};
    if (cleanRepo !== undefined) cfg.backup.repo = cleanRepo;
    if (typeof token === 'string' && token.trim()) cfg.backup.token = token.trim();
    if (token === null) delete cfg.backup.token;
    if (auto !== undefined) cfg.backup.auto = Boolean(auto);
  });
  return backupStatus();
}

async function gh(method, url, body) {
  const { token } = settings();
  const res = await fetch(`${API}${url}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'brain-vault-backup',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    let detail = '';
    try {
      detail = (await res.json()).message || '';
    } catch {
      /* ignore */
    }
    const err = new Error(`GitHub said ${res.status}${detail ? `: ${detail}` : ''}`);
    err.status = res.status;
    throw err;
  }
  return res.status === 204 ? null : res.json();
}

function friendlyError(err) {
  if (err.status === 401) return 'GitHub did not accept the access token. Please create a new one and paste it in.';
  if (err.status === 403) return 'The access token is not allowed to write to this repository. It needs "Contents: Read and write".';
  if (err.status === 404) return 'GitHub could not find that repository with this token. Check the name and that the token can reach it.';
  if (err.status === 409) return 'The repository is empty. Add a README file to it on GitHub, then try again.';
  return err.message || 'The backup did not finish.';
}

async function blobSha(file, size) {
  const hash = crypto.createHash('sha1');
  hash.update(`blob ${size}\0`);
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

/** Test the connection without changing anything. */
export async function testBackup() {
  const { repo, token, branch } = settings();
  if (!repo || !token) throw bad('Add the repository name and access token first.');
  try {
    const info = await gh('GET', `/repos/${repo}`);
    if (!info.private) throw bad('That repository is public. Please make it private before backing up your notes.');
    if (info.permissions && info.permissions.push === false) throw bad('The access token can read this repository but not write to it.');
    await gh('GET', `/repos/${repo}/git/ref/heads/${branch}`);
    return { ok: true };
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw bad(friendlyError(err));
  }
}

async function runOnce() {
  const { repo, branch } = settings();
  const ref = await gh('GET', `/repos/${repo}/git/ref/heads/${branch}`);
  const headSha = ref.object.sha;
  const head = await gh('GET', `/repos/${repo}/git/commits/${headSha}`);
  const remoteTree = await gh('GET', `/repos/${repo}/git/trees/${head.tree.sha}?recursive=1`);
  const remote = new Map(remoteTree.tree.filter((e) => e.type === 'blob').map((e) => [e.path, e.sha]));
  const remoteShas = new Set(remote.values());

  const cache = structuredClone(cacheFile.read());
  const files = await walk(VAULT_DIR);
  const entries = [];
  const skipped = [];
  let uploaded = 0;
  let sinceSave = 0;

  for (const { abs, rel } of files) {
    let stat;
    try {
      stat = await fsp.stat(abs);
    } catch {
      continue;
    }
    if (stat.size > GIT_MAX_FILE_BYTES) {
      skipped.push({ rel, size: stat.size });
      continue;
    }
    const cached = cache[rel];
    let sha = cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs ? cached.sha : null;
    if (!sha) sha = await blobSha(abs, stat.size);
    const known = remoteShas.has(sha) || (cached && cached.sha === sha && cached.uploaded);
    if (!known) {
      const content = (await fsp.readFile(abs)).toString('base64');
      const blob = await gh('POST', `/repos/${repo}/git/blobs`, { content, encoding: 'base64' });
      sha = blob.sha;
      uploaded += 1;
      sinceSave += 1;
    }
    cache[rel] = { size: stat.size, mtimeMs: stat.mtimeMs, sha, uploaded: true };
    entries.push({ path: rel, mode: '100644', type: 'blob', sha });
    if (sinceSave >= 20) {
      await cacheFile.write(cache);
      sinceSave = 0;
      await stateFile.update((s) => {
        s.startedAt = Date.now(); // still alive
      });
    }
  }
  const present = new Set(files.map((f) => f.rel));
  for (const key of Object.keys(cache)) if (!present.has(key)) delete cache[key];
  await cacheFile.write(cache);

  if (skipped.length) {
    const lines = skipped.map((s) => `- ${s.rel} (${Math.round(s.size / 1024 / 1024)} MB)`).join('\n');
    entries.push({
      path: SKIPPED_LIST,
      mode: '100644',
      type: 'blob',
      content: `# Large files not in this backup\n\nThese files are bigger than 25 MB, which is too large for a GitHub backup.\nThey are safe on your server and included in the ZIP download.\n\n${lines}\n`,
    });
  }
  if (remote.has('README.md') && !entries.some((e) => e.path === 'README.md')) {
    entries.push({ path: 'README.md', mode: '100644', type: 'blob', sha: remote.get('README.md') });
  }

  const tree = await gh('POST', `/repos/${repo}/git/trees`, { tree: entries });
  if (tree.sha === head.tree.sha) return { changed: false, files: entries.length, uploaded: 0, skipped: skipped.length, commit: headSha };

  const commit = await gh('POST', `/repos/${repo}/git/commits`, {
    message: `Backup ${new Date().toISOString().slice(0, 16).replace('T', ' ')} (${uploaded} changed)`,
    tree: tree.sha,
    parents: [headSha],
  });
  await gh('PATCH', `/repos/${repo}/git/refs/heads/${branch}`, { sha: commit.sha });
  return { changed: true, files: entries.length, uploaded, skipped: skipped.length, commit: commit.sha };
}

let inFlight = null;

/** Start a backup now. Returns immediately; poll backupStatus() for the result. */
export function startBackup() {
  const { repo, token } = settings();
  if (!repo || !token) throw bad('Add the repository name and access token first.');
  const state = stateFile.read();
  if (inFlight || (state.running && Date.now() - state.startedAt < STALE_RUN_MS)) return backupStatus();

  inFlight = (async () => {
    await stateFile.update((s) => {
      s.running = true;
      s.startedAt = Date.now();
      s.lastError = null;
    });
    const dirtyAtStart = stateFile.read().dirtySince;
    try {
      let result;
      try {
        result = await runOnce();
      } catch (err) {
        if (err.status !== 422) throw err;
        await cacheFile.write({}); // GitHub forgot some uploaded files: start clean once
        result = await runOnce();
      }
      await stateFile.update((s) => {
        s.running = false;
        s.lastRun = Date.now();
        s.lastOk = Date.now();
        s.lastCommit = result.commit;
        s.lastSummary = result;
        if (s.dirtySince === dirtyAtStart) s.dirtySince = 0;
      });
    } catch (err) {
      console.error('backup failed:', err.message);
      await stateFile.update((s) => {
        s.running = false;
        s.lastRun = Date.now();
        s.lastError = friendlyError(err);
      });
    }
  })().finally(() => {
    inFlight = null;
  });
  return { ...backupStatus(), running: true };
}

let timer = null;

/** Call after anything is saved: schedules an automatic backup a few minutes later. */
export function markDirty() {
  const s = settings();
  if (!s.repo || !s.token || !s.auto) return;
  stateFile
    .update((state) => {
      if (!state.dirtySince) state.dirtySince = Date.now();
    })
    .catch(() => {});
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    try {
      startBackup();
    } catch {
      /* not configured */
    }
  }, AUTO_DELAY_MS);
  timer.unref?.();
}

/**
 * The server may be put to sleep between visits, which cancels timers.
 * Call this on incoming requests to catch up on a backup that is overdue.
 */
export function catchUpBackup() {
  const s = settings();
  if (!s.repo || !s.token || !s.auto || timer || inFlight) return;
  const state = stateFile.read();
  if (state.dirtySince && Date.now() - state.dirtySince > AUTO_DELAY_MS) {
    if (state.lastRun && Date.now() - state.lastRun < AUTO_DELAY_MS) return; // do not hammer after a failure
    try {
      startBackup();
    } catch {
      /* not configured */
    }
  }
}
