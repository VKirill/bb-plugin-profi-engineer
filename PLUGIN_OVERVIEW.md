## What you get

**Profi Engineer** is a personal engineering translator, specialist roles catalog, saved prompts library, and live voice partner sitting in BB's right sidebar. Describe what you want in plain words, paste a screenshot, or dictate by voice — Profi Engineer reads your main chat on the left, picks the right craft role, teaches you exact terminology, and builds ready-to-send prompts with one-click insert or send.

- **Copilot "Nearby" mode (`Off` / `Watch` / `Lead`)**: toggle per left chat (defaults to `Off` and persists across reloads). In `Watch`, a fast background observer checks completed replies or an explicit `Check before sending` draft click and shows a thin bar above the left composer (`Insert` appends without erasing your draft, `Discuss on right`, `Dismiss`). In `Lead`, Profi guides `explore → plan → improve → implement → verify → commit` from the right chat, proposes routes (`self`, left chat, new chat, or `aif-chat` Handoff) with confirmation buttons, and returns plain-language summaries.
- **Plain-language → Pro prompt cards**: interactive visual style galleries (with 16:9 previews and full-screen lightbox), term pickers (`≤ 4` guard), before/after diffs, critic reviews, and compact tabbed footers (`Prompt` / `New words` / `Repeat`) that insert or send directly into the left composer with draft undo.
- **Native composer menus (`+` and `Send → To Engineer`)**: open Profi Engineer from an empty composer in one click or send a rough draft straight from the main input to the right sidebar without leaving your workflow.
- **Saved Prompts Library (`⭐ Prompts`)**: keep reusable prompts at hand (added manually, starred from any Profi card, or saved by agents via `profi_save_prompt` / `profi_list_prompts`) and dispatch them to the left chat, current Profi dialog, or a clean new dialog.
- **Cross-project Specialist Roles Catalog (`🎭 Roles`)**: a fast background model compiles timeless operational rubrics (quality criteria, red flags, anchor craft terms) through a two-stage chat-blind information barrier, merges duplicate role phrasings mathematically, and activates any specialist across projects in one click.
- **Personal Auto-Glossary (`📚 Glossary`)**: deduplicated cross-domain dictionary enriched asynchronously after each reply. Marking terms `✓ Known` adapts how deeply the assistant explains future replies.
- **Gemini Live voice + screen-share calls**: talk to your engineering partner in real time while sharing your screen. API keys stay strictly on the server via ephemeral tokens and a local WebSocket relay (`/live-ws`); optional 1-click Gemini 3.8 TTS reads explanations aloud.
- **Multilingual UI (EN / RU)**: automatic detection from BB/browser language plus an explicit `Auto / English / Русский` switcher in Settings, while the assistant always replies in the language you write in.

## Requirements

- BB `>= 0.51.0` (`@get-bb/plugin-sdk >= 0.6.216`) with any configured LLM provider for the companion chat (synced with BB's default model or pinned separately in Settings).
- Optional fast background model (e.g. Gemini 4 Hydrogen or DeepSeek Flash on `low` reasoning) for Watch mode observer hints, automatic two-stage role rubrics, and async glossary enrichment.
- Optional `aif-chat` plugin (`bb-plugin-aif-helper`) for launching existing plan files via Handoff in `Lead` mode (hidden automatically when `aif-chat` is not installed).
- Optional Google Gemini API key (resolved via BB `env-catalog` or saved locally on the server with `0600` permissions) for Gemini Live voice calls and card TTS playback.
