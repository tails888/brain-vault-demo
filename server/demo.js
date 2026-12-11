import fsp from 'node:fs/promises';
import path from 'node:path';
import { DEMO_MODE, TRASH_DIR, VAULT_DIR } from './config.js';
import { ensureDir, localDate } from './util.js';
import * as vault from './vault.js';

const RESET_EVERY_MS = 60 * 60 * 1000;

function today() {
  return localDate();
}

function demoNotes() {
  const d = today();
  return [
    {
      path: 'Inbox/Welcome to Brain Vault.md',
      content: `---
pinned: true
tags:
  - demo
  - workflow
---
# Welcome to Brain Vault

A fast, private personal vault that saves plain **Markdown** files — built for capturing thoughts, links, voice, video, and tasks in one calm place.

### Try it out
- Type anything in the **Halo bar** on Home and press \`Enter\` to capture a note
- Browse **Folders**, check off **Tasks**, or explore the connected **Graph**
- Search by words or by meaning — try searching \`design\` or \`coffee\`
- Open any note to edit, add \`[[links]]\`, pin, or move between folders

> This is a **public interactive demo**. Feel free to write, edit, and test everything — it automatically resets every hour.

Related: [[Product Roadmap 2026]], [[Design Principles]], [[AI Workflow Ideas]]
`,
    },
    {
      path: 'Projects/Product Roadmap 2026.md',
      content: `---
tags:
  - product
  - roadmap
---
# Product Roadmap 2026

Core milestones for the next quarter, aligned with [[Design Principles]].

### Q2 Priorities
- [x] Ship dark Halo icon & PWA offline cache
- [x] Dedicated Folders overview with nested subfolders
- [x] Universal audio & video playback inside notes
- [ ] Keyboard shortcuts cheat sheet
- [ ] Public read-only collections

### Open Questions
How do we keep capture under **1 second** on mobile while supporting rich media? See [[Capture Speed Notes]] and [[AI Workflow Ideas]].
`,
    },
    {
      path: 'Projects/Design Principles.md',
      content: `---
tags:
  - design
  - product
---
# Design Principles

1. **One bar to rule them all** — search and capture live in the same input.
2. **Quiet rows** — let content breathe; hide chrome until needed.
3. **Plain files first** — every note is standard Markdown, portable to Obsidian or any editor.
4. **Fast by default** — instant local cache, zero spinners on return navigation.

Inspiration: [[Minimalist UI References]] and [[Product Roadmap 2026]].
`,
    },
    {
      path: 'Projects/Capture Speed Notes.md',
      content: `---
tags:
  - product
  - performance
---
# Capture Speed Notes

Notes from testing mobile capture latency:
- Optimistic queue saves offline in <15ms
- Voice notes stream directly to disk and transcribe in the background
- Chunked uploads handle videos up to 500 MB without dropping on flaky Wi-Fi

Linked to [[Product Roadmap 2026]].
`,
    },
    {
      path: 'Ideas/AI Workflow Ideas.md',
      content: `---
tags:
  - ai
  - workflow
---
# AI Workflow Ideas

Ways to pair a personal Markdown vault with AI agents via MCP:

- **Morning brief** — summarize yesterday's [[Daily]] notes and open tasks
- **Voice notes → tasks** — record a 2-minute walk memo, auto-transcribe, extract action items
- **Semantic search** — find notes by concept across languages without external API keys

- [ ] Test weekly review prompt with Claude
- [ ] Connect Cursor to project specs folder

See also: [[Welcome to Brain Vault]] and [[Prompting Rules]].
`,
    },
    {
      path: 'Ideas/Prompting Rules.md',
      content: `---
tags:
  - ai
  - prompts
---
# Prompting Rules

Short reminders when working with coding & research agents:
- Give concrete examples of the desired output format
- State constraints upfront (what *not* to touch)
- Break ambiguous goals into small verifiable milestones

Connected to [[AI Workflow Ideas]].
`,
    },
    {
      path: 'Ideas/Weekend Espresso Dial-In.md',
      content: `---
tags:
  - coffee
  - personal
---
# Weekend Espresso Dial-In

- **Beans:** Ethiopian Guji (light-medium roast)
- **Dose:** 18.0 g in → 40 g out in 29s
- **Temp:** 93°C
- **Notes:** Bright bergamot and sweet peach finish. Grind 1 click finer next bag.
`,
    },
    {
      path: 'Reading/Minimalist UI References.md',
      content: `---
tags:
  - design
  - links
source: https://linear.app
---
# Minimalist UI References

https://linear.app

Favorite examples of calm, high-craft interfaces with crisp dark mode contrast and subtle motion.

See [[Design Principles]].
`,
    },
    {
      path: 'Reading/Three.js + AI Video Workflow.md',
      content: `---
tags:
  - ai
  - video
  - links
source: https://www.youtube.com/watch?v=dQw4w9WgXcQ
---
# Three.js + AI Video Workflow

https://www.youtube.com/watch?v=dQw4w9WgXcQ

Interesting breakdown of procedural 3D scenes rendered programmatically instead of traditional keyframes. Worth revisiting for [[Product Roadmap 2026]].
`,
    },
    {
      path: 'Reading/Local-First Software Essay.md',
      content: `---
tags:
  - software
  - links
source: https://github.com
---
# Local-First Software Essay

https://github.com

Key takeaway: you should own your data in plain files, work offline without friction, and sync across devices seamlessly.

Directly inspired [[Design Principles]] and [[Welcome to Brain Vault]].
`,
    },
    {
      path: 'Reading/Book Notes - The Creative Act.md',
      content: `---
tags:
  - books
  - creativity
---
# Book Notes — The Creative Act

> “Look for what you notice that no one else notices.”

- Keep a frictionless inbox for half-formed ideas
- Separate **capturing** from **editing**
- Small daily habits compound faster than rare bursts of inspiration

Related: [[AI Workflow Ideas]].
`,
    },
    {
      path: `Daily/${d}.md`,
      content: `---
tags:
  - daily
---
# ${d}

### Focus today
- [x] Prepare public demo environment for colleagues
- [ ] Review [[Product Roadmap 2026]] priorities
- [ ] Read 20 pages before bed

### Quick log
- Tested dark Halo logo on iPhone Home Screen — looks super crisp.
- Connected [[Design Principles]] and [[Minimalist UI References]] in the graph.
`,
    },
    {
      path: 'Journal/Weekly Reflection.md',
      content: `---
tags:
  - journal
  - reflection
---
# Weekly Reflection

### What went well
- Simplified Settings into clean visual cards
- Added Folders view so everything is easy to browse at a glance

### Next week
- [ ] Share the live demo link with the team
- [ ] Gather feedback on mobile UX
`,
    },
  ];
}

let resetting = null;

/** Wipe the demo vault and write fresh curated showcase notes. */
export async function resetDemo() {
  if (!DEMO_MODE) return;
  if (resetting) return resetting;
  resetting = (async () => {
    await fsp.rm(VAULT_DIR, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(TRASH_DIR, { recursive: true, force: true }).catch(() => {});
    await ensureDir(VAULT_DIR);
    await ensureDir(TRASH_DIR);
    const items = demoNotes();
    for (const item of items) {
      const full = path.join(VAULT_DIR, item.path);
      await ensureDir(path.dirname(full));
      await fsp.writeFile(full, item.content, 'utf8');
    }
    await vault.reload();
    console.log(`Demo vault reset (${items.length} sample notes).`);
  })().finally(() => {
    resetting = null;
  });
  return resetting;
}

/** Seed on startup and automatically reset every hour. */
export function startDemo() {
  if (!DEMO_MODE) return;
  resetDemo().catch((err) => console.error('demo seed failed:', err.message));
  setInterval(() => {
    resetDemo().catch((err) => console.error('demo reset failed:', err.message));
  }, RESET_EVERY_MS).unref();
}
