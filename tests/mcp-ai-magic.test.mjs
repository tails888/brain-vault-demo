import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

// Point Brain Vault at a fresh temporary folder BEFORE loading any server module.
const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'bv-mcp-test-'));
process.env.BRAIN_VAULT_DATA = tmpDir;

const vault = await import('../server/vault.js');
const filetext = await import('../server/filetext.js');
const agentFiles = await import('../server/agentfiles.js');
const shares = await import('../server/shares.js');
const mcp = await import('../server/mcp.js');
const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');

vault.setFileTextSource(filetext.textFor);

async function connectClient(write) {
  const server = mcp.createMcpServer({ id: 'test-agent', label: 'Test', write }, '0.12.0', 'https://vault.test');
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

test('MCP read-only vs read-write tools & prompts are exposed properly', async () => {
  const ro = await connectClient(false);
  try {
    const { tools } = await ro.client.listTools();
    const names = tools.map((t) => t.name);
    assert.ok(names.includes('get_vault_catalog'));
    assert.ok(names.includes('smart_search'));
    assert.ok(!names.includes('rename_note'), 'read-only agent must not see rename_note');
    assert.ok(!names.includes('move_note'), 'read-only agent must not see move_note');
    assert.ok(!names.includes('save_file_text'), 'read-only agent must not see save_file_text');

    const { prompts } = await ro.client.listPrompts();
    const promptNames = prompts.map((p) => p.name);
    assert.deepEqual(promptNames.sort(), ['ask_vault', 'process_voice_notes', 'triage_inbox']);

    const p = await ro.client.getPrompt({ name: 'ask_vault', arguments: { question: 'Ko es plānoju par remontu?' } });
    assert.ok(p.messages[0].content.text.includes('get_vault_catalog'));
  } finally {
    await ro.close();
  }
});

test('MCP AI Magic workflows: catalog, smart_search, rename/move (keeping shares), and LV voice save_file_text', async () => {
  // Seed notes and a voice file with Latvian characters in its name.
  const audioRel = 'attachments/2026-12/20261210-rīts.m4a';
  const audioAbs = path.join(tmpDir, 'vault', audioRel);
  await fsp.mkdir(path.dirname(audioAbs), { recursive: true });
  await fsp.writeFile(audioAbs, Buffer.from('fake-audio-bytes'));

  const n1 = await vault.createNote({
    title: 'Note 2026-12-10 10.00',
    content: 'Jāpasūta virtuves flīzes un baltā krāsa līdz piektdienai.\n\nSkatīt [[Dzīvoklis]].',
    tags: ['maja'],
  });
  await vault.createNote({
    title: 'Dzīvoklis',
    content: 'Piezīme ar saiti uz [[Note 2026-12-10 10.00]].',
    folder: 'Home',
  });
  const voiceNote = await vault.createNote({
    title: 'Voice note 2026-12-10 11.00',
    content: '',
    attachments: [audioRel],
  });
  const shareToken = await shares.create(n1.path);

  const rw = await connectClient(true);
  try {
    // 1. Semantic catalog + multi-concept smart_search
    const catRes = await rw.client.callTool({ name: 'get_vault_catalog', arguments: {} });
    const catalog = JSON.parse(catRes.content[0].text);
    assert.equal(catalog.total, 3);
    assert.ok(catalog.notes.some((n) => n.path === n1.path && n.excerpt.includes('flīzes')));

    const searchRes = await rw.client.callTool({
      name: 'smart_search',
      arguments: { queries: ['remonts', 'flizes', 'krasa'] },
    });
    const found = JSON.parse(searchRes.content[0].text);
    assert.equal(found.count, 1);
    assert.equal(found.results[0].path, n1.path);
    assert.ok(found.results[0].matchedQueries.includes('flizes'));
    assert.ok(found.results[0].matchedQueries.includes('krasa'));

    // 2. AI Inbox triage: rename_note + move_note + set_note_pinned
    const renRes = await rw.client.callTool({
      name: 'rename_note',
      arguments: { path: n1.path, new_title: 'Virtuves remonts' },
    });
    const renamed = JSON.parse(renRes.content[0].text);
    assert.equal(renamed.path, 'Inbox/Virtuves remonts.md');

    const movRes = await rw.client.callTool({
      name: 'move_note',
      arguments: { path: renamed.path, folder: 'Home' },
    });
    const moved = JSON.parse(movRes.content[0].text);
    assert.equal(moved.path, 'Home/Virtuves remonts.md');
    assert.equal(shares.pathFor(shareToken), 'Home/Virtuves remonts.md', 'share link must follow rename & move');

    const backlinkNote = await vault.getNote('Home/Dzīvoklis.md');
    assert.ok(backlinkNote.content.includes('[[Virtuves remonts]]'), 'wikilink must be rewritten on rename');

    const pinRes = await rw.client.callTool({
      name: 'set_note_pinned',
      arguments: { path: moved.path, pinned: true },
    });
    assert.equal(JSON.parse(pinRes.content[0].text).pinned, true);

    // 3. Voice 2.0: list_files (untranscribed) -> save_file_text (even with URL-encoded LV path!) -> searchable!
    const listBefore = JSON.parse((await rw.client.callTool({ name: 'list_files', arguments: { kind: 'audio', speech_state: 'untranscribed' } })).content[0].text);
    assert.equal(listBefore.total, 1);
    assert.equal(listBefore.files[0].path, audioRel);

    const encodedAudioPath = audioRel.split('/').map(encodeURIComponent).join('/');
    const saveRes = await rw.client.callTool({
      name: 'save_file_text',
      arguments: { path: encodedAudioPath, text: 'Rīt pulksten desmitos jāpiezvana santehniķim.', language: 'lv' },
    });
    const savedText = JSON.parse(saveRes.content[0].text);
    assert.equal(savedText.saved, true);
    assert.equal(savedText.path, audioRel);
    assert.equal(filetext.stateFor(audioRel).state, 'text');
    assert.equal(agentFiles.filePath(encodedAudioPath), audioRel);

    // Confirm voice transcript is now searchable in Brain Vault
    const voiceHits = await vault.search('santehnikim');
    assert.equal(voiceHits.length, 1);
    assert.equal(voiceHits[0].path, voiceNote.path);
    assert.ok(voiceHits[0].snippet.startsWith('In a voice note:'));

    const listAfter = JSON.parse((await rw.client.callTool({ name: 'list_files', arguments: { kind: 'audio', speech_state: 'transcribed' } })).content[0].text);
    assert.equal(listAfter.total, 1);
    assert.ok(listAfter.files[0].textPreview.includes('santehniķim'));
  } finally {
    await rw.close();
  }
});

test.after(async () => {
  await fsp.rm(tmpDir, { recursive: true, force: true });
});
