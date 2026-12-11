import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

// Runs only where the language model is already on disk (MEANING_TEST_MODELS points at a folder that has it):
// the model is a 135 MB download, which a test run should not start.
const models = process.env.MEANING_TEST_MODELS;
const ready = Boolean(models && fs.existsSync(path.join(models, 'Xenova', 'paraphrase-multilingual-MiniLM-L12-v2', 'onnx')));

test('search by meaning finds notes that use other words, in Latvian and English', { skip: !ready && 'the language model is not on this machine' }, async () => {
  const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'bv-meaning-'));
  process.env.BRAIN_VAULT_DATA = DATA;
  fs.mkdirSync(path.join(DATA, 'system'), { recursive: true });
  fs.symlinkSync(models, path.join(DATA, 'system', 'models'));
  const vault = await import('../server/vault.js');
  const meaning = await import('../server/meaning.js');
  try {
    const notes = {
      'Vannasistaba': 'Jānopērk 12 kvadrātmetri pelēku flīžu un līme. Meistars nāk otrdien.',
      'Pankūkas': 'Recepte: kartupeļu pankūkas ar krējumu. Sarīvē kartupeļus, pieliec olu un miltus.',
      'Dentist': 'Call the dentist about the appointment next week. Tooth hurts on the left side.',
      'Barselona': 'Lidojums uz Barselonu piektdien 7:40. Viesnīca rezervēta, jāpaņem pases.',
      'Decembris': 'Budžets decembrim: īre 450, pārtika 300, degviela 80.',
      'Murka': 'Murka jāved pie veterināra uz poti. Jānopērk arī smiltis un barība.',
      'Madride': 'Brauciens uz Madridi pavasarī: lidmašīnas biļetes un viesnīca centrā.',
    };
    for (const [title, content] of Object.entries(notes)) await vault.createNote({ title, content });
    await meaning.catchUp();
    assert.equal(meaning.status().read, Object.keys(notes).length);

    const top = async (q) => (await meaning.search(q))[0]?.path;
    assert.equal(await top('remonts'), 'Inbox/Vannasistaba.md');
    assert.equal(await top('ko gatavot vakariņās'), 'Inbox/Pankūkas.md');
    assert.equal(await top('zobārsts'), 'Inbox/Dentist.md');
    assert.equal(await top('mājdzīvnieki'), 'Inbox/Murka.md');
    assert.equal(await top('cik tērēju mēnesī'), 'Inbox/Decembris.md');
    assert.deepEqual(await meaning.search('asdfgh qwerty zxcvb'), []);

    // The two trips are alike; the recipe is not like either.
    const alike = (await meaning.similar('Inbox/Barselona.md')).map((s) => s.path);
    assert.equal(alike[0], 'Inbox/Madride.md');
    assert.ok(!alike.includes('Inbox/Pankūkas.md'));

    // A note that is deleted is forgotten.
    await vault.deleteNote('Inbox/Murka.md');
    await meaning.catchUp();
    assert.ok(!(await meaning.search('kaķis veterinārs')).some((s) => s.path === 'Inbox/Murka.md'));
  } finally {
    meaning.stop();
    fs.rmSync(DATA, { recursive: true, force: true });
  }
});
