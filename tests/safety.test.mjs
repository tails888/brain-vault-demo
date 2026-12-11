import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';

// A throwaway vault (and a place for its nightly copies): set before the server's files are loaded.
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'bv-safety-'));
process.env.BRAIN_VAULT_DATA = path.join(DATA, 'data');
process.env.BRAIN_VAULT_BACKUPS = path.join(DATA, 'copies');
const vault = await import('../server/vault.js');
const history = await import('../server/history.js');
const uploads = await import('../server/uploads.js');
const agents = await import('../server/agents.js');
const snapshots = await import('../server/snapshots.js');
const heavy = await import('../server/heavy.js');
const { JsonFile } = await import('../server/util.js');

test.after(() => fs.rmSync(DATA, { recursive: true, force: true }));

test('many quick changes to one settings file all land', async () => {
  const store = new JsonFile(path.join(DATA, 'count.json'), { n: 0, seen: [] });
  await Promise.all(
    Array.from({ length: 40 }, (_, i) =>
      store.update(async (state) => {
        await new Promise((resolve) => setTimeout(resolve, Math.random() * 5));
        state.n += 1;
        state.seen.push(i);
      }),
    ),
  );
  const saved = JSON.parse(fs.readFileSync(path.join(DATA, 'count.json'), 'utf8'));
  assert.equal(saved.n, 40);
  assert.equal(saved.seen.length, 40);
});

test('a settings file that cannot be read is put aside, not lost', async () => {
  const file = path.join(DATA, 'broken.json');
  fs.writeFileSync(file, '{ not json');
  const store = new JsonFile(file, { ok: true });
  assert.deepEqual(store.read(), { ok: true });
  assert.ok(fs.readdirSync(DATA).some((name) => name.startsWith('broken.json.broken-')));
});

test('notes with the same name made at the same moment are both kept', async () => {
  const made = await Promise.all(Array.from({ length: 6 }, (_, i) => vault.createNote({ title: 'Same name', content: `Note number ${i}` })));
  assert.equal(new Set(made.map((n) => n.path)).size, 6);
  for (const [i, note] of made.entries()) assert.match((await vault.getNote(note.path)).content, new RegExp(`Note number ${i}`));
});

test('files with the same name saved in the same second are both kept', async () => {
  const saved = await Promise.all(Array.from({ length: 5 }, (_, i) => uploads.saveStream(Readable.from([Buffer.from(`file ${i}`)]), 'photo.jpg', 'image/jpeg')));
  assert.equal(new Set(saved.map((f) => f.path)).size, 5);
  const texts = saved.map((f) => fs.readFileSync(path.join(DATA, 'data', 'vault', f.path), 'utf8')).sort();
  assert.deepEqual(texts, ['file 0', 'file 1', 'file 2', 'file 3', 'file 4']);
});

test('ticking a task while text is added to the same note keeps both', async () => {
  const note = await vault.createNote({ title: 'Shopping', content: '- [ ] milk\n- [ ] bread' });
  await Promise.all([
    vault.toggleTask(note.path, 0, true),
    vault.editNote(note.path, ({ body }) => ({ body: `${body}\n- [ ] eggs` })),
  ]);
  const text = (await vault.getNote(note.path)).content;
  assert.match(text, /- \[x\] milk/);
  assert.match(text, /- \[ \] eggs/);
});

test('a note that is renamed while it is saved does not come back under its old name', async () => {
  const note = await vault.createNote({ title: 'Old name', content: 'Words.' });
  const [renamed, saved] = await Promise.allSettled([vault.renameNote(note.path, 'New name'), vault.saveNote(note.path, { content: 'More words.' })]);
  assert.equal(renamed.status, 'fulfilled');
  assert.equal(saved.status, 'rejected'); // the app follows the note to its new name and saves there
  assert.equal(await vault.hasNote(note.path), false);
  assert.equal(await vault.hasNote(renamed.value.path), true);
});

test('a deleted note takes its history to the trash, gets it back when restored, and loses it when deleted for good', async () => {
  const note = await vault.createNote({ title: 'Secret', content: 'One.' });
  await vault.saveNote(note.path, { content: 'Two.' });
  assert.equal((await vault.listVersions(note.path)).length, 1);

  const { trashId } = await vault.deleteNote(note.path);
  // A new note with the same name starts with no history.
  const other = await vault.createNote({ title: 'Secret', content: 'Something else.' });
  assert.equal(other.path, note.path);
  assert.equal((await vault.listVersions(other.path)).length, 0);
  await vault.deleteNote(other.path);
  const second = (await vault.listTrash()).find((t) => t.id !== trashId);

  const back = await vault.restoreNote(trashId);
  assert.equal((await vault.listVersions(back.path)).length, 1);

  const { trashId: again } = await vault.deleteNote(back.path);
  const historyDirs = () => fs.readdirSync(path.join(DATA, 'data', 'system', 'history')).filter((n) => n !== 'index.json');
  const before = historyDirs().length;
  await vault.purgeTrash(again);
  assert.equal(historyDirs().length, before - 1);
  if (second) await vault.purgeTrash(second.id);
});

test('words typed on a device that were never saved can be kept in the history', async () => {
  const note = await vault.createNote({ title: 'Clash', content: 'From the computer.' });
  const kept = await vault.keepDraft(note.path, 'From the phone.');
  assert.equal(kept.kept, true);
  const versions = await vault.listVersions(note.path);
  assert.equal(versions[0].draft, true);
  assert.equal((await vault.getVersion(note.path, versions[0].id)).content.trim(), 'From the phone.');
  // The note itself is not changed.
  assert.equal((await vault.getNote(note.path)).content.trim(), 'From the computer.');
});

test('choosing my text over another device keeps the other text, even minutes after the last version', async () => {
  const note = await vault.createNote({ title: 'Two devices', content: 'Start.' });
  await vault.saveNote(note.path, { content: 'Phone text.' }); // a version of "Start." is kept now
  await vault.saveNote(note.path, { content: 'Computer text.' }); // within ten minutes: no new version
  await vault.saveNote(note.path, { content: 'Phone wins.', replacing: true });
  const texts = await Promise.all((await vault.listVersions(note.path)).map(async (v) => (await vault.getVersion(note.path, v.id)).content.trim()));
  assert.ok(texts.includes('Computer text.'));
});

test('heavy work takes turns', async () => {
  let running = 0;
  let most = 0;
  await Promise.all(
    Array.from({ length: 5 }, () =>
      heavy.run('test', async () => {
        running += 1;
        most = Math.max(most, running);
        await new Promise((resolve) => setTimeout(resolve, 5));
        running -= 1;
      }),
    ),
  );
  assert.equal(most, 1);
});

test('agent keys: a connector key lasts a day, its refresh renews it, and everything can be disconnected at once', async () => {
  const { key } = await agents.createKey('Script', false);
  const req = (k) => ({ get: (name) => (name.toLowerCase() === 'authorization' ? `Bearer ${k}` : undefined) });
  assert.ok(agents.agentFor(req(key)));
  const listed = agents.listAgents().find((a) => a.label === 'Script');
  assert.ok(listed.expires > Date.now() + 170 * 24 * 60 * 60 * 1000);

  const removed = await agents.removeAll();
  assert.ok(removed >= 1);
  assert.equal(agents.agentFor(req(key)), null);
  assert.equal(agents.listAgents().length, 0);
});

test('nightly copies: unchanged files are stored once, and old copies thin out', async () => {
  await vault.createNote({ title: 'Kept safe', content: 'In the copy.' });
  const first = await snapshots.makeCopy({ zone: 'UTC' });
  assert.ok(first.files > 0);
  const dir = path.join(DATA, 'copies', first.name);
  assert.ok(fs.existsSync(path.join(dir, 'vault', 'Inbox', 'Kept safe.md')));
  assert.ok(fs.existsSync(path.join(dir, 'system', 'history', 'index.json')));
  assert.equal(fs.existsSync(path.join(dir, 'system', 'sessions.json')), false);

  // Make "yesterday's" copy out of today's, then today's again: unchanged files are links to yesterday's.
  const yesterday = new Date(Date.parse(`${first.name}T12:00:00Z`) - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  fs.renameSync(dir, path.join(DATA, 'copies', yesterday));
  const second = await snapshots.makeCopy({ zone: 'UTC' });
  assert.equal(second.fresh < second.bytes, true);
  const a = fs.statSync(path.join(DATA, 'copies', yesterday, 'vault', 'Inbox', 'Kept safe.md'));
  const b = fs.statSync(path.join(DATA, 'copies', second.name, 'vault', 'Inbox', 'Kept safe.md'));
  assert.equal(a.ino, b.ino);

  const status = await snapshots.status();
  assert.deepEqual(status.copies, [second.name, yesterday]);

  const names = Array.from({ length: 200 }, (_, i) => new Date(Date.UTC(2026, 11, 11) - i * 24 * 60 * 60 * 1000).toISOString().slice(0, 10));
  const keep = snapshots.toKeep(names, '2026-12-11');
  assert.ok(keep.has('2026-12-11') && keep.has('2026-11-28')); // every day for two weeks
  assert.ok(keep.size < 40);
  assert.equal(keep.has(names[199]), false); // older than half a year
});

test('a connector (Claude, ChatGPT) gets a key for a day, and its refresh token brings a new one', async () => {
  const crypto = await import('node:crypto');
  const req = (k) => ({ get: (name) => (name.toLowerCase() === 'authorization' ? `Bearer ${k}` : undefined) });
  const client = await agents.registerClient({ client_name: 'Claude', redirect_uris: ['https://claude.ai/api/mcp/auth_callback'], grant_types: ['authorization_code', 'refresh_token'] });
  const verifier = crypto.randomBytes(40).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const started = await agents.startAuthorization({ client_id: client.client_id, redirect_uri: 'https://claude.ai/api/mcp/auth_callback', response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', state: 'x' });
  const request = new URL(started.redirect, 'http://x').searchParams.get('r');
  const { redirect } = await agents.decide(request, true, false);
  const code = new URL(redirect).searchParams.get('code');
  const first = await agents.exchange({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: client.client_id, redirect_uri: 'https://claude.ai/api/mcp/auth_callback' });
  assert.equal(first.expires_in, 86400);
  assert.ok(agents.agentFor(req(first.access_token)));

  // A day later the key stops working...
  const file = path.join(DATA, 'data', 'system', 'agents.json');
  const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
  stored.agents.find((a) => a.via === 'connector').accessUntil = Date.now() - 1000;
  fs.writeFileSync(file, JSON.stringify(stored));
  assert.equal(agents.agentFor(req(first.access_token)), null);

  // ...and the app trades its refresh token for a new one, without asking the owner.
  const second = await agents.exchange({ grant_type: 'refresh_token', refresh_token: first.refresh_token, client_id: client.client_id });
  assert.ok(agents.agentFor(req(second.access_token)));
  await assert.rejects(agents.exchange({ grant_type: 'refresh_token', refresh_token: first.refresh_token, client_id: client.client_id })); // a refresh token works once

  // Connected before keys expired: at start such a connector gets a day left, not none.
  const old = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const a of old.agents) {
    delete a.accessUntil;
    delete a.refreshUntil;
  }
  fs.writeFileSync(file, JSON.stringify(old));
  await agents.tidyKeys();
  assert.ok(agents.agentFor(req(second.access_token)));
  const until = agents.listAgents().find((a) => a.via === 'connector').expires;
  assert.ok(until > Date.now() + 80 * 24 * 60 * 60 * 1000);
});
