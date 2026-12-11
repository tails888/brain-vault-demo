// Which website a link is from, and which website a searched word names.
import assert from 'node:assert/strict';
import test from 'node:test';
import { siteForWord, siteName, siteOf, sitesIn, xPostId, youtubeId } from '../server/sites.js';

test('links are sorted under the name people use for the site', () => {
  assert.equal(siteOf('https://twitter.com/jack/status/20'), 'x');
  assert.equal(siteOf('https://x.com/jack/status/20?s=20'), 'x');
  assert.equal(siteOf('https://mobile.twitter.com/jack'), 'x');
  assert.equal(siteOf('https://youtu.be/dQw4w9WgXcQ'), 'youtube');
  assert.equal(siteOf('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), 'youtube');
  assert.equal(siteOf('https://music.youtube.com/watch?v=dQw4w9WgXcQ'), 'youtube');
  assert.equal(siteOf('https://www.instagram.com/p/abc/'), 'instagram');
  assert.equal(siteOf('https://vm.tiktok.com/ZM123/'), 'tiktok');
  assert.equal(siteOf('https://lnkd.in/abc'), 'linkedin');
  assert.equal(siteOf('https://old.reddit.com/r/x'), 'reddit');
  assert.equal(siteOf('https://someone.substack.com/p/a'), 'substack');
  assert.equal(siteOf('https://www.delfi.lv/a/1'), 'delfi.lv');
  assert.equal(siteOf('mailto:a@b.c'), null);
  assert.equal(siteOf('not a link'), null);
  assert.equal(siteName('youtube'), 'YouTube');
  assert.equal(siteName('delfi.lv'), 'delfi.lv');
});

test('a note lists every site it links to, the one it was saved from first', () => {
  assert.deepEqual(sitesIn('https://x.com/a/status/1', 'See https://youtu.be/abcdefghijk and [this](https://www.delfi.lv/a/1). Also https://twitter.com/b.'), ['x', 'youtube', 'delfi.lv']);
  assert.deepEqual(sitesIn(null, 'no links here'), []);
});

test('a searched word names a site only when the vault has links from it', () => {
  const present = new Set(['x', 'youtube', 'instagram', 'delfi.lv']);
  assert.deepEqual(siteForWord('x', present), { id: 'x', exact: true });
  assert.deepEqual(siteForWord('Twitter', present), { id: 'x', exact: true });
  assert.deepEqual(siteForWord('yt', present), { id: 'youtube', exact: true });
  assert.deepEqual(siteForWord('youtube.com', present), { id: 'youtube', exact: true });
  assert.deepEqual(siteForWord('youtu', present), { id: 'youtube', exact: false });
  assert.deepEqual(siteForWord('insta', present), { id: 'instagram', exact: true });
  assert.deepEqual(siteForWord('delfi', present), { id: 'delfi.lv', exact: false });
  assert.deepEqual(siteForWord('delfi.lv', present), { id: 'delfi.lv', exact: true });
  assert.equal(siteForWord('tiktok', present), null); // no links from there
  assert.equal(siteForWord('de', present), null); // too short to guess from
  assert.equal(siteForWord('milk', present), null);
});

test('the video and the post a link points at', () => {
  assert.equal(youtubeId('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=10'), 'dQw4w9WgXcQ');
  assert.equal(youtubeId('https://youtu.be/dQw4w9WgXcQ?si=abc'), 'dQw4w9WgXcQ');
  assert.equal(youtubeId('https://www.youtube.com/shorts/dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
  assert.equal(youtubeId('https://www.youtube.com/@channel'), null);
  assert.equal(youtubeId('https://example.com/watch?v=dQw4w9WgXcQ'), null);
  assert.equal(xPostId('https://x.com/jack/status/20?s=20'), '20');
  assert.equal(xPostId('https://twitter.com/jack'), null);
  assert.equal(xPostId('https://example.com/a/status/20'), null);
});
