import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

// A throwaway vault: set before the server's files are loaded.
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'bv-history-'));
process.env.BRAIN_VAULT_DATA = DATA;
const vault = await import('../server/vault.js');
const history = await import('../server/history.js');

test.after(() => fs.rmSync(DATA, { recursive: true, force: true }));

test('the text before a change is kept and can be put back', async () => {
  const note = await vault.createNote({ title: 'Plan', content: 'First draft.' });
  await vault.saveNote(note.path, { content: 'Second draft.' });
  const versions = await vault.listVersions(note.path);
  assert.equal(versions.length, 1);
  assert.equal(versions[0].by, null);
  assert.equal((await vault.getVersion(note.path, versions[0].id)).content.trim(), 'First draft.');

  await vault.restoreVersion(note.path, versions[0].id);
  assert.equal((await vault.getNote(note.path)).content.trim(), 'First draft.');
  // Putting a version back is itself undoable: what it replaced was kept.
  const after = await vault.listVersions(note.path);
  assert.ok(after.some((v) => v.id !== versions[0].id));
});

test('while the owner types, versions are not kept on every save', async () => {
  const note = await vault.createNote({ title: 'Typing', content: 'a' });
  for (const text of ['ab', 'abc', 'abcd', 'abcde']) await vault.saveNote(note.path, { content: text });
  assert.equal((await vault.listVersions(note.path)).length, 1);
});

test('a change by an AI agent is pointed out, and undo puts back the text from before all of its changes', async () => {
  const note = await vault.createNote({ title: 'Recipe', content: 'Two eggs.' });
  await history.as('Claude', async () => {
    await vault.saveNote(note.path, { content: 'Three eggs.' });
    await vault.editNote(note.path, ({ body }) => ({ body: `${body}\nAnd salt.` }));
  });
  const full = await vault.getNote(note.path);
  assert.equal(full.changedBy.by, 'Claude');
  assert.match(full.content, /Three eggs\.\s+And salt\./);
  assert.equal((await vault.getVersion(note.path, full.changedBy.version)).content.trim(), 'Two eggs.');

  await vault.restoreVersion(note.path, full.changedBy.version);
  const undone = await vault.getNote(note.path);
  assert.equal(undone.content.trim(), 'Two eggs.');
  assert.equal(undone.changedBy, undefined);
  // What the agent wrote is still in the history.
  const texts = await Promise.all((await vault.listVersions(note.path)).map((v) => vault.getVersion(note.path, v.id)));
  assert.ok(texts.some((v) => /Three eggs\.\s+And salt\./.test(v.content)));
});

test('the owner editing after an agent answers its change, and that edit keeps the agent\'s text', async () => {
  const note = await vault.createNote({ title: 'List', content: 'Milk.' });
  await history.as('Claude', () => vault.saveNote(note.path, { content: 'Milk. Bread.' }));
  await vault.saveNote(note.path, { content: 'Milk. Bread. Tea.' });
  assert.equal((await vault.getNote(note.path)).changedBy, undefined);
  const versions = await vault.listVersions(note.path);
  assert.deepEqual(versions.map((v) => v.by), [null, 'Claude']);
});

test('history follows a note when it is renamed, and pinning keeps no version', async () => {
  const note = await vault.createNote({ title: 'Old name', content: 'One.' });
  await vault.saveNote(note.path, { content: 'Two.' });
  await vault.setPinned(note.path, true);
  const renamed = await vault.renameNote(note.path, 'New name');
  const versions = await vault.listVersions(renamed.path);
  assert.equal(versions.length, 1);
  assert.equal((await vault.getVersion(renamed.path, versions[0].id)).content.trim(), 'One.');
});

test('a version id that is not one is refused', async () => {
  const note = await vault.createNote({ title: 'Safe', content: 'x' });
  await vault.saveNote(note.path, { content: 'y' });
  await assert.rejects(() => vault.getVersion(note.path, '../../index'), /no longer kept/);
});
