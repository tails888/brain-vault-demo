import path from 'node:path';
import { ATTACHMENTS, SYSTEM_DIR } from './config.js';
import { JsonFile, mediaKind, notFound, randomId } from './util.js';
import * as vault from './vault.js';

/**
 * Sharing one note by link: a long random address that shows a read-only
 * page of that single note. Nothing else in the vault is reachable from it.
 * The page is built fresh on every visit, so it always shows the note as it
 * is now, and it stops working the moment sharing is switched off.
 */

const store = new JsonFile(path.join(SYSTEM_DIR, 'shares.json'), { links: {} });

const links = () => store.read().links || {};

export function tokenFor(rel) {
  return Object.entries(links()).find(([, link]) => link.path === rel)?.[0] || null;
}

export function pathFor(token) {
  return Object.hasOwn(links(), token) ? links()[token].path : null;
}

export async function create(rel) {
  if (!(await vault.hasNote(rel))) throw notFound('That note could not be found.');
  const existing = tokenFor(rel);
  if (existing) return existing;
  const token = randomId(18);
  await store.update((state) => {
    state.links ||= {};
    state.links[token] = { path: rel, created: Date.now() };
  });
  return token;
}

export async function remove(rel) {
  if (!tokenFor(rel)) return;
  await store.update((state) => {
    for (const [token, link] of Object.entries(state.links || {})) if (link.path === rel) delete state.links[token];
  });
}

/** Keep a link pointing at its note after the note is renamed or moved. */
export async function moved(from, to) {
  if (from === to || !tokenFor(from)) return;
  await store.update((state) => {
    for (const link of Object.values(state.links || {})) if (link.path === from) link.path = to;
  });
}

/** Every shared note, for Settings. Links whose note is gone are dropped. */
export async function list() {
  const out = [];
  const stale = [];
  for (const [token, link] of Object.entries(links())) {
    if (await vault.hasNote(link.path)) out.push({ token, path: link.path, title: path.basename(link.path, '.md'), created: link.created });
    else stale.push(token);
  }
  if (stale.length) {
    await store.update((state) => {
      for (const token of stale) delete state.links[token];
    });
  }
  return out.sort((a, b) => b.created - a.created);
}

/* ---------- the public page ---------- */

const escapeHtml = (text) =>
  String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

const encodePath = (rel) => rel.split('/').map(encodeURIComponent).join('/');

function decode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Obsidian-style [[links]] and ![[embeds]] become plain words and ordinary embeds (other notes are not shared). */
function plainLinks(body) {
  let fence = null;
  return body
    .split('\n')
    .map((line) => {
      const m = /^\s*(```+|~~~+)/.exec(line);
      if (m) {
        if (!fence) fence = m[1][0];
        else if (m[1][0] === fence) fence = null;
        return line;
      }
      if (fence) return line;
      return line
        .replace(/\s*⏰\s*\d{4}-\d{2}-\d{2}(?:[ T]+\d{1,2}:\d{2})?/gu, '') // reminders are the owner's business
        .replace(/!\[\[([^\]|#\n]+)(?:[#|][^\]\n]*)?\]\]/g, (_, target) => {
          const file = target.trim();
          return `![](${encodePath(file.includes('/') ? file : `${ATTACHMENTS}/${file}`)})`;
        })
        .replace(/\[\[([^\]|\n]+)\|([^\]\n]+)\]\]/g, '$2')
        .replace(/\[\[([^\]\n]+)\]\]/g, '$1');
    })
    .join('\n');
}

let markdown = null;
async function renderer() {
  if (!markdown) markdown = (await import('markdown-it')).default;
  return markdown;
}

const PAGE_STYLE = `
:root{color-scheme:light dark;--paper:#fff;--ink:#0d0d0d;--soft:#8c8c91;--line:#ececef;--link:#2f6df0;--card:#f4f4f5}
@media (prefers-color-scheme:dark){:root{--paper:#0b0b0c;--ink:#f4f4f5;--soft:#8e8e94;--line:#242427;--link:#7ea6ff;--card:#1c1c1f}}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--paper);color:var(--ink);font:18px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,system-ui,sans-serif;letter-spacing:-.01em;-webkit-font-smoothing:antialiased}
main{max-width:42rem;margin:0 auto;padding:2.5rem 1.25rem 4rem}
h1{font-size:2.2rem;font-weight:600;line-height:1.08;letter-spacing:-.035em;margin:0 0 .6rem;text-wrap:balance}
.when{color:var(--soft);font-size:.85rem;font-weight:600;margin:0 0 2rem}
h2{font-size:1.4rem;font-weight:600;line-height:1.2;letter-spacing:-.03em;margin:2.2rem 0 .6rem}
h3,h4,h5,h6{font-size:1.1rem;font-weight:600;margin:1.8rem 0 .5rem}
p,ul,ol,blockquote,pre{margin:0 0 1.1rem}
a{color:var(--link);font-weight:600;text-decoration:none;overflow-wrap:anywhere}
img,video{max-width:100%;height:auto;border-radius:24px;display:block;margin:0 0 1.1rem}
img{background:#fff}
audio{width:100%;margin:0 0 1.1rem}
blockquote{border-left:3px solid #ff5fa8;border-image:linear-gradient(#ff5fa8,#ff9d4d,#4a9dff) 1;padding:.1rem 0 .1rem 1rem;color:var(--soft)}
blockquote p:last-child{margin-bottom:0}
code{font:.86em ui-monospace,SFMono-Regular,Menlo,monospace;background:var(--card);border-radius:6px;padding:.08em .32em}
pre{background:var(--card);border-radius:20px;padding:1rem;overflow-x:auto}
pre code{border:0;padding:0;background:none}
hr{border:0;border-top:1px solid var(--line);margin:2rem 0}
.table{overflow-x:auto;margin:0 0 1.1rem}
table{border-collapse:collapse;font-size:.9em;line-height:1.4}
th,td{border:1px solid var(--line);padding:.45rem .7rem;text-align:left;vertical-align:top}
ul,ol{padding-left:1.4rem}
li{margin:.2rem 0}
li.task{list-style:none;margin-left:-1.4rem}
li.task input{width:1.05rem;height:1.05rem;margin:0 .6rem 0 0;vertical-align:-.12rem;accent-color:#111}
li.done{color:var(--soft);text-decoration:line-through}
a.file{display:inline-block;background:var(--card);color:var(--ink);border-radius:999px;padding:.55rem 1.1rem;font-weight:700;font-size:.9em;margin:0 0 1.1rem}
footer{max-width:42rem;margin:0 auto;padding:0 1.25rem 3rem;color:var(--soft);font-size:.85rem}
`;

/**
 * Build the page for a share link. Returns null when the link is not (or no
 * longer) valid. The note's own text can never run as code here: raw HTML in
 * the Markdown is shown as text, and the page is served with scripts forbidden.
 */
export async function renderPage(token) {
  const rel = pathFor(token);
  if (!rel) return null;
  const note = await vault.noteForSharing(rel);
  if (!note) return null;

  const MarkdownIt = await renderer();
  const md = new MarkdownIt({ html: false, linkify: true, breaks: false });
  const allowed = new Set(note.media);
  const fileUrl = (file) => `/s/${token}/f/${encodePath(file)}`;

  md.renderer.rules.image = (tokens, idx) => {
    const src = decode(tokens[idx].attrGet('src') || '');
    const alt = escapeHtml(tokens[idx].content || '');
    if (/^[a-z][a-z0-9+.-]*:/i.test(src)) {
      return /^https?:/i.test(src) ? `<a href="${escapeHtml(src)}" rel="noopener noreferrer nofollow">${alt || 'Picture on another site'}</a>` : '';
    }
    const file = src.replace(/^\.?\//, '');
    if (!allowed.has(file)) return '';
    const url = escapeHtml(fileUrl(file));
    const kind = mediaKind(file);
    if (kind === 'image') return `<img src="${url}" alt="${alt}" loading="lazy">`;
    if (kind === 'audio') return `<audio controls preload="metadata" src="${url}"></audio>`;
    if (kind === 'video') return `<video controls playsinline preload="metadata" src="${url}"></video>`;
    return `<a class="file" href="${url}" download>${escapeHtml(path.basename(file))}</a>`;
  };

  const plainOpen = md.renderer.rules.link_open || ((tokens, idx, options, env, self) => self.renderToken(tokens, idx, options));
  md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
    const token_ = tokens[idx];
    const href = token_.attrGet('href') || '';
    if (/^(https?:|mailto:)/i.test(href)) {
      token_.attrSet('rel', 'noopener noreferrer nofollow');
      token_.attrSet('target', '_blank');
    } else {
      const file = decode(href).replace(/^\.?\//, '');
      if (allowed.has(file)) token_.attrSet('href', fileUrl(file));
      else token_.attrs = (token_.attrs || []).filter(([name]) => name !== 'href'); // a link to something that is not shared
    }
    return plainOpen(tokens, idx, options, env, self);
  };

  // "- [ ] task" and "- [x] task" become ticked or empty boxes (not clickable).
  md.core.ruler.push('tasks', (state) => {
    const tokens = state.tokens;
    for (let i = 2; i < tokens.length; i++) {
      if (tokens[i].type !== 'inline' || tokens[i - 1].type !== 'paragraph_open' || tokens[i - 2].type !== 'list_item_open') continue;
      const first = tokens[i].children?.[0];
      const m = first?.type === 'text' ? /^\[( |x|X)\]\s+/.exec(first.content) : null;
      if (!m) continue;
      first.content = first.content.slice(m[0].length);
      const done = m[1] !== ' ';
      tokens[i - 2].attrJoin('class', done ? 'task done' : 'task');
      const box = new state.Token('html_inline', '', 0);
      box.content = `<input type="checkbox" disabled${done ? ' checked' : ''}>`;
      tokens[i].children.unshift(box);
      // The paragraph inside a task sits on one line with its box.
      tokens[i - 1].hidden = true;
      if (tokens[i + 1]?.type === 'paragraph_close') tokens[i + 1].hidden = true;
    }
  });

  // A wide table scrolls sideways inside its own box, so the page itself never does.
  md.renderer.rules.table_open = () => '<div class="table"><table>\n';
  md.renderer.rules.table_close = () => '</table></div>\n';

  const body = md.render(plainLinks(note.body));
  const when = new Date(note.updated).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="referrer" content="no-referrer">
<title>${escapeHtml(note.title)}</title>
<style>${PAGE_STYLE}</style>
</head>
<body>
<main>
<h1>${escapeHtml(note.title)}</h1>
<p class="when">Last changed ${escapeHtml(when)}</p>
${body}
</main>
<footer>Shared from a private notes vault. This page is read-only.</footer>
</body>
</html>`;
  return { html, title: note.title };
}

/** Whether a share link may hand out this saved file: only files the shared note itself shows. */
export async function allows(token, file) {
  const rel = pathFor(token);
  if (!rel) return false;
  const note = await vault.noteForSharing(rel);
  return Boolean(note && note.media.includes(file));
}
