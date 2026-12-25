## What you get

**Profi Engineer** is a personal engineering translator, role mentor, and live voice partner sitting in BB's right sidebar. Describe what you want in plain words, paste a screenshot, or dictate by voice — Profi Engineer reads your main chat on the left, picks the right specialist role, teaches you the exact craft terms, and builds ready-to-send prompts with one-click insert or send.

- **Plain-language → Pro prompt cards**: interactive visual style galleries (with full-screen lightbox previews), term pickers, before/after diffs, and ruthless critic reviews that insert or send directly into the left composer with undo protection.
- **Cross-project Specialist Roles Catalog (`🎭 Roles`)**: a fast background model compiles timeless, industry-standard operational rubrics (quality criteria, red flags, anchor craft terms) through a two-stage chat-blind information barrier. Every compiled or hand-edited role is saved globally so you can activate any specialist in a new chat or project in one click.
- **Personal Auto-Glossary (`📚 Glossary`)**: deduplicated cross-domain dictionary enriched asynchronously after each reply. New terms appear on top, already-known terms appear below for spaced reinforcement, and marking terms `✓ Known` adapts how deeply the assistant explains future replies.
- **Gemini Live voice + screen-share calls**: talk to your engineering partner in real time while sharing your screen. API keys stay strictly on the server via ephemeral tokens and a local WebSocket relay (`/live-ws`); optional 1-click Gemini 3.8 TTS reads explanations aloud.
- **Multilingual UI (EN / RU)**: automatic detection from BB/browser language plus an explicit `Auto / English / Русский` switcher in Settings, while the assistant always replies in the language you write in.

## Requirements

- BB `>= 0.51.0` with any configured LLM provider for the companion chat (synced with BB's default model or pinned separately in Settings).
- Optional fast background model (e.g. Gemini 4 Hydrogen or DeepSeek Flash) for automatic role rubrics and async glossary enrichment.
- Optional Google Gemini API key (resolved via BB `env-catalog` or saved locally on the server with `0600` permissions) for Gemini Live voice calls and card TTS playback.
