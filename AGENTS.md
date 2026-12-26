# AGENTS.md — Profi Engineer (`bb-plugin-profi-engineer`)

> Structural map for AI agents. Keep it factual; update it when the project structure changes. Details live in [`.ai-factory/DESCRIPTION.md`](.ai-factory/DESCRIPTION.md).

## Project Overview

BB plugin («Профи Инженер») providing a personal dialog and live-voice engineering translator in BB's right sidebar (`<ThreadChat variant="compact" />`). It translates plain-language goals, screenshots, and reference URLs into structured prompts with exact craft terminology, explains main-agent technical replies in plain Russian (with optional 1-click Gemini TTS), runs Gemini Live voice + screen-share calls over a server WebSocket relay (`/live-ws`), adapts its specialist lens dynamically, and maintains a personal cross-domain glossary.

## Tech Stack

- **Programming language:** TypeScript 5.7 (`strict: true`, ES2022, ESM `"type": "module"`, `allowImportingTsExtensions: true`)
- **Framework:** BB Plugin SDK (`@get-bb/plugin-sdk` 0.6.255; engines `bb >=0.51.0`, `bbPluginSdk >=0.6.216`), React 19 (`react-jsx`)
- **Architecture:** Structured Modules (Technical Layer) target architecture with gradual migration (see [`.ai-factory/ARCHITECTURE.md`](.ai-factory/ARCHITECTURE.md))
- **Validation & Contracts:** Zod 4 on server (`src/contract.ts`); zero-Zod Standard Schema V1 read contract on client (`src/client-contract.ts`)
- **Storage:** BB KV storage (`prefs`, `companion:*`, `history:*`, `card:*`, `persona:*`, `glossary:v1`) + `0600` local fallback secret file
- **External APIs:** Gemini Live (`/live-ws` relay + ephemeral tokens), Gemini TTS (`gemini-3.8-flash-tts`), Wikimedia Commons image search, BB `env-catalog` plugin RPC
- **Tests:** Node.js built-in test runner (`node --experimental-strip-types --test src/*.test.ts`)

## Project Structure

```tree
bb-plugin-profi-engineer/
├── server.ts                       # BB server entry: RPC, 3 agent tools, /live-ws relay, KV, env-catalog, async glossary worker
├── app.tsx                         # BB app entry: sidebar tab, New Thread action, thread action, card directive, settings slot
├── app.css                         # Plugin styles
├── assets/icon.svg                 # Plugin branding icon
├── skills/profi-engineer/SKILL.md  # Bundled companion methodology skill
├── docs/SPEC.md                    # Product & UX specification
├── src/                            # Current flat helpers & tests (new features go in src/modules/<module>/)
│   ├── contract.ts                 # Server Zod RPC contract
│   ├── client-contract.ts          # Zero-Zod Standard Schema V1 client read contract
│   ├── events.ts                   # Realtime event constants
│   ├── types.ts                    # Shared types, defaults, normalizePrefs
│   ├── event-parser.ts             # Main-thread event extraction, card validation, boundary tag escaping
│   ├── prompts.ts                  # Companion system instructions builder
│   ├── smart-actions.ts            # Smart pull & draft critique action builders
│   ├── gemini.ts                   # Gemini ephemeral token, TTS, live system instructions
│   ├── visuals.ts                  # Built-in SVGs, Wikimedia title relevance filter & search
│   ├── glossary-extractor.ts       # Cross-domain glossary deduplication, partitioning & worker prompts
│   ├── live-draft.ts               # Main-composer targeting, mockup HTML wrapping & live draft state machine
│   ├── live-call.ts                # Browser GeminiLiveCall WebSocket/Audio/Screen client
│   ├── cards.tsx                   # ProfiCardDirective & interactive card renderers
│   ├── glossary.tsx                # ProfiGlossaryTab UI
│   ├── settings.tsx                # Lazy-loaded ProfiSettingsSection UI
│   ├── modules/prompts/            # Saved Prompts Library module (models, KV repository, UI tab)
│   └── profi.test.ts               # Unit & server.ts integration test suite
└── .ai-factory/                    # AI Factory context (config, description, architecture, rules)
```

## Key Entry Points

| File | Purpose |
| --- | --- |
| `server.ts` | Registers `rpcContract`, tools (`profi_read_main_thread`, `profi_emit_card`, `profi_set_persona`, `profi_save_prompt`, `profi_list_prompts`), `/live-ws` Gemini Live relay, `thread.idle`/`thread.failed` async glossary hooks, KV persistence, and secret resolution |
| `app.tsx` | Registers BB slots (`experimental_tab`, `experimental_newThreadPanelAction`, `experimental_threadAction`, `messageDirective`, `settingsSection`) and hosts `<ThreadChat variant="compact" />` + live voice call UI |
| `src/contract.ts` & `src/client-contract.ts` | Server Zod RPC contract and zero-Zod browser read contract with matching BB cache tags |
| `src/profi.test.ts` | Unit and `server.ts` integration tests covering contracts, safety guards, live draft state, ownership, and async glossary worker |
| `package.json` | Manifest (`bb.server`, `bb.app`, `bb.skills`), engines, dependencies, and verification scripts |

## Commands

```sh
npm run typecheck    # tsc --noEmit
npm test             # node --experimental-strip-types --test src/*.test.ts
npm run build        # npm run typecheck && npm test && bb plugin build .
```

## Plugin-Specific Invariants & Gotchas

- **Gradual Structured Modules migration:** Do not move existing root/flat `src/` files without a dedicated migration task; place all **new** features under `src/modules/<module>/` (`index.ts`, `models/`, `server/{handlers,services,repositories}/`, `ui/`).
- **Zero-Zod browser bundle:** Never import `zod` at runtime in `app.tsx` or `src/*.tsx`; keep `src/client-contract.ts` in sync with `src/contract.ts` read methods and cache tags.
- **Strict secret isolation:** Gemini API keys resolve from `env-catalog` → `0600` local file → server env and never leave the server; Gemini Live connects via `/live-ws` (`{ auth: "local" }`) using ephemeral tokens.
- **Companion thread isolation:** Spawn companion threads with `lifecycleOwnerThreadId` (never `parentThreadId`); `selectCompanion` enforces strict ownership and fails closed on metadata errors.
- **Untrusted content safety:** Escape untrusted text inside XML boundary tags (`escapeBoundaryTag`) and wrap all `mockupHtml` through `wrapMockupHtml` (strips `<script>` tags) inside sandboxed iframes.
- **Manual persona pin protection:** Agent calls (`profi_set_persona`, `profi_emit_card`) must never overwrite a user's `manual` pinned `PersonaLens`.
- **Relative `.ts` imports on server:** Server-side files keep `.ts` extensions on relative imports so `node --experimental-strip-types --test` runs directly.

## AI Context Files

| File | Purpose |
| --- | --- |
| [AGENTS.md](AGENTS.md) | This structural map for AI agents |
| [.ai-factory/DESCRIPTION.md](.ai-factory/DESCRIPTION.md) | Project specification, tech stack, capabilities, and entry points |
| [.ai-factory/ARCHITECTURE.md](.ai-factory/ARCHITECTURE.md) | Structured Modules (Technical Layer) architecture, target layout, dependency rules, and gradual migration policy |
| [.ai-factory/rules/base.md](.ai-factory/rules/base.md) | Detected coding conventions, security invariants, and testing standards |
| [.ai-factory/config.yaml](.ai-factory/config.yaml) | AI Factory settings (UI `ru`, artifacts `en`, base branch `main`, `skip_push_after_commit: true`, `strict_base_update: false`) |
