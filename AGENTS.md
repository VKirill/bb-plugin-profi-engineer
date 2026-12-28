# AGENTS.md — Profi Engineer (`bb-plugin-profi-engineer`)

> Structural map for AI agents. Keep it factual; update it when the project structure changes. Details live in [`.ai-factory/DESCRIPTION.md`](.ai-factory/DESCRIPTION.md).

## Project Overview

BB plugin («Профи Инженер», v1.6.0) providing a personal dialog, Copilot "Nearby" mode (`Off` / `Watch` / `Lead`), specialist roles catalog, saved prompts library with fast-model auto-fill, learning glossary, and live-voice engineering translator in BB's right sidebar (`<ThreadChat variant="compact" />`). It translates plain-language goals, drafts, screenshots, and reference URLs into structured prompts with exact craft terminology, explains main-agent technical replies simply (with optional 1-click Gemini TTS), pre-warms reusable specialist rubrics through a two-stage Role Scout, relays left-chat turns in Watch mode or leads multi-step work (`explore → plan → improve → implement → verify → commit`) with `aif-chat` handoff, and runs Gemini Live voice + screen-share calls over a server WebSocket relay (`/live-ws`).

## Tech Stack

- **Programming language:** TypeScript 5.7 (`strict: true`, ES2022, ESM `"type": "module"`, `allowImportingTsExtensions: true`)
- **Framework:** BB Plugin SDK (`@get-bb/plugin-sdk` 0.6.255; engines `bb >=0.51.0`, `bbPluginSdk >=0.6.216`), React 19 (`react-jsx`)
- **Architecture:** Structured Modules — Technical Layers (gradual migration; see [`.ai-factory/ARCHITECTURE.md`](.ai-factory/ARCHITECTURE.md))
- **Validation & Contracts:** Zod 4 on server (`src/contract.ts`, 46 RPC methods: 31 original + 8 Copilot + `autofillPrompt` + `importGlossary` + 3 continue-offer methods `getContinueOffer`, `registerContinueOffer`, `dismissContinueOffer` + `archiveCompanion` + `stopWatchMandate`); zero-Zod Standard Schema V1 read contract on client (`src/client-contract.ts`, 13 read queries: 10 original + `getCopilotState`, `getCopilotProposalStatus`, `getContinueOffer`)
- **Storage:** BB KV storage (`prefs`, `companion:*`, `companion-owner:*`, `continue-offer:*`, `history:*`, `card:*`, `persona:*`, `roles:v1`, `rubric:*`, `prompts:v1`, `copilot:mode:*`, `copilot:state:*`, `copilot:mandate:*`, `copilot:activation:*`, `copilot:shared-handoff:*`) + BB plugin SQLite database (`bb.storage.database()`, `glossary_terms` table auto-migrated from legacy `glossary:v1`) + `0600` local fallback secret file
- **External APIs:** Gemini Live (`/live-ws` relay + ephemeral tokens), Gemini TTS (`gemini-3.8-flash-tts`), Wikimedia Commons image search, BB `env-catalog` & `aif-chat` (`handoffLaunchPlan`) plugin RPC
- **Tests:** Node.js built-in test runner (`node --experimental-strip-types --test --test-timeout=15000 src/*.test.ts`, 276 tests across 8 files: 30 in `src/profi.test.ts` + 165 in `src/copilot.test.ts` + 10 in `src/prompts-autofill.test.ts` + 1 in `src/prompts-markdown.test.ts` + 18 in `src/watch-relay.test.ts` + 13 in `src/watch-mandate.test.ts` + 4 in `src/glossary-db.test.ts` + 35 in `src/shared-companion-history.test.ts`)

## Project Structure

```tree
bb-plugin-profi-engineer/
├── server.ts                       # BB server entry: 46 RPC methods, 8 agent tools, /live-ws relay, message.dispatch & thread lifecycle hooks, KV, env-catalog, async workers & Copilot hooks
├── app.tsx                         # BB app entry: sidebar tab, New Thread action, thread action, composer menus/banners, card directive, settings slot
├── app.css                         # Container-query responsive plugin stylesheet (desktop & mobile)
├── assets/icon.svg                 # Plugin branding icon
├── screenshots/                    # Marketplace screenshots (roles catalog, passport rubric, glossary mastery)
├── skills/profi-engineer/SKILL.md  # Bundled companion methodology skill
├── docs/SPEC.md                    # Product & UX specification
├── src/
│   ├── contract.ts                 # Server Zod RPC contract (46 methods)
│   ├── client-contract.ts          # Zero-Zod Standard Schema V1 client read contract (13 queries)
│   ├── events.ts                   # Realtime event constants
│   ├── types.ts                    # Shared types, defaults, normalizePrefs
│   ├── event-parser.ts             # Main-thread event extraction, card validation, boundary tag escaping
│   ├── prompts.ts                  # Companion system instructions builder
│   ├── smart-actions.ts            # Localized smart pull & draft critique action builders
│   ├── gemini.ts                   # Gemini ephemeral token, TTS, live system instructions
│   ├── visuals.ts                  # Built-in SVGs, Wikimedia title relevance filter & search
│   ├── glossary-extractor.ts       # Cross-domain glossary deduplication, partitioning & worker prompts
│   ├── live-draft.ts               # Main-composer targeting, mockup HTML wrapping & live draft state machine
│   ├── live-call.ts                # Browser GeminiLiveCall WebSocket/Audio/Screen client
│   ├── cards.tsx                   # ProfiCardDirective, tabbed card footer, lightbox & interactive card renderers
│   ├── glossary.tsx                # ProfiGlossaryTab UI (mastery toggles & search)
│   ├── settings.tsx                # Lazy-loaded ProfiSettingsSection UI
│   ├── profi.test.ts               # 30 unit & server.ts integration tests
│   ├── copilot.test.ts             # 165 unit & integration tests (background-workers, companion, Copilot Watch/Lead)
│   ├── prompts-autofill.test.ts    # 10 prompt auto-fill tests
│   ├── prompts-markdown.test.ts    # 1 prompt markdown display test
│   ├── watch-relay.test.ts         # 18 Watch invisible relay tests
│   ├── watch-mandate.test.ts       # 13 Watch owner mandate, provenance, dedup, stop, stall & pause tests
│   ├── glossary-db.test.ts         # 4 SQLite glossary repository & migration tests
│   ├── shared-companion-history.test.ts # 35 shared companion history, pagination, silent switch, rollback, archive & continue-offer tests
│   └── modules/                    # Target Structured Modules feature directories
│       ├── background-workers/     # Shared hidden worker runner (timeout, cancellation, token invalidation, guaranteed thread cleanup)
│       ├── companion/              # Main-thread reader, paginated project discovery (offset, 15s invalidated cache), companion & continue-offer repos, exclusive 1:1 rebinding with transactional rollback, silent switch & archiveCompanion, 3-group history, bb.agents.configure routing, SidebarHeaderBar/ContinueProfiBanner/LeadConflictBanner UI & live card target store
│       ├── composer-bridge/        # Native composer '+' & 'Send' menu handoffs, TTL queue, native Compose redirect
│       ├── copilot/                # Nearby mode (Off/Watch/Lead), Watch invisible agent-only relay, Watch owner mandates (`WatchMandateBar`), Lead 6-step cycle, route-proposal & aif-chat handoff
│       ├── glossary/               # SQLite-backed personal glossary repository (bb.storage.database + migrate) with one-time KV migration
│       ├── i18n/                   # Full EN/RU localization dictionary, locale detection & useLocale hook
│       ├── prompts/                # Saved Prompts Library (models, KV repository, PromptsLibraryTab UI)
│       └── session-brief/          # Two-Stage Role Scout, domain mastery, role similarity/cross-breeding, Passport & Roles Catalog UI
└── .ai-factory/                    # AI Factory context (config, description, architecture, rules, skill-context)
```

## Key Entry Points

| File | Purpose |
| --- | --- |
| `server.ts` | Registers `rpcContract` (46 methods), 8 agent tools (`profi_read_main_thread`, `profi_emit_card`, `profi_set_persona`, `profi_save_prompt`, `profi_list_prompts`, `profi_propose_launch`, `profi_manage_watch_mandate`, `profi_send_to_left_thread`), `/live-ws` Gemini Live relay, `bb.experimental_hooks.on("message.dispatch")` (Watch mandate owner-turn provenance, left-chat owner intervention pause, and `profi-card-send` into `continue-offer:*`, always returns `proceed`), `thread.idle`/`thread.failed`/`thread.archived`/`thread.deleted` listeners for async glossary, Role Scout, companion cleanup & Copilot Watch/Lead, KV/SQLite persistence, and secret resolution |
| `app.tsx` | Registers BB slots (`experimental_tab`, `experimental_newThreadPanelAction`, `experimental_threadAction`, `composer.customize`, `messageDirective`, `settingsSection`) and hosts the 4-tab sidebar (`Chat`, `Prompts`, `Roles`, `Glossary`), 3-group searchable «Profi chats» history with inline archive, `ContinueProfiBanner`/`LeadConflictBanner`, `WatchMandateBar`, Copilot mode/progress UI, and live voice call UI |
| `src/contract.ts` & `src/client-contract.ts` | Server Zod RPC contract (46 methods) and zero-Zod browser read contract (13 queries) with matching BB cache tags |
| `src/modules/` | Feature modules (`background-workers`, `companion`, `composer-bridge`, `copilot`, `glossary`, `i18n`, `prompts`, `session-brief`) exposing public APIs via `index.ts` |
| `src/*.test.ts` | 276 unit and `server.ts` integration tests across 8 files (`profi.test.ts`, `copilot.test.ts`, `prompts-autofill.test.ts`, `prompts-markdown.test.ts`, `watch-relay.test.ts`, `watch-mandate.test.ts`, `glossary-db.test.ts`, `shared-companion-history.test.ts`) |
| `package.json` | Manifest (`bb.server`, `bb.app`, `bb.skills`), marketplace metadata, engines, dependencies, and verification scripts |

## Documentation

| Document | Path | Description |
| --- | --- | --- |
| README | [README.md](README.md) | English landing page and quick start |
| Getting Started | [docs/getting-started.md](docs/getting-started.md) | Installation, settings, and Gemini key setup |
| Features & Workflow | [docs/features.md](docs/features.md) | Four tabs, Role Scout, cards, and live voice |
| Architecture & Development | [docs/architecture.md](docs/architecture.md) | Runtimes, modules, RPC, tools, and invariants |
| Product & UX Spec (RU) | [docs/SPEC.md](docs/SPEC.md) | Russian product and UX specification |
| README (RU) | [README.ru.md](README.ru.md) | Russian landing page and quick start |
| Marketplace Overview | [PLUGIN_OVERVIEW.md](PLUGIN_OVERVIEW.md) | Marketplace listing highlights and requirements |
| Companion Skill | [skills/profi-engineer/SKILL.md](skills/profi-engineer/SKILL.md) | Bundled companion methodology skill |

## Commands

```sh
npm run typecheck    # tsc --noEmit
npm test             # node --experimental-strip-types --test src/*.test.ts
npm run build        # npm run typecheck && npm test && bb plugin build .
```

## Plugin-Specific Invariants & Gotchas

- **Gradual Structured Modules migration:** Do not move existing root/flat `src/` files without a dedicated migration task; place all **new** features under `src/modules/<module>/` (`index.ts`, `models/`, `server/{handlers,services,repositories}/`, `ui/`).
- **Zero-Zod browser bundle:** Never import `zod` at runtime in `app.tsx` or `src/**/*.tsx`; keep `src/client-contract.ts` in sync with `src/contract.ts` read methods and cache tags.
- **Strict secret isolation:** Gemini API keys resolve from `env-catalog` → `0600` local file → server env and never leave the server; Gemini Live connects via `/live-ws` (`{ auth: "local" }`) using ephemeral tokens.
- **Companion & worker thread lifecycle:** **Durable companion threads** are spawned with `visibility: "hidden"` and **omit** `lifecycleOwnerThreadId`, `parentThreadId`, and `sourceThreadId` so they survive archiving/deleting their original left thread. Pre-update v1.5.1 companions retain their original lifecycle owner with a soft UI warning badge when moved (BB Core forbids clearing `lifecycleOwnerThreadId` via HTTP 400, cascades archive onto hidden `fork`s via `sourceThreadId`, and restricts `experimental_import` to deleted threads via HTTP 409, so no copy button is offered). **Ephemeral background workers** (glossary, Role Scout, rubric, prompt-autofill, Lead summary) continue to spawn with `lifecycleOwnerThreadId` so short-lived workers auto-clean. `listCompanions` paginates across the project via `offset` (no 200 cap) with a 15s invalidated per-project cache. `selectCompanion` enforces strict ownership, serializes exclusive 1:1 rebinding via `withRebindLock` (`companion-owner:<companionThreadId>` with `bindingEpoch`), rolls back transactionally on mid-transfer failure, switches silently (no unsolicited LLM turn; deferred hidden `agent-only` `rebindNotice` attaches to the next `startCompanion` / `Watch` turn, `profi_read_main_thread`, and `bb.agents.configure` — note BB SDK `0.6.255` cannot amend input on an already-warm direct `<ThreadChat />` session via `message.dispatch`), and fails closed on metadata errors. `archiveCompanion` enforces Lead conflict guards, detaches bindings/Watch queues, invalidates caches, and fails closed on worker/metadata errors.
- **Two-stage information barrier:** Role Scout Stage 2 rubric compilation must stay strictly chat-blind (`{ role, domain }` only) so one-off chat details never leak into cross-project role rubrics.
- **Untrusted content safety:** Escape untrusted text inside XML boundary tags (`escapeBoundaryTag`) and wrap all `mockupHtml` through `wrapMockupHtml` (strips `<script>` tags) inside sandboxed iframes.
- **Manual persona pin protection:** Agent calls (`profi_set_persona`, `profi_emit_card`) and automatic Role Scout runs must never overwrite a user's `manual` pinned `PersonaLens`.
- **Diagnostics & privacy invariants:** Structured `bb.log` prefixes (`[background-workers]`, `[companion.*]`, `[companion.rebind]`, `[copilot.watch]`, `[copilot.lead]`, `[server.continue-offer]`) must never log API keys, tokens, or full user private drafts.
- **Relative `.ts` imports on server:** Server-side and shared pure files keep `.ts` extensions on relative imports so `node --experimental-strip-types --test` runs directly.

## AI Context Files

| File | Purpose |
| --- | --- |
| `AGENTS.md` | This structural map for AI agents |
| `.ai-factory/DESCRIPTION.md` | Project specification, tech stack, capabilities, and entry points |
| `.ai-factory/ARCHITECTURE.md` | Structured Modules (Technical Layers) architecture, target layout, dependency rules, and gradual migration policy |
| `.ai-factory/rules/base.md` | Detected coding conventions, security invariants, and testing standards |
| `.ai-factory/config.yaml` | AI Factory settings (UI `ru`, artifacts `en`, base branch `main`, `skip_push_after_commit: true`, `strict_base_update: false`) |

## Agent Rules

- Decompose sequential git operations into clear, separate commands when checking out or updating branches rather than chaining risky operations blindly:
  - Incorrect: `git checkout main && git pull`
  - Correct: First `git checkout main`, then `git pull origin main`
