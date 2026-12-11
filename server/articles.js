import path from 'node:path';
import { Readable } from 'node:stream';
import { configFile } from './auth.js';
import { decodeText, fetchPublic } from './net.js';
import { xPostId, youtubeId } from './sites.js';
import * as uploads from './uploads.js';
import { HttpError, safeTitle } from './util.js';
import * as filetext from './filetext.js';
import * as thumbs from './thumbs.js';
import * as vault from './vault.js';

/**
 * Keeping the words of a web article inside the note that links to it, so
 * the note is still worth something when the page changes or disappears.
 */

const MAX_PAGE = 6 * 1024 * 1024;
const MAX_IMAGE = 8 * 1024 * 1024;
const MAX_IMAGES = 15;
const MAX_IMAGES_TOTAL = 30 * 1024 * 1024;
const MAX_MARKDOWN = 400_000;
const IMAGE_TYPES = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/gif': '.gif', 'image/webp': '.webp', 'image/avif': '.avif' };

/** Whether links saved to the vault get their article fetched by themselves. On unless switched off. */
export function autoEnabled() {
  return configFile.read().articles?.auto !== false;
}

export async function setAuto(on) {
  await configFile.update((config) => {
    config.articles = { ...(config.articles || {}), auto: Boolean(on) };
  });
  return { auto: autoEnabled() };
}

let tools = null;
/** The parsing libraries are loaded on first use: most requests never need them. */
async function loadTools() {
  if (!tools) {
    tools = Promise.all([import('@mozilla/readability'), import('linkedom'), import('turndown')]).then(([readability, linkedom, turndown]) => ({
      Readability: readability.Readability,
      parseHTML: linkedom.parseHTML,
      Turndown: turndown.default,
    }));
    tools.catch(() => (tools = null));
  }
  return tools;
}

const absolute = (value, base) => {
  try {
    const url = new URL(value, base);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : null;
  } catch {
    return null;
  }
};

/** Best address for a picture, including the ones pages only fill in while you scroll. */
function imageAddress(img, base) {
  const fromSet = (value) =>
    String(value || '')
      .split(',')
      .map((part) => part.trim().split(/\s+/)[0])
      .filter(Boolean)
      .pop();
  const candidates = [img.getAttribute('src'), img.getAttribute('data-src'), img.getAttribute('data-original'), fromSet(img.getAttribute('srcset')), fromSet(img.getAttribute('data-srcset'))];
  for (const candidate of candidates) {
    if (!candidate || candidate.startsWith('data:')) continue;
    const url = absolute(candidate, base);
    if (url) return url;
  }
  return null;
}

async function keepImage(url) {
  const got = await fetchPublic(url, { accept: 'image/avif,image/webp,image/*,*/*;q=0.5', maxBytes: MAX_IMAGE, timeoutMs: 15_000 });
  const type = String(got.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  const ext = IMAGE_TYPES[type];
  if (!ext || got.body.length < 2500) return null; // not a picture, or a tracking dot
  let name = 'picture';
  try {
    name = path.basename(new URL(got.url).pathname).replace(/\.[a-z0-9]+$/i, '') || 'picture';
  } catch {
    name = 'picture';
  }
  return uploads.saveStream(Readable.from([got.body]), `${name}${ext}`, type);
}

/**
 * Fetch a page and pull out the article. Returns { title, byline, site,
 * markdown, images } or throws HttpError(422) saying why there is nothing.
 */
export async function extract(link) {
  const page = await fetchPublic(link, { accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5', maxBytes: MAX_PAGE });
  const type = String(page.headers['content-type'] || '').toLowerCase();
  if (type && !/html|xml/.test(type)) throw new HttpError(422, 'That link is a file, not a web page with an article.');

  const { Readability, parseHTML, Turndown } = await loadTools();
  const { document } = parseHTML(decodeText(page.body, type));
  const article = new Readability(document, { charThreshold: 300 }).parse();
  const words = String(article?.textContent || '').trim();
  if (!article?.content || words.length < 350) throw new HttpError(422, 'No article text was found on that page.');

  // Work on the cleaned-up article only.
  const { document: doc } = parseHTML(`<!doctype html><html><body><div id="bv-article">${article.content}</div></body></html>`);
  const root = doc.getElementById('bv-article');
  for (const el of root.querySelectorAll('script, style, noscript, iframe, form, button, svg, source, video, audio, canvas')) el.remove();
  for (const a of root.querySelectorAll('a[href]')) {
    const url = absolute(a.getAttribute('href'), page.url);
    if (url) a.setAttribute('href', url);
    else a.removeAttribute('href');
  }

  const saved = [];
  let total = 0;
  const seen = new Map();
  for (const img of root.querySelectorAll('img')) {
    const url = imageAddress(img, page.url);
    if (!url) {
      img.remove();
      continue;
    }
    let local = seen.get(url);
    if (local === undefined && saved.length < MAX_IMAGES && total < MAX_IMAGES_TOTAL) {
      try {
        const file = await keepImage(url);
        local = file ? file.path : null;
        if (file) {
          saved.push(file.path);
          total += file.size;
        }
      } catch {
        local = null;
      }
      seen.set(url, local);
    }
    if (local) img.setAttribute('src', local.split('/').map(encodeURIComponent).join('/'));
    else img.remove(); // a picture that could not be kept would only be a broken box later
    img.removeAttribute('srcset');
  }

  const turndown = new Turndown({ headingStyle: 'atx', bulletListMarker: '-', codeBlockStyle: 'fenced', emDelimiter: '*', hr: '---' });
  let markdown = turndown.turndown(root.innerHTML).replace(/\n{3,}/g, '\n\n').trim();
  if (markdown.length > MAX_MARKDOWN) markdown = `${markdown.slice(0, MAX_MARKDOWN)}\n\n*(The rest of this long page was left out.)*`;

  let site = String(article.siteName || '').trim();
  if (!site) site = new URL(page.url).hostname.replace(/^www\./, '');
  return {
    url: page.url,
    title: String(article.title || '').replace(/\s+/g, ' ').trim(),
    byline: String(article.byline || '').replace(/\s+/g, ' ').trim().slice(0, 120),
    site: site.slice(0, 80),
    markdown,
    images: saved,
  };
}

const AUTO_TITLE = /^(Note|Photo|File) \d{4}-\d{2}-\d{2} \d{2}\.\d{2}( \d+)?$/;

const plain = (text) =>
  String(text || '')
    .replace(/&#(\d{1,7});/g, (all, n) => String.fromCodePoint(Number(n) || 32))
    .replace(/&#x([0-9a-f]{1,6});/gi, (all, n) => String.fromCodePoint(parseInt(n, 16) || 32))
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();

/** What a link is called when its page holds no article: a video's title, a post's first words, the page's own title. */
async function nameOf(link) {
  const json = async (url) => JSON.parse((await fetchPublic(url, { accept: 'application/json', maxBytes: 1024 * 1024, timeoutMs: 10_000 })).body.toString('utf8'));
  if (youtubeId(link)) {
    const video = await json(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(link)}`);
    return plain(video?.title);
  }
  const post = xPostId(link);
  if (post) {
    const token = ((Number(post) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, '');
    const data = await json(`https://cdn.syndication.twimg.com/tweet-result?id=${post}&token=${token}`);
    const words = plain(data?.text).replace(/https?:\/\/\S+/g, '').trim();
    const who = plain(data?.user?.name);
    return [who, words].filter(Boolean).join(': ');
  }
  const page = await fetchPublic(link, { accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5', maxBytes: MAX_PAGE, timeoutMs: 12_000 });
  const type = String(page.headers['content-type'] || '').toLowerCase();
  if (type && !/html|xml/.test(type)) return '';
  const head = decodeText(page.body, type).slice(0, 400_000);
  const shared = /<meta\b[^>]*(?:property|name)\s*=\s*["']og:title["'][^>]*>/i.exec(head)?.[0];
  const title = (shared && /\scontent\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(shared)?.slice(1).find(Boolean)) || /<title[^>]*>([^<]{1,300})<\/title>/i.exec(head)?.[1];
  return plain(title);
}
const working = new Map();

/**
 * Fetch the article a note links to and add its text to the note.
 * Resolves to { note, saved: true } or { note, saved: false, reason }.
 */
export function saveFor(rel) {
  if (working.has(rel)) return working.get(rel);
  const job = run(rel).finally(() => working.delete(rel));
  working.set(rel, job);
  return job;
}

async function run(rel) {
  const before = await vault.getNote(rel);
  const link = before.source && /^https?:\/\//i.test(before.source) ? before.source : null;
  if (!link) throw new HttpError(422, 'This note has no web link to fetch.');

  let found;
  try {
    found = await extract(link);
  } catch (err) {
    const reason = err instanceof HttpError ? err.message : 'That page could not be read.';
    // Remember that there is nothing to fetch, so it is not tried again on its own. A copy saved earlier stays as it is.
    let note = await vault.editNote(rel, ({ data }) => ({ data: { ...data, article: data.article === 'saved' ? 'saved' : 'none' } }), { keepTime: true }).catch(() => before);
    // A video or a post has no article, but it has a name: better in a list than "Note 2026-12-10 16.37".
    if (AUTO_TITLE.test(note.title)) {
      const better = safeTitle(await nameOf(link).catch(() => ''), 70);
      if (better && !AUTO_TITLE.test(better)) note = await vault.renameNote(note.path, better).catch(() => note);
    }
    return { note, saved: false, reason };
  }

  const credit = [found.byline && !/^https?:/i.test(found.byline) ? `By ${found.byline.replace(/^by\s+/i, '')}` : '', found.site].filter(Boolean).join(', ');
  const block = [`## ${found.title || 'Article'}`, credit ? `*${credit}*` : '', found.markdown].filter(Boolean).join('\n\n');
  let replaced = '';
  let note = await vault.editNote(rel, ({ data, body }) => {
    // Fetching again replaces the copy made last time; anything written above it stays.
    const kept = (data.article === 'saved' ? body.split(/\n---\n+## [^\n]*\n[\s\S]*$/)[0] : body).trim();
    replaced = body.slice(kept.length);
    return { data: { ...data, article: 'saved' }, body: `${kept}\n\n---\n\n${block}\n` };
  });

  // The pictures of the copy that was replaced are no longer shown anywhere: remove them.
  const stale = vault.filesIn(replaced).filter((file) => !block.includes(file));
  if (stale.length) {
    const removed = await vault.dropUnusedFiles(stale).catch(() => []);
    thumbs.forget(removed);
    await filetext.forget(removed).catch(() => {});
  }

  // A link saved on its own got a placeholder name: give it the article's.
  const better = safeTitle(found.title, 70);
  if (better && AUTO_TITLE.test(note.title)) note = await vault.renameNote(note.path, better).catch(() => note);
  return { note, saved: true, images: found.images.length };
}

/* ---------- names for links saved before links got names ---------- */

/**
 * Once: saved links that still carry a placeholder name ("Note 2026-12-10 16.37") are named after their
 * video, post or page. Only the name changes; a link whose page gives no name keeps the one it has.
 */
export async function nameOldLinks() {
  if (configFile.read().articles?.oldLinksNamed) return null;
  const waiting = (await vault.everyNote()).filter((n) => /^Note \d{4}-/.test(n.title) && AUTO_TITLE.test(n.title) && n.source && /^https?:\/\//i.test(n.source)).slice(0, 400);
  let named = 0;
  let unreachable = 0;
  for (const note of waiting) {
    let name = '';
    try {
      name = await nameOf(note.source);
    } catch {
      unreachable += 1;
    }
    const better = safeTitle(name, 70);
    if (better && !AUTO_TITLE.test(better)) {
      await vault
        .renameNote(note.path, better)
        .then(() => (named += 1))
        .catch(() => {});
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  // With no way out to the web at all, nothing was learned: try again the next time the app starts.
  if (waiting.length > 0 && unreachable === waiting.length) return { waiting: waiting.length, named, again: true };
  await configFile.update((config) => {
    config.articles = { ...(config.articles || {}), oldLinksNamed: true };
  });
  return { waiting: waiting.length, named, again: false };
}

/* ---------- fetching by itself after a link is saved ---------- */

const queue = [];
let draining = false;

/** Fetch in the background, one page at a time. Never throws. */
export function queueFor(rel, done = () => {}) {
  queue.push({ rel, done });
  if (draining) return;
  draining = true;
  (async () => {
    while (queue.length) {
      const next = queue.shift();
      try {
        next.done(await saveFor(next.rel));
      } catch (err) {
        console.error('article not saved:', err.message);
      }
    }
    draining = false;
  })();
}
