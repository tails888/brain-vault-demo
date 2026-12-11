# Brain Vault

A private place to drop thoughts, notes, photos, voice notes, videos and files, from the phone or the computer. Everything is saved as plain Markdown files, so the vault opens in Obsidian or any text editor.

## What it does

- Capture box on the home screen: type, paste a screenshot, drop a file, record a voice note, then Save.
- Visual editor that writes real `.md` files (headings, lists, checklists, quotes, `[[links to other notes]]`, `#tags`).
- Inbox, folders, tags, search, daily notes, a tasks list, backlinks and a graph.
- Swipe in lists, like iPhone Mail: left for More and Delete (a long swipe deletes at once, with Undo), right to pin. Holding a finger on a row, or a right-click, opens every action: open, pin, move to a folder, share by link, delete.
- Installable on a phone or computer, works as a share target on Android, and keeps captures on the device when there is no connection.
- Reads offline: the text of every note is copied to the device, so lists, search, tasks and the graph work without a connection. Edits made offline are sent when the connection is back.
- Small photo copies: lists load a 220 px preview and notes a 1600 px one (WebP, made on first use by `sharp`); the original stays in the vault untouched.
- Trash: deleted notes wait 30 days and can be put back or deleted for good.
- Backup:
  - Every night (after 3:00 on the owner's clock) the server copies the whole vault into a folder of its own outside the site's folder (`~/brain-vault-backups` on the host's account, or `BRAIN_VAULT_BACKUPS`): notes, files, and from `system/` the words read out of files, version history, trash, share links and settings (not models, previews, search numbers or sign-ins). A file that has not changed since the last copy is a hard link to it, so a month of copies takes little more room than one. Copies from the last 14 days are kept, then one a week for two months and one a month for half a year (`server/snapshots.js`). Settings → Backup shows them, turns them off, makes one now, and downloads any of them as a ZIP.
  - One ZIP download of every note and file (Settings → Backup → Download my vault). What the server knows about the notes rides along in a hidden `.brain-vault/` folder; keys and the password stay out.
- Version history: before a note's text is replaced, the text it had is kept (90 days, up to 60 per note), and any version can be put back. A note an AI agent changed says so, with See what changed / Undo / Keep. When the same note was changed on two devices, the text not chosen is kept in History. A note's history goes to the trash with it and is removed when the note is deleted for good.
- Memory (Settings → Memory): export every note as one text file to give ChatGPT or Claude; import a ZIP (a Brain Vault download or an Obsidian vault) or Markdown and text files, adding only and never changing what is there; and save what your AI remembers about you into a `Memory` folder.
- Saved articles: a note that is a web link also gets the text and pictures of the page (Readability, converted to Markdown), so it outlives the page. On by default, with a switch in Settings and a "Save the article text" button on the note.
- Words in photos and PDFs: text is read out of screenshots, photos (`tesseract.js`) and PDFs (`unpdf`) in the background and added to search. The vault files are not changed; the text is kept in `system/filetext`. Languages are chosen in Settings.
- Speech to text: what is said in voice notes and videos is written down in the background and added to search, shown under the player in the note and given to AI agents. It runs on the server itself (`server/speech.js`): ffmpeg (`@ffmpeg-installer/ffmpeg`) turns the recording into 16 kHz sound, which is cut into pieces of up to 30 seconds at pauses and written down by Whisper small (`@huggingface/transformers`, ONNX on the CPU, quantized). The model (about 240 MB) is downloaded once into `system/models`. The work runs in a separate low-priority process (`server/speech-worker.js`) that is started when there is something to do and stopped 90 seconds after, so its memory (about 1 GB) is only taken while it works; if that process is killed, Whisper base takes over from then on (`system/models/use-smaller-model`). The language is found from the first piece; the language you speak most (Settings) is preferred unless a recording is clearly in another one. Long recordings get a time mark every minute; the first two hours are written down. `.npmrc` skips the CUDA download onnxruntime-node would otherwise make on Linux.
- Reminders: a task line ending in `⏰ 2026-12-10 09:00` sends a notification (Web Push) to every device where notifications were turned on in Settings. Set from the bell on the Tasks screen.
- Pinned notes (`pinned: true` in the note's front matter) stay on top of Home and lists.
- Templates: notes in the `Templates/` folder are layouts to start new notes from (`{{date}}`, `{{time}}` and `{{title}}` are filled in). They stay out of lists, tasks and the graph.
- Share by link: one note can get a read-only public page at `/s/<random>`, rendered on the server with scripts forbidden. Only that note and the files it shows are reachable; stop sharing and the link is dead.
- AI agents: Claude, ChatGPT, Claude Code and other tools can search and read the vault through an MCP server at `/mcp` (see below). Writing is a separate permission the owner gives per agent.

## How it is built

- `server/` is a Node.js 22 + Express app. Notes and files live in a data folder outside the app (`~/brain-vault-data` by default, or `BRAIN_VAULT_DATA`). There is no database.
- Changes to one note take turns, and a new note's name is held from the moment it is chosen, so an app and AI agents writing at once never overwrite each other. A note sent twice by the phone (the first answer lost on a weak connection) is saved once: each capture carries an id. Heavy background work (speech to text, reading photos and PDFs, reading notes for search by meaning, the nightly copy) runs one piece at a time (`server/heavy.js`).
- `web/` is the React app (Vite, TipTap editor). `npm run build` writes it to `dist/`, which the server serves.

```
vault/
  Inbox/            new captures
  Daily/            one note per day
  attachments/      photos, audio, video, files
  Templates/        layouts for new notes
system/             password hash, sessions, trash, photo previews, text read from files,
                    reminder devices and keys, share links, AI agent keys, backup state
```

## AI agents (MCP)

`/mcp` is a Model Context Protocol server (Streamable HTTP, stateless, JSON responses), built with `@modelcontextprotocol/sdk` in `server/mcp.js`.

- Reading tools for every agent: `search_notes`, `smart_search`, `get_vault_catalog`, `read_note`, `list_notes`, `get_vault_overview`, `list_tasks`, `list_files`, `read_file`.
- Writing tools, only for agents allowed to write: `create_note`, `append_to_note`, `append_to_daily_note`, `update_note`, `set_task_done`, `rename_note`, `move_note`, `set_note_pinned`, `save_file_text`, `upload_file`, `create_upload_link`. Nothing deletes a note; before `update_note` replaces a note's text, the old version is copied to the trash.
- Built-in MCP prompts for ready workflows: `ask_vault` (semantic search by meaning), `triage_inbox` (AI Inbox organizer), and `process_voice_notes` (voice transcripts, 3-bullet summaries and extracted tasks).
- Files of every kind (photos, audio, video, PDFs and other documents), in `server/agentfiles.js`:
  - `list_files` lists them with their size, type and the notes that show them. `read_file` returns a photo as an image the agent can look at (a 1600 px WebP copy when the original is over 3.5 MB or HEIC), the text read out of the file or what is said in a recording, and a download link that works without a key for an hour (`/api/agent/download/<id>/<name>`, with Range for audio and video). `include_data` adds the bytes as a base64 resource, up to 10 MB.
  - `upload_file` saves a file from base64 (up to 10 MB) or from a public web address (up to 50 MB, private addresses refused). `create_upload_link` returns a one-time address valid for an hour that takes one file up to 500 MB: `curl -T clip.mp4 "<link>"` or `curl -F "file=@clip.mp4" "<link>"`. Either way the file goes into an existing note or a new one.
  - The same over HTTP with an agent key: `GET /api/agent/files` (`?kind=image|audio|video|file`, `?q=`), `GET /api/agent/files/attachments/…` (the file; `?size=large` for a photo copy, `?info=1` for details and text), `POST /api/agent/files` (a form with files, or the raw bytes with `?name=`; `?note=` or `?title=&folder=&text=&tags=`), and for big files the resumable `/api/uploads` pieces followed by `POST /api/agent/attach`. Download and upload links live in `system/agent-links.json` and stop working when their agent is removed.
- Two ways to connect, both listed under Settings, AI agents, where each can be switched to read-only or removed:
  - **Custom connector** (Claude, ChatGPT): OAuth 2.1 with dynamic client registration and PKCE (`server/agents.js`): `/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server`, `/oauth/register`, `/oauth/authorize`, `/oauth/token`, `/oauth/revoke`. `/oauth/authorize` sends the owner to `/connect-agent`, which shows the app's name and where it goes back to; writing stays off unless the owner turns it on.
  - **Agent key** (`bva_…`) made in Settings, sent as `Authorization: Bearer …`. For Claude Code: `claude mcp add --transport http brain-vault https://your-site/mcp --header "Authorization: Bearer bva_…"`.
- A connector's key works for a day and is renewed with its refresh token; a connector that stays away for 90 days, or an agent key unused for 180 days, stops working. Settings → AI agents can disconnect every agent at once.
- Agent keys live in `system/agents.json`, as fingerprints only. They work on `/mcp`, `/api/agent/…` and, for agents allowed to write, `/api/uploads`; capture keys (the old phone shortcut) never work on the agent addresses.

## Run it on your own computer

```bash
npm install
npm run build
npm run local
```

Then open http://localhost:4580 and choose a password. Test data goes to `./data`, which git ignores.

Other commands: `npm run dev:web` (live-reloading front end, expects the server on port 4580), `npm run typecheck`, `npm test`.

## Hosting

Runs on Hostinger Node.js hosting: build script `build`, entry file `server/index.js`, Node 22.

Environment variables:

- `BV_SETUP_CODE` (recommended): a one-time code needed to choose the first password. Open the site as `https://your-site/#setup=THE_CODE`.
- `BRAIN_VAULT_DATA` (optional): where the vault is stored. Set it before moving the site to another address: by default the vault sits in the site's home folder.
- `BRAIN_VAULT_BACKUPS` (optional): where the nightly copies go.
- `PORT`: set by the host.

The host stops a Node.js app after five minutes without a visit. A cron job on the hosting account opens `/api/health` every four minutes, so reminders go out on time and the nightly copy runs (Hostinger: Advanced → Cron Jobs, `*/4 * * * *`, `curl -fsS -o /dev/null https://your-site/api/health`). Change its address when the site moves.
