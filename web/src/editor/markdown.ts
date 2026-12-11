import { Node, mergeAttributes, type JSONContent } from '@tiptap/core';
import Image from '@tiptap/extension-image';
import { TaskItem, TaskList } from '@tiptap/extension-list';
import { TableKit } from '@tiptap/extension-table';
import { MarkdownManager } from '@tiptap/markdown';
import StarterKit from '@tiptap/starter-kit';

/**
 * The pieces of the editor that decide how a note is read from and written
 * to Markdown. Kept free of anything browser-only so it can be tested alone.
 */

/** [[Note title]] or [[Note title|shown text]] - a link to another note. */
export const WikiLink = Node.create({
  name: 'wikiLink',
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,

  addAttributes() {
    return {
      target: { default: '' },
      alias: { default: null },
    };
  },

  parseHTML() {
    return [
      {
        tag: 'a[data-wikilink]',
        getAttrs: (el) => {
          const node = el as HTMLElement;
          return { target: node.getAttribute('data-wikilink') || '', alias: node.getAttribute('data-alias') || null };
        },
      },
    ];
  },

  renderHTML({ node, HTMLAttributes }) {
    const { target, alias } = node.attrs;
    return [
      'a',
      mergeAttributes(HTMLAttributes, { 'data-wikilink': target, 'data-alias': alias || null, class: 'wikilink', href: '#' }),
      alias || target,
    ];
  },

  renderText({ node }) {
    return node.attrs.alias || node.attrs.target;
  },

  markdownTokenName: 'wikiLink',

  markdownTokenizer: {
    name: 'wikiLink',
    level: 'inline',
    start: (src: string) => {
      const i = src.indexOf('[[');
      return i > 0 && src[i - 1] === '!' ? src.indexOf('[[', i + 2) : i;
    },
    tokenize: (src: string) => {
      const match = /^\[\[([^\]|\n]+?)(?:\|([^\]\n]+))?\]\]/.exec(src);
      if (!match) return undefined;
      return { type: 'wikiLink', raw: match[0], target: match[1].trim(), alias: match[2] ? match[2].trim() : null };
    },
  },

  parseMarkdown: (token: any, helpers: any) => helpers.createNode('wikiLink', { target: token.target, alias: token.alias }),

  renderMarkdown: (node: any) => {
    const { target, alias } = node.attrs || {};
    return alias ? `[[${target}|${alias}]]` : `[[${target}]]`;
  },
});

/**
 * A saved file shown inside a note. In Markdown it is an ordinary image
 * `![](attachments/…)`, which Obsidian also understands for audio and video.
 */
export const Media = Image.extend({
  name: 'image',
  inline: true,
  group: 'inline',
  draggable: true,
});

export function markdownExtensions({ media = Media, wikiLink = WikiLink }: { media?: any; wikiLink?: any } = {}) {
  return [
    StarterKit.configure({
      underline: false,
      link: { openOnClick: false, autolink: true, defaultProtocol: 'https' },
      // Every heading size a note may hold: one the editor does not know would be saved back as plain text.
      heading: { levels: [1, 2, 3, 4, 5, 6] },
    }),
    TaskList,
    TaskItem.configure({ nested: true }),
    // Tables written by an AI agent or brought in from Obsidian. Without this, the first edit of a note removed them.
    TableKit.configure({ table: { resizable: false, renderWrapper: true } }),
    media,
    wikiLink,
  ];
}

/* ---------- reading and writing a note ---------- */

let shared: MarkdownManager | null = null;

/** The one reader and writer of Markdown: the editor, the check below and the tests all use it. */
function manager(): MarkdownManager {
  if (!shared) {
    shared = new MarkdownManager({ extensions: markdownExtensions() });
    // HTML in a note (a comment, <details>, <br>) is kept exactly as it was written and shown as text.
    // The library would otherwise keep only the parts the editor has a button for and drop the rest.
    const raw = shared as any;
    raw.parseHTMLToken = (token: { raw?: string; text?: string; block?: boolean }) =>
      raw.htmlAsLiteralText(String(token.raw ?? token.text ?? ''), Boolean(token.block));
  }
  return shared;
}

/** A note's Markdown as the document the editor works on. */
export function readMarkdown(markdown: string): JSONContent {
  const doc = manager().parse(markdown);
  return doc.content?.length ? doc : { type: 'doc', content: [{ type: 'paragraph' }] };
}

/** The editor's document as the Markdown that is saved. */
export function writeMarkdown(doc: JSONContent): string {
  return tidyMarkdown(manager().serialize(doc));
}

/* ---------- keeping the saved text clean ---------- */

const FENCE = /^(?:\s*>)*\s*(`{3,}|~{3,})/;

/** Split Markdown into runs of ordinary text and fenced code blocks. Code is never touched. */
function runs(md: string): { code: boolean; text: string }[] {
  const out: { code: boolean; lines: string[] }[] = [];
  let fence: string | null = null;
  for (const line of md.split('\n')) {
    const mark = FENCE.exec(line)?.[1] || null;
    if (fence) {
      out[out.length - 1].lines.push(line);
      if (mark && mark[0] === fence[0] && mark.length >= fence.length && line.trim().replace(/^(>\s*)+/, '') === mark) fence = null;
      continue;
    }
    if (mark) {
      fence = mark;
      out.push({ code: true, lines: [line] });
      continue;
    }
    if (!out.length || out[out.length - 1].code) out.push({ code: false, lines: [] });
    out[out.length - 1].lines.push(line);
  }
  return out.map((run) => ({ code: run.code, text: run.lines.join('\n') }));
}

/** Spaces at the end of a line go, except the two that mean "new line here" inside a paragraph. */
function trimLineEnds(text: string): string {
  return text.replace(/[ \t]+$/gm, (spaces, at: number, all: string) => {
    const lineHasText = at > 0 && all[at - 1] !== '\n';
    const next = all[at + spaces.length + 1];
    const moreFollows = all[at + spaces.length] === '\n' && next !== undefined && next !== '\n';
    return spaces.length >= 2 && !spaces.includes('\t') && lineHasText && moreFollows ? '  ' : '';
  });
}

/**
 * Small repairs after the editor writes Markdown, so files stay clean and work in Obsidian: tags and
 * note links are not backslash-escaped, and ordinary text keeps its own characters (see `relax`).
 * Code blocks are left exactly as they are.
 */
export function tidyMarkdown(md: string): string {
  const all = runs(md);
  return all
    .map((run, i) => {
      if (run.code) return run.text;
      let text = trimLineEnds(
        run.text
          .replace(/\\\[\\\[([^\][\\\n]+?)\\\]\\\]/g, '[[$1]]')
          .replace(/(^|[\s(])\\#(?=[\p{L}\p{N}_])/gmu, '$1#')
          .replace(/&nbsp;/g, ' '),
      ).replace(/\n{3,}/g, '\n\n');
      // One empty line between text and a code block, however many there were.
      if (all[i + 1]) text = text.replace(/\n{2,}$/, '\n');
      if (all[i - 1]) text = text.replace(/^\n{2,}/, '\n');
      return text.split('\n\n').map(relax).join('\n\n');
    })
    .join('\n')
    .trim();
}

/* ---------- ordinary characters stay ordinary ---------- */

// The library writes every _ * [ ] ~ ` \ in plain text with a backslash, and < > & as &lt; &gt; &amp;,
// whether or not that is needed. So "snake_case" was saved as "snake\_case" and "5 < 6" as "5 &lt; 6", and
// those extra signs then showed up for AI agents, in search and in other apps. `relax` takes them out again,
// but only where the text still reads back as exactly the same thing: every removal is checked by reading
// the paragraph with and without it. Where a sign is needed to keep the meaning, it stays.

const ADDED = /\\([\\`*_[\]~])|&(lt|gt|amp);/g;
const PLAIN: Record<string, string> = { lt: '<', gt: '>', amp: '&' };
/** [https://a.b/c](https://a.b/c): a link shown as its own address is written as just the address. */
const SELF_LINK = /\[(https?:\/\/[^\]\s]+)\]\(([^)\s]+)\)/g;
const ONE_BY_ONE = 48;

const settled = new Map<string, string>();

function relax(block: string): string {
  if (!block.includes('\\') && !block.includes('&') && !block.includes('](')) return block;
  const known = settled.get(block);
  if (known !== undefined) return known;
  const result = relaxNow(block);
  if (settled.size > 4000) settled.clear();
  settled.set(block, result);
  return result;
}

function relaxNow(block: string): string {
  const meant = meaning(block);
  if (meant === null) return block;
  const same = (text: string) => meaning(text) === meant;

  const parts: string[] = [];
  const changes: { from: string; to: string }[] = [];
  let last = 0;
  for (const m of block.matchAll(ADDED)) {
    parts.push(block.slice(last, m.index));
    changes.push({ from: m[0], to: m[1] ?? PLAIN[m[2]] });
    last = m.index + m[0].length;
  }
  parts.push(block.slice(last));
  const build = (on: boolean[]) => parts[0] + changes.map((c, i) => (on[i] ? c.to : c.from) + parts[i + 1]).join('');

  let best = block;
  if (changes.length) {
    let on = changes.map(() => true);
    if (!same(build(on))) {
      on = changes.map(() => false);
      if (changes.length <= ONE_BY_ONE) {
        for (let i = 0; i < changes.length; i++) {
          on[i] = true;
          if (!same(build(on))) on[i] = false;
        }
        // Where some of a sign had to keep their backslash ("\*\*not bold\*\*"), the others of that sign keep
        // theirs too unless they sit inside a word (snake_case). Half-escaped pairs read badly in other apps.
        const inWord = (i: number) => /[\p{L}\p{N}]$/u.test(parts[i]) && /^[\p{L}\p{N}]/u.test(parts[i + 1]);
        for (const sign of ['*', '_', '~', '`']) {
          const mine = changes.map((c, i) => (c.to === sign ? i : -1)).filter((i) => i >= 0);
          if (!mine.some((i) => !on[i]) || !mine.some((i) => on[i])) continue;
          const before = on.slice();
          for (const i of mine) if (!inWord(i)) on[i] = false;
          if (!same(build(on))) on = before;
        }
      } else {
        // A very long paragraph: decide per kind of sign, not per sign.
        for (const kind of ['_', '[]', '*~`\\', '<>&']) {
          const before = on.slice();
          changes.forEach((c, i) => {
            if (kind.includes(c.to)) on[i] = true;
          });
          if (!same(build(on))) on = before;
        }
      }
    }
    best = build(on);
  }

  if (best.includes('](')) {
    const bare = best.replace(SELF_LINK, (all, shown, href) => (shown === href ? href : all));
    if (bare !== best && same(bare)) best = bare;
  }
  return best;
}

/** What a piece of Markdown means: the document it reads as, written down so two can be compared. */
function meaning(block: string): string | null {
  try {
    return JSON.stringify(mergeText(manager().parse(dedent(block))));
  } catch {
    return null;
  }
}

/** A paragraph inside a list arrives indented; on its own that would read as code. */
function dedent(block: string): string {
  const lines = block.split('\n');
  const depth = Math.min(...lines.filter((line) => line.trim()).map((line) => /^ */.exec(line)![0].length));
  return depth && Number.isFinite(depth) ? lines.map((line) => line.slice(depth)).join('\n') : block;
}

/** "snake", "_", "case" and "snake_case" are the same text: join neighbours that carry the same marks. */
function mergeText(node: JSONContent): JSONContent {
  if (!node.content) return node;
  const content: JSONContent[] = [];
  for (const child of node.content.map(mergeText)) {
    const prev = content[content.length - 1];
    if (child.type === 'text' && prev?.type === 'text' && JSON.stringify(prev.marks || []) === JSON.stringify(child.marks || [])) {
      content[content.length - 1] = { ...prev, text: `${prev.text || ''}${child.text || ''}` };
    } else if (child.type !== 'text' || child.text) {
      content.push(child);
    }
  }
  return { ...node, content };
}
