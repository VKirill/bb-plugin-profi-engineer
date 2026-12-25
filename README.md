---
title: Profi Engineer for BB
status: active
tags: [bb-plugin, typescript, prompt-engineering, voice, glossary, i18n]
---

# 🔥 Profi Engineer (`bb-plugin-profi-engineer`)

> [English](README.md) · [Русский](README.ru.md)

**A personal engineering translator, specialist roles catalog, learning glossary, and live voice partner in BB's right sidebar.**

You talk like a normal human — plain words, voice notes, half-baked drafts, or reference screenshots. Profi Engineer sits beside your main coding agent, understands what is happening on the left, switches into the exact craft role needed (from Systems Reliability Engineer to Video Editor or Renovation Foreman), explains technical replies without jargon, and hands you a sharp prompt card ready to send in one click.

![Profi Engineer — Roles Catalog & Right Sidebar](screenshots/roles-catalog.png)

> [!TIP]
> Built for founders, makers, marketers, and non-programmers working with AI agents in BB: you don't need to memorize every engineering term — Profi Engineer translates your intent into exact craft language and quietly grows your personal vocabulary over time.

## Key Capabilities

| Feature | What it does |
| --- | --- |
| **💬 Right-Sidebar Companion** | Native BB `<ThreadChat variant="compact" />` linked to your active thread on the left (or New Thread screen). Reads the left chat and detects unsent drafts automatically, never edits files or hijacks your work. |
| **🎭 Cross-Project Roles Catalog** | Every specialist role compiled by the fast scout (or edited by you) is stored globally with timeless quality criteria, red flags, and anchor craft terms. Reuse any specialist across new chats and projects in 1 click. |
| **🧠 Two-Stage Information Barrier** | Stage 1 reads your chat only to classify `{ role, domain, contextSnapshot }`. Stage 2 is strictly chat-blind and compiles pure industry standards from `{ role, domain }` alone — zero leakage of one-off chat quirks into professional rubrics. |
| **🃏 Interactive Prompt Cards** | Visual style galleries with 16:9 scaled previews & full-screen lightbox, term pickers (`≤ 4` guard), before/after comparisons, critic scores, and 1-click **Put in left input** / **Send left** with instant draft undo. |
| **📚 Async Personal Glossary** | A dedicated fast model extracts craft terms after each card, deduplicates across all domains and abbreviations, shows **New** terms on top and **Review** reminders below, and adapts explanations as you mark terms `✓ Known`. |
| **📞 Gemini Live Voice + Screen Share** | Real-time voice call with screen sharing over a server WebSocket relay (`/live-ws`) using short-lived ephemeral tokens — API keys never enter the browser. Includes optional 1-click Gemini TTS on cards. |
| **🌐 Multilingual (EN / RU)** | Full English & Russian UI with `Auto / English / Русский` switcher in Settings. The assistant itself always responds in the language you speak or type. |
| **📱 Desktop & Mobile Ready** | Container-query responsive layout (`@container`) works cleanly on full desktop screens, narrow sidebars, and 390px mobile phones. |

## Screenshots

| Specialist Roles Catalog | Live Role & Session Passport | Personal Learning Glossary |
| --- | --- | --- |
| ![Roles Catalog](screenshots/roles-catalog.png) | ![Role Passport](screenshots/passport-rubric.png) | ![Personal Glossary](screenshots/glossary-mastery.png) |

## Installation

Install directly from GitHub via the BB CLI:

```sh
bb plugin install https://github.com/VKirill/bb-plugin-profi-engineer.git
```

Or install from the **BB Marketplace** once crawled under **Agents & Providers**.

## Quick Setup (1 minute)

1. Open any chat in BB and click the **🔥 Profi Engineer** icon in the right panel (or press `⌘ J`).
2. Click **⚙** in the panel header to configure:
   - **Language / Язык**: `Auto` (follows BB/browser), `English`, or `Русский`.
   - **Text assistant**: synced with BB's active model by default, or pick a dedicated model.
   - **Fast background model** *(recommended)*: pick a fast, cheap model (e.g. `Gemini 4 Hydrogen` or `DeepSeek Flash` on `low` reasoning) to power instant role rubrics and async glossary enrichment.
   - **My profile**: 2–3 lines describing who you are and how you prefer explanations (shared across all chats).
   - **Gemini Live Voice & TTS** *(optional)*: select your key from BB `env-catalog` or paste a fallback key stored locally with `0600` permissions.

> [!IMPORTANT]
> **Security & isolation invariants:** Profi Engineer never runs code edits or commits; companion threads are isolated via `lifecycleOwnerThreadId`; untrusted text is wrapped in escaped XML boundary tags; all preview `mockupHtml` runs script-stripped inside sandboxed iframes; Gemini API keys never leave the server.

## Development

```sh
npm install
npm run typecheck
npm test
npm run build
```

## License

MIT © Kirill Vechkasov
