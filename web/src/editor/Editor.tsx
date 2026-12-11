import { InputRule } from '@tiptap/core';
import { Placeholder } from '@tiptap/extension-placeholder';
import { EditorContent, useEditor } from '@tiptap/react';
import { useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import { api, fileUrl, kindOf, type Attachment } from '../api';
import { Icon, type IconName } from '../icons';
import { Sheet, useToast } from '../ui';
import { uploadFile } from '../upload';
import { Media, WikiLink, markdownExtensions, readMarkdown, writeMarkdown } from './markdown';

/**
 * Under a voice note or video: what is said in it, once the server has written it down.
 * While it is still at work this says so, and looks again now and then.
 */
function spokenWords(src: string) {
  const box = document.createElement('span');
  box.className = 'media-words';
  let tries = 0;
  const show = (answer: Awaited<ReturnType<typeof api.fileWords>>) => {
    box.textContent = '';
    if (answer.state === 'text' && answer.text) {
      const details = document.createElement('details');
      details.open = answer.text.length <= 400; // a short voice note reads at a glance; a long one waits to be opened
      const summary = document.createElement('summary');
      summary.textContent = 'What is said';
      const words = document.createElement('span');
      words.className = 'media-words-text';
      words.textContent = answer.text;
      const copy = document.createElement('button');
      copy.type = 'button';
      copy.className = 'link-btn';
      copy.textContent = 'Copy text';
      copy.onclick = () => {
        navigator.clipboard?.writeText(answer.text || '').then(
          () => (copy.textContent = 'Copied'),
          () => (copy.textContent = 'Select the text to copy it'),
        );
      };
      details.append(summary, words, copy);
      box.appendChild(details);
      return false;
    }
    if (answer.state === 'waiting' || answer.state === 'listening') {
      const line = document.createElement('span');
      line.className = 'media-words-wait';
      line.textContent = answer.state === 'listening' ? 'Writing down what is said…' : 'What is said will be written down soon.';
      box.appendChild(line);
      return true;
    }
    return false;
  };
  const look = () => {
    if (tries > 0 && !box.isConnected) return;
    tries += 1;
    api
      .fileWords(src)
      .then((answer) => {
        if (show(answer) && tries < 60) window.setTimeout(look, tries < 4 ? 8000 : 20000);
      })
      .catch(() => {
        /* offline, or no longer there: show nothing */
      });
  };
  look();
  return box;
}

/** Shows a saved file as a picture, a player or a download chip. */
const BrowserMedia = Media.extend({
  addNodeView() {
    return ({ node }: any) => {
      const src: string = node.attrs.src || '';
      const kind = kindOf(src);
      const url = fileUrl(src);
      const dom = document.createElement('span');
      dom.className = `media media-${kind}`;
      dom.contentEditable = 'false';

      if (kind === 'image') {
        const img = document.createElement('img');
        // A lighter copy loads fast and fits in the offline store; the original stays in the vault.
        // Offline, the small copy from the lists may be the only one on this device, so try it before giving up.
        const tries = [fileUrl(src, 'large'), fileUrl(src, 'small'), url].filter((u, i, all) => all.indexOf(u) === i);
        let at = 0;
        img.alt = node.attrs.alt || '';
        img.loading = 'lazy';
        img.onerror = () => {
          at += 1;
          if (at < tries.length) {
            img.src = tries[at];
            return;
          }
          img.onerror = null;
          img.remove();
          dom.classList.add('media-missing');
          dom.textContent = navigator.onLine ? 'This photo could not be loaded.' : 'This photo is not on this device yet. It appears when you are back online.';
        };
        img.src = tries[0];
        if (tries.length > 1) img.ondblclick = () => window.open(url, '_blank', 'noopener');
        dom.appendChild(img);
      } else if (kind === 'audio') {
        const card = document.createElement('div');
        card.className = 'audio-card';

        const head = document.createElement('div');
        head.className = 'audio-card-head';

        let label = node.attrs.alt || src.split('/').pop() || 'Audio';
        try {
          label = decodeURIComponent(label);
        } catch {
          /* keep */
        }
        label = label.replace(/^\d{8}-\d{6}-/, '');

        const title = document.createElement('span');
        title.className = 'audio-card-title';
        title.textContent = label;

        const dl = document.createElement('a');
        dl.className = 'audio-card-dl';
        dl.href = url;
        dl.download = label;
        dl.textContent = 'Download';

        head.appendChild(title);
        head.appendChild(dl);
        card.appendChild(head);

        const audio = document.createElement('audio');
        audio.controls = true;
        audio.preload = 'metadata';
        audio.setAttribute('playsinline', '');
        audio.src = url;
        let triedMp3 = false;
        audio.onerror = () => {
          if (triedMp3 || !url.startsWith('/files/')) return;
          triedMp3 = true;
          audio.src = `${url}${url.includes('?') ? '&' : '?'}play=1`;
          audio.load();
        };
        card.appendChild(audio);
        dom.appendChild(card);
        dom.appendChild(spokenWords(src));
      } else if (kind === 'video') {
        const card = document.createElement('div');
        card.className = 'video-card';

        const head = document.createElement('div');
        head.className = 'audio-card-head';

        let label = node.attrs.alt || src.split('/').pop() || 'Video';
        try {
          label = decodeURIComponent(label);
        } catch {
          /* keep */
        }
        label = label.replace(/^\d{8}-\d{6}-/, '');

        const title = document.createElement('span');
        title.className = 'audio-card-title';
        title.textContent = label;

        const dl = document.createElement('a');
        dl.className = 'audio-card-dl';
        dl.href = url;
        dl.download = label;
        dl.textContent = 'Download';

        head.appendChild(title);
        head.appendChild(dl);
        card.appendChild(head);

        const video = document.createElement('video');
        video.controls = true;
        video.preload = 'metadata';
        video.playsInline = true;
        video.setAttribute('playsinline', '');
        if (url.startsWith('/files/')) video.poster = fileUrl(src, 'small');
        video.src = url;
        let triedMp4 = false;
        video.onerror = () => {
          if (triedMp4 || !url.startsWith('/files/')) return;
          triedMp4 = true;
          video.src = `${url}${url.includes('?') ? '&' : '?'}play=1`;
          video.load();
        };
        card.appendChild(video);
        dom.appendChild(card);
        dom.appendChild(spokenWords(src));
      } else {
        const link = document.createElement('a');
        link.href = url;
        link.target = '_blank';
        link.rel = 'noopener';
        link.className = 'filechip';
        let name = src.split('/').pop() || 'File';
        try {
          name = decodeURIComponent(name);
        } catch {
          /* keep */
        }
        link.textContent = node.attrs.alt || name.replace(/^\d{8}-\d{6}-/, '');
        dom.appendChild(link);
      }
      return {
        dom,
        stopEvent: (event) => {
          if (kind !== 'audio' && kind !== 'video') return false;
          if (event instanceof KeyboardEvent && (event.key === 'Backspace' || event.key === 'Delete')) return false;
          return true;
        },
        ignoreMutation: () => true,
      };
    };
  },
});

/** Typing [[ opens the "link to a note" picker. */
const BrowserWikiLink = WikiLink.extend({
  addOptions() {
    return { onTrigger: null as null | (() => void) };
  },
  addInputRules() {
    return [
      new InputRule({
        find: /\[\[$/,
        handler: ({ range, chain }) => {
          chain().deleteRange(range).run();
          window.setTimeout(() => this.options.onTrigger?.(), 0);
        },
      }),
    ];
  },
});

function fold(text: string) {
  return text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase();
}

function NotePicker({ onPick, onClose }: { onPick: (title: string) => void; onClose: () => void }) {
  const [titles, setTitles] = useState<{ path: string; title: string }[]>([]);
  const [text, setText] = useState('');

  useEffect(() => {
    api
      .titles()
      .then(setTitles)
      .catch(() => {});
  }, []);

  const matches = useMemo(() => {
    const needle = fold(text.trim());
    const list = needle ? titles.filter((t) => fold(t.title).includes(needle)) : titles;
    return list.slice(0, 30);
  }, [titles, text]);

  const typed = text.trim();
  const exact = matches.some((m) => fold(m.title) === fold(typed));

  return (
    <Sheet title="Link to a note" onClose={onClose}>
      <input
        className="field"
        autoFocus
        placeholder="Type a note name"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== 'Enter') return;
          e.preventDefault();
          if (matches[0] && (exact || !typed)) onPick(matches.find((m) => fold(m.title) === fold(typed))?.title || matches[0].title);
          else if (matches[0] && typed) onPick(matches[0].title);
          else if (typed) onPick(typed);
        }}
      />
      <ul className="pick-list">
        {matches.map((m) => (
          <li key={m.path}>
            <button type="button" onClick={() => onPick(m.title)}>
              {m.title}
            </button>
          </li>
        ))}
        {typed && !exact && (
          <li>
            <button type="button" className="pick-new" onClick={() => onPick(typed)}>
              <Icon name="plus" size={18} /> Link to a new note called “{typed}”
            </button>
          </li>
        )}
      </ul>
    </Sheet>
  );
}

interface Props {
  initial: string;
  onChange: (markdown: string) => void;
  onOpenNote: (title: string) => void;
}

export function NoteEditor({ initial, onChange, onOpenNote }: Props) {
  const toast = useToast();
  const [picking, setPicking] = useState(false);
  const [busy, setBusy] = useState(0);
  const [uploadPct, setUploadPct] = useState<number | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const live = useRef({ onChange, onOpenNote, attach: (_files: File[]) => {} });
  live.current.onChange = onChange;
  live.current.onOpenNote = onOpenNote;

  const editor = useEditor({
    extensions: [
      ...markdownExtensions({ media: BrowserMedia, wikiLink: BrowserWikiLink.configure({ onTrigger: () => setPicking(true) }) }),
      Placeholder.configure({ placeholder: 'Write here…' }),
    ],
    // Read and written by the same code the tests check (editor/markdown.ts), so what is saved is what was tested.
    content: readMarkdown(initial),
    shouldRerenderOnTransaction: true,
    editorProps: {
      attributes: { class: 'prose', 'aria-label': 'Note text' },
      handlePaste: (_view, event) => {
        const files = Array.from(event.clipboardData?.files || []);
        if (!files.length) return false;
        event.preventDefault();
        live.current.attach(files);
        return true;
      },
      handleDrop: (_view, event) => {
        const files = Array.from((event as DragEvent).dataTransfer?.files || []);
        if (!files.length) return false;
        event.preventDefault();
        live.current.attach(files);
        return true;
      },
      handleDOMEvents: {
        click: (_view, event) => {
          const link = (event.target as HTMLElement).closest('a');
          if (!link) return false;
          if (link.hasAttribute('data-wikilink')) {
            event.preventDefault();
            live.current.onOpenNote(link.getAttribute('data-wikilink') || '');
            return true;
          }
          const href = link.getAttribute('href') || '';
          if (/^https?:/i.test(href)) {
            event.preventDefault();
            window.open(href, '_blank', 'noopener');
            return true;
          }
          return false;
        },
      },
    },
    onUpdate: ({ editor: e }) => live.current.onChange(writeMarkdown(e.getJSON())),
  });

  const insertAttachment = (saved: Attachment) => {
    if (!editor) return;
    const src = saved.path.split('/').map(encodeURIComponent).join('/');
    const alt = saved.kind === 'file' ? saved.name.replace(/^\d{8}-\d{6}-/, '') : '';
    editor
      .chain()
      .focus()
      .insertContent([
        { type: 'image', attrs: { src, alt } },
        { type: 'text', text: ' ' },
      ])
      .run();
  };

  live.current.attach = async (files: File[]) => {
    for (const [index, file] of files.entries()) {
      setBusy((n) => n + 1);
      setUploadPct(Math.round((index / files.length) * 100));
      try {
        const saved = await uploadFile(file, file.name || 'Pasted image.png', (fraction) => {
          setUploadPct(Math.round(((index + fraction) / files.length) * 100));
        });
        insertAttachment(saved);
      } catch (err) {
        toast(err instanceof Error ? err.message : 'That file could not be added.', { tone: 'error' });
      } finally {
        setBusy((n) => n - 1);
      }
    }
    setUploadPct(null);
  };

  const onPickFiles = (event: ChangeEvent<HTMLInputElement>) => {
    if (event.target.files) live.current.attach(Array.from(event.target.files));
    event.target.value = '';
  };

  if (!editor) return null;

  const tools: { icon: IconName; label: string; active?: boolean; run: () => void }[] = [
    { icon: 'bold', label: 'Bold', active: editor.isActive('bold'), run: () => editor.chain().focus().toggleBold().run() },
    { icon: 'italic', label: 'Italic', active: editor.isActive('italic'), run: () => editor.chain().focus().toggleItalic().run() },
    { icon: 'heading', label: 'Heading', active: editor.isActive('heading'), run: () => editor.chain().focus().toggleHeading({ level: 2 }).run() },
    { icon: 'list', label: 'List', active: editor.isActive('bulletList'), run: () => editor.chain().focus().toggleBulletList().run() },
    { icon: 'checklist', label: 'Checklist', active: editor.isActive('taskList'), run: () => editor.chain().focus().toggleTaskList().run() },
    { icon: 'quote', label: 'Quote', active: editor.isActive('blockquote'), run: () => editor.chain().focus().toggleBlockquote().run() },
    { icon: 'link', label: 'Link to a note', run: () => setPicking(true) },
    { icon: 'file', label: 'Add photo, video, audio or file', run: () => fileRef.current?.click() },
  ];

  return (
    <div className="editor">
      <div className="toolbar" role="toolbar" aria-label="Formatting">
        {tools.map((tool) => (
          <button
            key={tool.label}
            type="button"
            className={`tool-btn${tool.active ? ' is-on' : ''}`}
            title={tool.label}
            aria-label={tool.label}
            aria-pressed={tool.active}
            onMouseDown={(e) => e.preventDefault()}
            onClick={tool.run}
          >
            <Icon name={tool.icon} size={20} />
          </button>
        ))}
        {busy > 0 && <span className="toolbar-note">{uploadPct !== null ? `Uploading ${uploadPct}%` : 'Adding file…'}</span>}
      </div>
      {busy > 0 && uploadPct !== null && (
        <div className="progress editor-progress" role="progressbar" aria-valuenow={uploadPct} aria-valuemin={0} aria-valuemax={100}>
          <span style={{ width: `${uploadPct}%` }} />
        </div>
      )}
      <EditorContent editor={editor} />
      <input ref={fileRef} type="file" multiple hidden onChange={onPickFiles} />
      {picking && (
        <NotePicker
          onClose={() => {
            setPicking(false);
            editor.commands.focus();
          }}
          onPick={(title) => {
            setPicking(false);
            editor
              .chain()
              .focus()
              .insertContent([
                { type: 'wikiLink', attrs: { target: title } },
                { type: 'text', text: ' ' },
              ])
              .run();
          }}
        />
      )}
    </div>
  );
}
