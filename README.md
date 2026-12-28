---
title: Profi Engineer for BB
status: active
tags: [bb-plugin, typescript, prompt-engineering, voice, glossary, i18n]
---

# 🔥 Profi Engineer (`bb-plugin-profi-engineer`)

> [English](README.md) · [Русский](README.ru.md)

> Personal engineering translator, specialist roles catalog, saved prompts library, learning glossary, and live voice partner in BB's right sidebar.

Describe what you need in plain words, half-baked drafts, voice notes, or screenshots. Profi Engineer reads your main thread on the left, switches into the exact craft role needed, explains technical replies without jargon, and hands you a ready-to-send prompt card in one click.

![Profi Engineer — Roles Catalog & Right Sidebar](screenshots/roles-catalog.png)

## Quick Start

Install directly from GitHub via the BB CLI:

```sh
bb plugin install https://github.com/VKirill/bb-plugin-profi-engineer.git
```

Open any thread (or the **New Thread** screen), click **🔥 Profi Engineer** in the right panel (or press `⌘ J`), or pick **Profi Engineer** from the composer `+` menu.

## Key Capabilities

| Feature | What it does |
| --- | --- |
| **💬 Right-Sidebar Companion, Shared History & Composer Bridge** | Native BB `<ThreadChat variant="compact" />` with 3-group searchable **Profi chats** history (**This chat / This section / Whole project**, full project pagination without a 200-chat cap, fast cached reopen, and inline **Archive** with confirmation), silent exclusive 1:1 rebinding across threads with transactional rollback and Lead-run conflict protection, non-automatic 1-click **Continue with this Profi** banner after sending/inserting a card prompt into a new left chat, plus `+ → Profi Engineer` and `Send → To Engineer` composer handoffs. |
| **🧭 Copilot "Nearby" Mode (`Off / Watch / Lead`)** | Switch between passive chat (**Off**), **Watch** (automatically relays each completed left-chat turn invisibly to your open Profi chat on the right, batching turns while Profi is busy), and **Lead** (6-step `explore → plan → improve → implement → verify → commit` cycle with `route-proposal` confirmation cards and `aif-chat` handoff). |
| **⭐ Saved Prompts Library (`Prompts`)** | Store reusable prompts via UI, card save (`⭐`), or agent tools (`profi_save_prompt`, `profi_list_prompts`); send to the left chat, current Profi chat, or a clean new dialog. |
| **🎭 Cross-Project Roles Catalog (`Roles`)** | Two-stage chat-blind Role Scout compiles timeless quality criteria, red flags, and anchor craft terms, merges duplicates automatically, and activates any role in 1 click. |
| **🃏 Interactive Prompt Cards** | Style galleries with 16:9 previews & lightbox, term pickers (`≤ 4` overload guard), before/after diffs, critic scores, tabbed footers (Prompt / New / Repeat), and 1-click insert/send with draft undo. |
| **📚 Async Personal Glossary (`Glossary`)** | Fast background model extracts and deduplicates craft terms across domains, highlights new vs review words, and adapts explanations as you mark terms `✓ Known`. |
| **📞 Gemini Live Voice + Screen Share** | Real-time voice call with screen sharing over `/live-ws` using short-lived ephemeral tokens (keys stay on the server), plus optional 1-click Gemini 3.8 TTS on cards. |
| **🌐 EN / RU & Responsive Layout** | Full English/Russian UI (`Auto / English / Русский`) and `@container` responsive layout for desktop sidebars and mobile screens. |

## Example Workflow

1. Type a rough draft in the left composer (for example: *"Make the hero feel cleaner and less cluttered, like a modern SaaS page"*).
2. Click the **Send** dropdown → **To Engineer** (or open **🔥 Profi Engineer** and tap **✨ Pick craft terms for my next reply**).
3. Review the interactive card: pick 2–3 craft terms or a visual mockup option, then click **→ Put in left input** or **⚡ Send left** (with instant **↩ Restore draft** undo).

## Screenshots

| Specialist Roles Catalog | Live Role & Session Passport | Personal Learning Glossary |
| --- | --- | --- |
| ![Roles Catalog](screenshots/roles-catalog.png) | ![Role Passport](screenshots/passport-rubric.png) | ![Personal Glossary](screenshots/glossary-mastery.png) |

---

## Documentation

| Guide | Description |
| --- | --- |
| [Getting Started](docs/getting-started.md) | Installation, 1-minute settings setup, composer entry points, and configuration |
| [Features & Workflow](docs/features.md) | 4 sidebar tabs, Two-Stage Role Scout, interactive cards, and Gemini Live voice |
| [Architecture & Development](docs/architecture.md) | Plugin runtimes, Structured Modules, RPC/tools, security invariants, and testing |
| [Product & UX Spec (RU)](docs/SPEC.md) | Russian product concept, bidirectional translator design, and card system |

## License

MIT © Kirill Vechkasov
