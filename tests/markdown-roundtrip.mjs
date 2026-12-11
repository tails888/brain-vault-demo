// What the editor does to a note when it is opened and changed: the note is read into the editor's
// document and written back as Markdown. Nothing a note holds may be lost or damaged on the way.
// Run with: node --test tests/markdown-roundtrip.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { readMarkdown, tidyMarkdown, writeMarkdown } from '../web/src/editor/markdown.ts';

const roundTrip = (md) => writeMarkdown(readMarkdown(md));

/** Written back exactly as it was. */
const UNCHANGED = {
  'headings, marks, tags': '# Heading one\n\nBuy milk and call Jānis #shopping and **bold** and *italic* and `code`.\n\n#idea at line start.',
  'every heading size': '#### Small heading\n\n##### Smaller\n\n###### Smallest',
  'tasks and lists': '- [ ] milk\n- [x] bread\n  - [ ] nested task\n\n- plain bullet\n- another\n\n1. one\n2. two',
  'nested lists': '- a\n  - b\n    - c\n- d\n\n1. one\n   - sub\n2. two',
  'links to notes': 'See [[Big ideas]] and [[Project plan|the plan]] today.',
  'files in a note': '![](attachments/2026-12/20261209-photo.png)\n\n![report.pdf](attachments/2026-12/report.pdf)\n\nText before ![](attachments/a.m4a) text after',
  'quote, code, rule': '> a quote\n\n```js\nconst x = [[1]];\n```\n\n---',
  'underscores, stars, brackets': 'snake_case_word and 2 * 3 * 4 and [brackets] and under_score and a_b_c',
  'more plain signs': 'price ~5 EUR, 100% sure, C:\\Users\\x, a | b, back`tick, #1 item, 1. not list? +plus -minus',
  'less than, more than, and': '5 < 6 > 4 and Tom & Jerry and a*b*c and file_name.txt',
  'a web address on its own': 'https://example.com/a_b_c?x=1&y=2',
  'a named link': 'a [link](https://example.com/a_b) here',
  'a task with brackets and a reminder': '- [ ] call *Jānis* about [the plan] ⏰ 2026-12-10 09:00',
  footnotes: 'Claim[^1].\n\n[^1]: The source.',
  formulas: '$a_1 * b_2$ and $$x^2$$',
  'HTML block': '<details><summary>More</summary>\n\nhidden\n\n</details>',
  'HTML in a line': 'a <kbd>Ctrl</kbd> b <br> c <u>under</u>',
  'HTML comment': 'text\n\n<!-- a comment -->\n\nmore',
  'code block keeps its spaces and blank lines': '```\nline 1\n\n\n\nline 5   \n\tindented &nbsp;\n```',
  'strike-through': '~~gone~~ and ==mark==',
  'a picture with a title': '![alt text](attachments/2026-12/a_b.png "Title")',
  'a new line inside a paragraph': 'line one  \nline two',
  'really escaped signs stay text': 'not \\*\\*bold\\*\\* here',
};

for (const [name, md] of Object.entries(UNCHANGED)) {
  test(`unchanged: ${name}`, () => assert.equal(roundTrip(md), md));
}

/** Written back in the editor's own style, which reads as the same thing. */
const TIDIED = {
  table: [
    'Before\n\n| Name | Price |\n| --- | --- |\n| Milk | 1.20 |\n| Bread | 0.90 |\n\nAfter',
    'Before\n\n| Name  | Price |\n| ----- | ----- |\n| Milk  | 1.20  |\n| Bread | 0.90  |\n\nAfter',
  ],
  'table with aligned columns': ['| Left | Center | Right |\n|:-----|:------:|------:|\n| a | b | c |', '| Left | Center | Right |\n| :---- | :------: | -----: |\n| a    | b      | c     |'],
  'italic with underscores': ['_not plain_ and **bold _nested_ bold**', '*not plain* and **bold *nested* bold**'],
  'address in angle brackets': ['<https://x.y/z_w>', 'https://x.y/z_w'],
  'a link written with a reference': ['[text][ref]\n\n[ref]: https://example.com', '[text](https://example.com)'],
  'new line written with a backslash': ['line one\\\nline two', 'line one  \nline two'],
};

for (const [name, [md, expected]] of Object.entries(TIDIED)) {
  test(`tidied: ${name}`, () => assert.equal(roundTrip(md), expected));
}

test('a table keeps every cell, with marks, note links and | inside', () => {
  const md = '| Task | Note |\n| --- | --- |\n| **bold** and `code` | [[Big ideas]] and [link](https://a.b/c_d) |\n| a \\| b | #tag snake_case |';
  const out = roundTrip(md);
  for (const piece of ['**bold** and `code`', '[[Big ideas]] and [link](https://a.b/c_d)', 'a \\| b', '#tag snake_case']) assert.ok(out.includes(piece), `missing: ${piece}\n${out}`);
  assert.equal(out.split('\n').length, 4);
});

test('a table survives an edit elsewhere in the note', () => {
  const doc = readMarkdown('First line\n\n| A | B |\n| --- | --- |\n| 1 | 2 |');
  doc.content[0].content[0].text = 'First line, changed';
  const out = writeMarkdown(doc);
  assert.match(out, /^First line, changed\n\n\| A {3}\| B {3}\|\n\| --- \| --- \|\n\| 1 {3}\| 2 {3}\|$/);
});

test('signs that would change the meaning keep their backslash', () => {
  // Typed as plain text in the editor: stars around a word, something that looks like HTML, a written-out &amp;.
  const text = 'not *italic* and <b>not bold</b> and AT&amp;T and snake_case';
  const out = writeMarkdown({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });
  const back = readMarkdown(out).content[0].content;
  assert.equal(back.map((n) => n.text).join(''), text);
  assert.ok(back.every((n) => !n.marks), 'plain text must stay plain');
  assert.ok(out.includes('\\*italic\\*'), out);
  assert.ok(out.includes('snake_case'), out);
});

test('plain text typed in the editor is saved without extra signs', () => {
  const text = 'my_file_name.txt costs 5 < 6 [roughly] & more';
  const out = writeMarkdown({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });
  assert.equal(out, text);
});

test('everything is stable: a second pass changes nothing', () => {
  for (const md of [...Object.values(UNCHANGED), ...Object.values(TIDIED).map(([md]) => md)]) {
    const once = roundTrip(md);
    assert.equal(roundTrip(once), once, md);
  }
});

test('a long note with everything in it reads back as the same document', () => {
  const md = Object.values(UNCHANGED).join('\n\n');
  const out = roundTrip(md);
  assert.equal(out, md);
});

test('an empty note opens as one empty line', () => {
  assert.deepEqual(readMarkdown(''), { type: 'doc', content: [{ type: 'paragraph' }] });
  assert.equal(writeMarkdown(readMarkdown('')), '');
});

test('tidyMarkdown leaves code blocks alone and cleans the text around them', () => {
  assert.equal(tidyMarkdown('text   \n\n\n\n```\na   \n\n\n\nb\n```\n\n\n\nend  '), 'text\n\n```\na   \n\n\n\nb\n```\n\nend');
});

test('any plain text typed in the editor reads back as the same plain text', () => {
  // Made-up lines full of the signs Markdown gives a meaning to. The same lines on every run.
  // (Web addresses are left out: the editor marks them as links itself, which 'a web address on its own' covers.)
  let seed = 20261210;
  const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const signs = ['_', '*', '**', '[', ']', '~', '~~', '`', '\\', '<', '>', '&', '#', '!', '(', ')', '-', '+', '1.', ':', '|', '$', '=', '<br>', '&amp;', '[x](y)', '[[n]]'];
  const words = ['a', 'bc', 'Jānis', 'note', '5', 'x_y', 'B'];
  for (let n = 0; n < 400; n++) {
    const pieces = [];
    const length = 2 + Math.floor(next() * 9);
    for (let i = 0; i < length; i++) {
      pieces.push(next() < 0.5 ? signs[Math.floor(next() * signs.length)] : words[Math.floor(next() * words.length)]);
      if (next() < 0.45) pieces.push(' ');
    }
    // Starts with a word: a line that begins like a list or a heading is the editor's own business.
    const text = `Word ${pieces.join('')}`.replace(/\s+/g, ' ').trim();
    const out = writeMarkdown({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });
    const back = readMarkdown(out);
    const flat = (node) => (node.type === 'text' ? node.text : node.type === 'wikiLink' ? `[[${node.attrs.target}]]` : (node.content || []).map(flat).join(''));
    assert.equal(back.content.length, 1, `"${text}" became ${back.content.length} blocks: ${out}`);
    assert.equal(back.content[0].type, 'paragraph', `"${text}" became a ${back.content[0].type}: ${out}`);
    assert.equal(flat(back), text, `saved as: ${out}`);
    const marks = (node) => (node.marks || []).filter((m) => m.type !== 'link').length + (node.content || []).reduce((sum, child) => sum + marks(child), 0);
    assert.equal(marks(back), 0, `"${text}" gained formatting: ${out}`);
    assert.equal(writeMarkdown(back), out, `not stable: ${text}`);
  }
});
