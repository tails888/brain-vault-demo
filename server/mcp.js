import fsp from 'node:fs/promises';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import * as files from './agentfiles.js';
import * as backup from './backup.js';
import { INBOX, TRASH_DIR, VAULT_DIR } from './config.js';
import * as filetext from './filetext.js';
import * as shares from './shares.js';
import { ensureDir, localDate, mediaKind, randomId, resolveInside, writeFileAtomic } from './util.js';
import * as history from './history.js';
import * as vault from './vault.js';

/**
 * The vault as an MCP server (Streamable HTTP, one request at a time, no sessions), for AI agents.
 * Every agent can search and read. Only an agent the owner allowed to write also gets the tools that
 * add and change notes. Nothing here deletes a note, and before a note's text is replaced a copy of
 * it goes to the trash, so a change an agent made can be undone from the Trash screen.
 */

const INSTRUCTIONS = `Brain Vault is the user's personal notes vault: plain Markdown notes, photos, voice notes and files.
- Paths look like "Inbox/Idea.md". Quick captures land in Inbox/, daily notes are Daily/YYYY-MM-DD.md, Templates/ holds templates.
- In a note, [[Title]] links to another note, #tag marks a tag, and "- [ ] ..." lines are tasks ("- [x]" when done). A task may end with a reminder such as "⏰ 2026-12-10 09:00", and "🔁 every day" (or week, month, year) after it makes the reminder repeat.
- For semantic "by meaning" search or "ask my vault" questions: use get_vault_catalog to scan all titles, folders, tags, excerpts and links in one call, and/or smart_search with several related synonyms (including Latvian declensions when relevant), then read_note for the full text. Words read out of photos, PDFs, voice notes and videos are searchable too.
- Saved files (photos, voice notes and other audio, videos, PDFs and other documents) live under attachments/. list_files finds them (filter by kind and speech_state); read_file shows a photo, gives the text read out of a document or what is said in a recording, and a 1-hour download link.
- With permission to write:
  - Organize notes with rename_note (rewrites [[links]] automatically), move_note (creates folders if needed), set_note_pinned, update_note, append_to_note, create_note, set_task_done.
  - For voice notes and videos: if a recording has no transcript yet (or an incomplete one) and you can listen to the audio via the download link, save the transcript with save_file_text so it appears under the player and in search, then append a concise summary and extracted "- [ ] ..." tasks to the note.
  - upload_file adds a file from base64 data or a web address; create_upload_link gives a one-time address for sending a file of any size up to 500 MB (for example with curl -T).
- Built-in prompts are available: ask_vault, triage_inbox, process_voice_notes.
- These are the user's private notes: quote them only to the user.`;

const MAX_NOTE_CHARS = 60_000;
const MAX_FILE_TEXT = 4_000;

const iso = (ms) => (ms ? new Date(ms).toISOString() : null);

function cut(text, max, what) {
  return text.length > max ? `${text.slice(0, max)}\n\n[… ${what} continues; cut at ${max} characters]` : text;
}

/** A note as it appears in a list. */
function brief(note) {
  return {
    path: note.path,
    title: note.title,
    folder: note.folder,
    tags: note.tags,
    updated: iso(note.updated),
    ...(note.pinned ? { pinned: true } : {}),
    ...(note.tasksOpen ? { openTasks: note.tasksOpen } : {}),
  };
}

const reply = (value) => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 1) }] });

/** Run a tool; problems go back to the agent as a readable error instead of a failed request. */
const tool = (work, { raw = false } = {}) => async (args) => {
  try {
    const value = await work(args || {});
    return raw ? value : reply(value);
  } catch (err) {
    const status = err?.status || 500;
    if (status >= 500) console.error('agent tool failed:', err);
    const movedTo = err?.extra?.movedTo;
    const noNote = `No note at that path${typeof movedTo === 'string' ? `; it moved to "${movedTo}"` : ''}. Use search_notes or list_notes to find it.`;
    const message = status === 404 ? (/file|link/i.test(err?.message || '') ? err.message : noNote) : status >= 500 ? 'Something went wrong in the vault. Try again.' : err.message;
    return { content: [{ type: 'text', text: message }], isError: true };
  }
};

async function notePathFrom({ path: rel, title }) {
  if (typeof rel === 'string' && rel.trim()) return rel.trim().replace(/^\/+/, '');
  if (typeof title === 'string' && title.trim()) {
    const found = await vault.resolveTitle(title);
    if (!found) throw Object.assign(new Error(`No note is called "${title.trim()}". Try search_notes.`), { status: 400 });
    return found;
  }
  throw Object.assign(new Error('Give the note\'s path (or its title).'), { status: 400 });
}

/** Add text at the end of a note, but above a saved web article (that sits at the very end). */
function appendText(rel, text) {
  return vault.editNote(rel, ({ data, body }) => {
    const article = data.article === 'saved' ? /\n---\n+## [^\n]*\n[\s\S]*$/.exec(body) : null;
    const head = (article ? body.slice(0, article.index) : body).trimEnd();
    const tail = article ? body.slice(article.index) : '';
    return { body: `${head}${head ? '\n\n' : ''}${text.trim()}\n${tail}` };
  });
}

/** Put a copy of a note, as it is now, in the trash: "Put back" there brings the old text back. */
async function keepCopyInTrash(rel) {
  const id = `${Date.now()}-${randomId(4)}`;
  await ensureDir(TRASH_DIR);
  await fsp.copyFile(resolveInside(VAULT_DIR, rel), path.join(TRASH_DIR, `${id}.md`));
  await writeFileAtomic(path.join(TRASH_DIR, `${id}.json`), JSON.stringify({ path: rel, deleted: Date.now() }));
}

const pathField = z.string().max(500).describe('The note\'s path, for example "Inbox/Idea.md" or "Daily/2026-12-10.md"');
const READ = { readOnlyHint: true, openWorldHint: false };

function build(agent, version, origin) {
  const server = new McpServer({ name: 'brain-vault', title: 'Brain Vault', version }, { instructions: INSTRUCTIONS });

  /* ---------- reading ---------- */

  server.registerTool(
    'search_notes',
    {
      title: 'Search notes',
      description: 'Search the whole vault: note titles, text, tags, and words read out of photos, PDFs, voice notes and videos. Returns the best matches with a snippet. Open one with read_note.',
      inputSchema: {
        query: z.string().min(1).max(500).describe('Words to look for'),
        limit: z.number().int().min(1).max(50).optional().describe('How many results (default 10)'),
      },
      annotations: READ,
    },
    tool(async ({ query, limit = 10 }) => {
      const hits = await vault.search(query, limit);
      return { count: hits.length, results: hits.map((hit) => ({ ...brief(hit), snippet: hit.snippet })) };
    }),
  );

  server.registerTool(
    'smart_search',
    {
      title: 'Smart multi-concept search',
      description:
        'Search by meaning using up to 10 related concepts, synonyms or word forms at once (for example ["remonts", "flizes", "krasa", "dzivoklis"]). Notes matching more concepts rank higher. Combine with get_vault_catalog for full semantic "Ask my Vault" answers.',
      inputSchema: {
        queries: z.array(z.string().min(1).max(200)).min(1).max(10).describe('Related search terms, synonyms, or alternate spellings/languages'),
        folder: z.string().max(200).optional().describe('Optionally narrow to this folder'),
        tag: z.string().max(100).optional().describe('Optionally narrow to this tag (without the #)'),
        limit: z.number().int().min(1).max(50).optional().describe('How many results (default 15)'),
      },
      annotations: READ,
    },
    tool(async ({ queries, folder, tag, limit = 15 }) => {
      const hits = await vault.searchMulti(queries, { folder: folder?.trim() || undefined, tag: tag?.replace(/^#/, '').trim() || undefined, limit });
      return {
        count: hits.length,
        results: hits.map((hit) => ({ ...brief(hit), matchedQueries: hit.matchedQueries, snippet: hit.snippet })),
      };
    }),
  );

  server.registerTool(
    'get_vault_catalog',
    {
      title: 'Vault semantic catalog',
      description:
        'Compact map of the whole vault in one call: every note\'s path, title, folder, tags, short excerpt, [[links]], open tasks and media kinds, plus the full list of folders and tags. Use this to search purely by meaning ("Ask my Vault") or to organize Inbox notes and suggest [[links]] without extra API cost.',
      inputSchema: {
        folder: z.string().max(200).optional().describe('Optionally only notes in this folder (such as "Inbox")'),
        limit: z.number().int().min(1).max(500).optional().describe('How many notes (default 300, max 500)'),
        offset: z.number().int().min(0).optional().describe('Skip this many, to page through large vaults'),
      },
      annotations: READ,
    },
    tool(async ({ folder, limit = 300, offset = 0 }) => vault.vaultCatalog({ folder: folder?.trim() || undefined, limit, offset })),
  );

  server.registerTool(
    'read_note',
    {
      title: 'Read a note',
      description: 'The full Markdown text of one note, with its tags, dates, the files it shows (and any text read out of them, or what is said in a recording) and the notes that link to it. Give the path, or the title. To look at a photo or get a file itself, pass its path to read_file.',
      inputSchema: {
        path: pathField.optional(),
        title: z.string().max(200).optional().describe('The note\'s title, as written in [[links]], when the path is not known'),
      },
      annotations: READ,
    },
    tool(async (args) => {
      const note = await vault.getNote(await notePathFrom(args));
      const files = vault.filesIn(note.content).map((rel) => {
        const text = filetext.textFor(rel);
        return { path: rel, kind: mediaKind(rel), ...(text ? { textInFile: cut(text, MAX_FILE_TEXT, 'the text') } : {}) };
      });
      return {
        path: note.path,
        title: note.title,
        folder: note.folder,
        tags: note.tags,
        created: iso(note.created),
        updated: iso(note.updated),
        ...(note.pinned ? { pinned: true } : {}),
        ...(note.source ? { savedFrom: note.source } : {}),
        content: cut(note.content, MAX_NOTE_CHARS, 'the note'),
        ...(files.length ? { files } : {}),
        ...(note.backlinks.length ? { linkedFrom: note.backlinks.map((b) => ({ path: b.path, title: b.title })) } : {}),
      };
    }),
  );

  server.registerTool(
    'list_notes',
    {
      title: 'List notes',
      description: 'Notes, most recently changed first, with a short excerpt. Narrow it to a folder (such as "Inbox" or "Daily") or a tag.',
      inputSchema: {
        folder: z.string().max(200).optional().describe('Only notes in this folder'),
        tag: z.string().max(100).optional().describe('Only notes with this tag (without the #)'),
        limit: z.number().int().min(1).max(100).optional().describe('How many (default 20)'),
        offset: z.number().int().min(0).optional().describe('Skip this many, to page through'),
      },
      annotations: READ,
    },
    tool(async ({ folder, tag, limit = 20, offset = 0 }) => {
      const { total, notes } = await vault.listNotes({ folder: folder?.trim() || undefined, tag: tag?.replace(/^#/, '').trim() || undefined, limit, offset });
      return { total, offset, notes: notes.map((n) => ({ ...brief(n), excerpt: n.excerpt })) };
    }),
  );

  server.registerTool(
    'get_vault_overview',
    {
      title: 'Vault overview',
      description: 'How the vault is organised: how many notes, its folders and tags, the notes changed most recently, and today\'s date.',
      inputSchema: {},
      annotations: READ,
    },
    tool(async () => {
      const [{ notes }, folders, tags, recent] = await Promise.all([vault.counts(), vault.listFolders(), vault.listTags(), vault.listNotes({ limit: 10 })]);
      return { today: localDate(), notes, folders, tags: tags.slice(0, 100), recentlyChanged: recent.notes.map(brief) };
    }),
  );

  server.registerTool(
    'list_tasks',
    {
      title: 'List tasks',
      description: 'The checkbox tasks in all notes, newest notes first. Open tasks only, unless include_done is true. "line" identifies the task in its note.',
      inputSchema: { include_done: z.boolean().optional().describe('Also list tasks that are done') },
      annotations: READ,
    },
    tool(async ({ include_done = false }) => {
      const tasks = [];
      for (const note of await vault.listTasks()) {
        for (const t of note.tasks) {
          if (!include_done && t.done) continue;
          tasks.push({ path: note.path, note: note.title, line: t.line, text: t.text, done: t.done, ...(t.remind ? { remind: t.remind } : {}), ...(t.repeat ? { repeat: t.repeat } : {}) });
        }
      }
      return { count: tasks.length, tasks: tasks.slice(0, 300) };
    }),
  );

  const fileKind = z.enum(['image', 'audio', 'video', 'file']);

  server.registerTool(
    'list_files',
    {
      title: 'List saved files',
      description:
        'Every saved file, newest first: photos (kind "image"), voice notes and other audio ("audio"), videos ("video"), and PDFs and other documents ("file"). Each comes with its size, type, speechState (for audio/video), a textPreview if transcribed/read, and the notes that show it. Narrow by kind, speech_state or words. Open one with read_file.',
      inputSchema: {
        kind: fileKind.optional().describe('Only this kind of file'),
        query: z.string().max(200).optional().describe('Words in the file name or in the title of a note that shows it'),
        speech_state: z.enum(['all', 'transcribed', 'untranscribed', 'failed']).optional().describe('Filter recordings by transcription status'),
        limit: z.number().int().min(1).max(200).optional().describe('How many (default 50)'),
        offset: z.number().int().min(0).optional().describe('Skip this many, to page through'),
      },
      annotations: READ,
    },
    tool(async ({ kind, query, speech_state, limit = 50, offset = 0 }) =>
      files.listFiles({ kind, query, speechState: speech_state === 'all' ? undefined : speech_state, limit, offset }),
    ),
  );

  server.registerTool(
    'read_file',
    {
      title: 'Read a saved file',
      description:
        'One saved file, by its path ("attachments/…", from list_files or read_note). A photo comes back as an image you can look at. Every file comes with any text read out of it (photos, scans, PDFs) or what is said in it (voice notes and videos, written down automatically, with a time mark every minute in long ones), the notes that show it, and a download link that works without a key for one hour: use it for audio, video and big files, for example with curl or a media player. Set include_data to also get the file itself as base64 (up to 10 MB).',
      inputSchema: {
        path: z.string().max(500).describe('The file\'s path, such as "attachments/2026-12/20261210-101500-photo.jpg"'),
        include_data: z.boolean().optional().describe('Also send the file\'s bytes, base64 (files up to 10 MB)'),
      },
      annotations: READ,
    },
    tool(
      async ({ path: raw, include_data = false }) => {
        const { rel, info, details } = await files.fileInfo(raw);
        const link = await files.downloadLink(rel, origin, agent.id);
        const content = [];
        if (details.textInFile) details.textInFile = cut(details.textInFile, MAX_NOTE_CHARS, 'the text');
        const meta = { ...details, download: link.url, downloadExpires: link.expires };
        if (details.kind === 'image') {
          const picture = await files.imageForAgent(rel, info).catch(() => null);
          if (picture) content.push({ type: 'image', data: picture.data.toString('base64'), mimeType: picture.type });
          else meta.note = 'This picture cannot be shown here; use the download link.';
        }
        if (include_data) {
          if (info.size > files.MAX_INLINE_BYTES) meta.data = `Not included: the file is ${files.sizeText(info.size)}, more than 10 MB. Use the download link.`;
          else content.push({ type: 'resource', resource: { uri: link.url, mimeType: details.type, blob: (await files.readBytes(rel)).toString('base64') } });
        }
        content.unshift({ type: 'text', text: JSON.stringify(meta, null, 1) });
        return { content };
      },
      { raw: true },
    ),
  );

  /* ---------- built-in prompts (ready workflows for every MCP client) ---------- */

  server.registerPrompt(
    'ask_vault',
    {
      title: 'Ask my Vault (semantic search)',
      description: 'Search the vault by meaning (even when exact words differ) and answer a question with references to the relevant notes.',
      argsSchema: {
        question: z.string().min(1).max(1000).describe('Question to answer from your Brain Vault notes'),
      },
    },
    ({ question }) => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: [
              `Answer this question using my Brain Vault notes: "${question}"`,
              '',
              'Workflow:',
              '1. Call get_vault_catalog to scan all note titles, folders, tags, excerpts and [[links]] by meaning (not just exact keywords).',
              '2. Also run smart_search with 4-8 conceptual synonyms and related words (including Latvian and English equivalents if relevant).',
              '3. Read the most relevant notes with read_note (and read_file if an important photo, PDF or recording is attached).',
              '4. Give a clear, concise answer in the same language as my question, citing each note title and path you used. If nothing in the vault answers it, say so plainly.',
            ].join('\n'),
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    'triage_inbox',
    {
      title: 'AI Inbox organizer',
      description: 'Review Inbox notes and suggest (or apply) cleaner titles, destination folders, 2-3 tags and [[links]] to related notes.',
      argsSchema: {
        apply: z.string().optional().describe('Set to "yes" to apply changes right away; leave empty to propose a plan first'),
      },
    },
    ({ apply }) => {
      const auto = /^(yes|true|1|ja|jā)$/i.test(String(apply || '').trim()) && agent.write;
      return {
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: [
                'Help me organize my Brain Vault Inbox.',
                '',
                'Workflow:',
                '1. Call get_vault_catalog (no folder filter) to understand my existing folders, tags and note titles.',
                '2. Call list_notes with folder="Inbox" and read_note on the Inbox notes that need tidying.',
                '3. For each Inbox note, decide:',
                '   - A clear, concise title (only if the current one is generic like "Note 2026-..." or "Voice note ...")',
                '   - The best destination folder (prefer existing folders; suggest a new one only when clearly needed; keep fleeting notes in Inbox if unsure)',
                '   - 2-3 clean lowercase tags',
                '   - Relevant [[links]] to existing related notes in the vault',
                auto
                  ? '4. Apply the organization now using rename_note, move_note, update_note/append_to_note (remember: never delete anything), and summarize every change in a compact table.'
                  : agent.write
                    ? '4. Present a clear proposed plan table first (Current note → Proposed title, folder, tags, [[links]]) and wait for my confirmation before calling rename_note / move_note / update_note.'
                    : '4. Present a clear proposed plan table (this agent currently has read-only access; tell me if I should enable writing in Settings → AI agents to let you apply it).',
              ].join('\n'),
            },
          },
        ],
      };
    },
  );

  server.registerPrompt(
    'process_voice_notes',
    {
      title: 'Voice notes 2.0 (transcript + summary + tasks)',
      description: 'Find recent voice notes and videos, transcribe any missing audio if supported, and add a 3-bullet summary + extracted "- [ ] ..." tasks.',
      argsSchema: {
        limit: z.string().optional().describe('How many recent recordings to check (default "5")'),
      },
    },
    ({ limit }) => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: [
              `Check my ${Math.min(20, Math.max(1, Number(limit) || 5))} most recent voice notes (and videos if any) in Brain Vault.`,
              '',
              'Workflow:',
              '1. Call list_files with kind="audio" (and check kind="video" if relevant).',
              '2. For each recording, inspect its note(s) with read_note and call read_file on the attachment.',
              '   - Skip notes that already contain a summary section (e.g. "### Kopsavilkums" or "### Summary").',
              '3. If textInFile is missing or failed, and you can listen to the audio from the temporary download link, transcribe it cleanly in its spoken language and save the transcript with save_file_text (if writing is enabled).',
              '4. From the spoken words, write in the same language as the recording:',
              '   - A crisp 3-bullet summary ("### Kopsavilkums" for Latvian, "### Summary" for English)',
              '   - Any concrete action items as Markdown checkboxes ("- [ ] ...") under "### Uzdevumi" / "### Tasks" (omit the tasks section if there are none).',
              agent.write
                ? '5. Append the summary and tasks to the note with append_to_note (and suggest a better title with rename_note if the note still has an automatic "Voice note ..." name). Report what was updated.'
                : '5. Show me the transcripts, 3-bullet summaries and extracted tasks here (writing is currently off for this agent).',
            ].join('\n'),
          },
        },
      ],
    }),
  );

  if (!agent.write) return server;

  /* ---------- writing: only for agents the owner allowed to ---------- */

  const changed = () => backup.markDirty();

  server.registerTool(
    'create_note',
    {
      title: 'Create a note',
      description: 'Save a new note. Without a folder it goes to the Inbox. Without a title, one is made from the first line.',
      inputSchema: {
        title: z.string().max(200).optional(),
        content: z.string().max(200_000).describe('The note\'s text, in Markdown'),
        folder: z.string().max(200).optional().describe('Folder, such as "Inbox" (default) or "Projects/Ideas"'),
        tags: z.array(z.string().max(60)).max(30).optional().describe('Tags, without the #'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    tool(async ({ title, content, folder, tags }) => {
      const note = await vault.createNote({ title, content, folder: folder?.trim() || INBOX, tags: tags || [], fallbackTitle: 'Note' });
      changed();
      return { saved: true, path: note.path, title: note.title };
    }),
  );

  server.registerTool(
    'append_to_note',
    {
      title: 'Add to a note',
      description: 'Add text at the end of an existing note, keeping what is there. Good for adding a thought, a list item or a task ("- [ ] ...").',
      inputSchema: { path: pathField, text: z.string().min(1).max(50_000).describe('Markdown to add') },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    tool(async ({ path: rel, text }) => {
      const note = await appendText(await notePathFrom({ path: rel }), text);
      changed();
      return { saved: true, path: note.path, title: note.title };
    }),
  );

  server.registerTool(
    'append_to_daily_note',
    {
      title: 'Add to the daily note',
      description: 'Add text to the daily note of a day (today unless a date is given), creating the note if needed. Good for a journal line or a log.',
      inputSchema: {
        text: z.string().min(1).max(50_000).describe('Markdown to add'),
        date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('YYYY-MM-DD, default today'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    tool(async ({ text, date }) => {
      const day = await vault.dailyNote(date);
      const note = await appendText(day.path, text);
      changed();
      return { saved: true, path: note.path, title: note.title };
    }),
  );

  server.registerTool(
    'update_note',
    {
      title: 'Rewrite a note',
      description:
        'Replace the whole text of a note (its title and place stay). Read it with read_note first and send back the complete new text: whatever is left out is removed. The old version is kept in the trash, so the owner can put it back.',
      inputSchema: {
        path: pathField,
        content: z.string().max(200_000).describe('The complete new text, in Markdown'),
        tags: z.array(z.string().max(60)).max(30).optional().describe('Replace the note\'s tags too (without the #)'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    tool(async ({ path: rel, content, tags }) => {
      const at = await notePathFrom({ path: rel });
      await vault.getNote(at); // must exist before a copy is made
      await keepCopyInTrash(at);
      const note = await vault.saveNote(at, { content, tags });
      changed();
      return { saved: true, path: note.path, title: note.title, oldVersion: 'in the trash' };
    }),
  );

  server.registerTool(
    'set_task_done',
    {
      title: 'Tick a task',
      description: 'Mark a task done, or not done again. Take path and line from list_tasks.',
      inputSchema: { path: pathField, line: z.number().int().min(0).describe('The task\'s line, from list_tasks'), done: z.boolean() },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    tool(async ({ path: rel, line, done }) => {
      const note = await vault.toggleTask(await notePathFrom({ path: rel }), line, done);
      changed();
      return { saved: true, path: note.path, done };
    }),
  );

  server.registerTool(
    'rename_note',
    {
      title: 'Rename a note',
      description: 'Give an existing note a clearer title. Automatically updates [[links]] in other notes and keeps any public share link working.',
      inputSchema: {
        path: pathField,
        new_title: z.string().min(1).max(200).describe('The new note title (without .md)'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    tool(async ({ path: rel, new_title }) => {
      const from = await notePathFrom({ path: rel });
      const note = await vault.renameNote(from, new_title);
      await shares.moved(from, note.path);
      changed();
      return { saved: true, from, path: note.path, title: note.title };
    }),
  );

  server.registerTool(
    'move_note',
    {
      title: 'Move a note to a folder',
      description: 'Move an existing note to another folder (creating the folder if it does not exist yet), such as moving a triaged note out of Inbox. Keeps any public share link working.',
      inputSchema: {
        path: pathField,
        folder: z.string().min(1).max(200).describe('Destination folder, such as "Projects" or "Home/Renovation"'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    tool(async ({ path: rel, folder }) => {
      const from = await notePathFrom({ path: rel });
      const note = await vault.moveNote(from, folder);
      await shares.moved(from, note.path);
      changed();
      return { saved: true, from, path: note.path, folder: note.folder, title: note.title };
    }),
  );

  server.registerTool(
    'set_note_pinned',
    {
      title: 'Pin or unpin a note',
      description: 'Pin an important note to the top of Home and lists, or unpin it.',
      inputSchema: {
        path: pathField,
        pinned: z.boolean().describe('true to pin, false to unpin'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    tool(async ({ path: rel, pinned }) => {
      const note = await vault.setPinned(await notePathFrom({ path: rel }), pinned);
      changed();
      return { saved: true, path: note.path, pinned: note.pinned };
    }),
  );

  server.registerTool(
    'save_file_text',
    {
      title: 'Save transcript or text for a file',
      description:
        'Save a clean transcript (for a voice note or video) or extracted text (for a photo or document) into Brain Vault\'s file-text store so it appears under the media player in the note and becomes searchable.',
      inputSchema: {
        path: z.string().max(500).describe('Attachment path starting with "attachments/", from list_files or read_note'),
        text: z.string().max(400_000).describe('The transcript or extracted text to store'),
        language: z.string().max(16).optional().describe('Optional language code such as "lv" or "en"'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    tool(async ({ path: raw, text, language }) => {
      const rel = files.filePath(raw);
      const saved = await filetext.saveManualText(rel, text, { language });
      return { saved: true, ...saved };
    }),
  );


  const attachFields = {
    note_path: pathField.optional().describe('Add the file to this existing note. Leave out to make a new note.'),
    title: z.string().max(200).optional().describe('Title of the new note (default: the file name)'),
    folder: z.string().max(200).optional().describe('Folder of the new note, default "Inbox"'),
    text: z.string().max(50_000).optional().describe('Text to put with the file, in Markdown'),
    tags: z.array(z.string().max(60)).max(30).optional().describe('Tags, without the #'),
  };

  server.registerTool(
    'upload_file',
    {
      title: 'Save a file',
      description:
        'Save a photo, audio, video, PDF or any other file in the vault and show it in a note: from base64 data (up to 10 MB) or from a public web address (up to 50 MB). It is added to note_path, or to a new note. For bigger files, or a file on a disk, use create_upload_link instead.',
      inputSchema: {
        name: z.string().min(1).max(150).describe('File name with its extension, such as "receipt.jpg", "memo.m4a" or "clip.mp4"'),
        data_base64: z.string().max(14_500_000).optional().describe('The file\'s bytes, base64'),
        url: z.string().url().max(2000).optional().describe('Or: a public web address to fetch the file from'),
        type: z.string().max(100).optional().describe('MIME type, such as "image/png", when the name has no extension'),
        ...attachFields,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    tool(async ({ name, data_base64, url, type, ...rest }) => {
      if (!data_base64 === !url) throw Object.assign(new Error('Send the file either as data_base64 or as url, one of the two.'), { status: 400 });
      let saved;
      if (data_base64) {
        const bytes = Buffer.from(data_base64.replace(/^data:[^,]*,/, '').replace(/\s+/g, ''), 'base64');
        if (bytes.length > files.MAX_INLINE_BYTES) throw Object.assign(new Error('That is more than 10 MB. Use create_upload_link for big files.'), { status: 413 });
        saved = await files.saveBuffer(bytes, name, type);
      } else {
        saved = await files.saveFromUrl(url, name);
      }
      const note = await files.attach([saved.path], files.cleanSpec({ ...rest, note: rest.note_path, title: rest.title || (rest.note_path ? undefined : path.parse(name).name) }));
      changed();
      return { saved: true, file: { path: saved.path, kind: saved.kind, size: files.sizeText(saved.size) }, note };
    }),
  );

  server.registerTool(
    'create_upload_link',
    {
      title: 'Get an upload link',
      description:
        'A one-time web address for sending one file of any kind (photo, audio, video, document) up to 500 MB, valid for one hour, with no key needed. Send the raw bytes with PUT or POST, for example: curl -T "clip.mp4" "<upload_url>"  (a form upload, curl -F "file=@clip.mp4" "<upload_url>", works too). The file is then added to note_path, or to a new note.',
      inputSchema: {
        name: z.string().min(1).max(150).optional().describe('File name with its extension. Default: the name the upload brings.'),
        ...attachFields,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    tool(async ({ name, ...rest }) => {
      const spec = files.cleanSpec({ ...rest, note: rest.note_path });
      if (spec.note) await vault.getNote(spec.note); // the note must exist now
      const link = await files.uploadLink({ ...spec, ...(name ? { name } : {}) }, origin, agent.id);
      return {
        upload_url: link.url,
        expires: link.expires,
        how: `curl -T "path/to/file" "${link.url}"`,
        then: spec.note ? `The file is added to ${spec.note}.` : `A new note is made in ${spec.folder || INBOX} that shows the file.`,
      };
    }),
  );


  return server;
}

/** Build a configured McpServer instance (exported for tests as well). */
export { build as createMcpServer };

/** Answer one MCP request (POST /mcp) for an agent whose key was already checked. */
export async function handle(req, res, agent, version, origin) {
  const server = build(agent, version, origin);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => {
    transport.close().catch(() => {});
    server.close().catch(() => {});
  });
  await server.connect(transport);
  // What this agent changes is remembered under its name, so the owner can see it and undo it.
  await history.as(agent.label, () => transport.handleRequest(req, res, req.body));
}
