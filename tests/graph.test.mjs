import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'bv-graph-'));
process.env.BRAIN_VAULT_DATA = DATA;
process.env.MEANING = 'off';
const vault = await import('../server/vault.js');
const meaning = await import('../server/meaning.js');

/** A row of numbers pointing mostly one way, with a little of another, scaled to length 1. */
const vec = (...parts) => {
  const v = new Float32Array(8);
  parts.forEach(([i, x]) => (v[i] = x));
  const l = Math.hypot(...v);
  return v.map((x) => x / l);
};

test('alike pairs keep each note to its closest few and list each pair once', () => {
  const index = new Map([
    ['a.md', { vectors: [vec([0, 1])] }],
    ['b.md', { vectors: [vec([0, 1], [1, 0.2])] }],
    ['c.md', { vectors: [vec([0, 1], [2, 0.3])] }],
    ['d.md', { vectors: [vec([0, 1], [3, 0.4])] }],
    ['e.md', { vectors: [vec([0, 1], [4, 0.5])] }],
    ['far.md', { vectors: [vec([7, 1])] }],
    ['empty.md', { vectors: [] }],
  ]);
  const pairs = meaning.alikePairs(index, { perNote: 2 });
  const keys = pairs.map((p) => `${p.source}|${p.target}`);
  assert.equal(new Set(keys).size, keys.length, 'no pair twice');
  for (const p of pairs) assert.ok(p.source < p.target);
  assert.ok(!keys.some((k) => k.includes('far.md') || k.includes('empty.md')), 'nothing joins a note about something else');
  // a.md is closest to b.md and c.md.
  assert.ok(keys.includes('a.md|b.md'));
  assert.ok(keys.includes('a.md|c.md'));
  for (const p of pairs) assert.ok(p.score >= 0.5 && p.score <= 1);
});

test('the graph names each note\'s folder and gives a short excerpt', async () => {
  await vault.createNote({ title: 'Plans', content: 'See [[Trips]] for where we go. '.repeat(20), folder: 'Projects/Home' });
  await vault.createNote({ title: 'Trips', content: 'Barcelona in spring.' });
  const g = await vault.graph();
  const plans = g.nodes.find((n) => n.title === 'Plans');
  const trips = g.nodes.find((n) => n.title === 'Trips');
  assert.equal(plans.folder, 'Projects/Home');
  assert.equal(trips.folder, 'Inbox');
  assert.ok(plans.excerpt.length > 0 && plans.excerpt.length <= 160);
  assert.equal(g.edges.length, 1);
  assert.equal(plans.links, 1);
  assert.deepEqual(await meaning.graphPairs(), []);
});
