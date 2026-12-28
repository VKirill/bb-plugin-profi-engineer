[← Features & Workflow](features.md) · [Back to README](../README.md) · [Product & UX Spec (RU) →](SPEC.md)

# Architecture & Development

This reference describes the runtime architecture, module layout, contracts, security invariants, and local verification workflow for contributors working on `bb-plugin-profi-engineer`.

## Runtime Overview

Profi Engineer runs across two BB plugin runtimes declared in `package.json` (no `bb.host` runtime):

| Runtime | Entry Point | Responsibilities |
| --- | --- | --- |
| **Server** | `server.ts` | 45 typed RPC methods (`rpcContract`), 6 companion agent tools, `/live-ws` Gemini Live WebSocket relay, `bb.experimental_hooks.on("message.dispatch")` (captures `profi-card-send` into `continue-offer:*`, always returns `proceed`), `thread.idle`/`thread.failed`/`thread.archived`/`thread.deleted` listeners for async glossary, Role Scout, companion cleanup & Copilot Watch/Lead workers, KV & SQLite persistence, Wikimedia image search, Gemini token/TTS adapters, `env-catalog` + `0600` secret resolution, and `aif-chat` `handoffLaunchPlan` gateway. |
| **App (Browser)** | `app.tsx` | Registers BB UI slots (`experimental_tab`, `experimental_newThreadPanelAction`, `experimental_threadAction`, `composer.customize`, `messageDirective`, `settingsSection`), hosts the 4-tab sidebar (`SidebarHeaderBar` with 3-group searchable «Profi chats» history and inline archive confirmation, `ContinueProfiBanner`, `LeadConflictBanner`, live `companion-target-store.ts`), Copilot `Off`/`Watch`/`Lead` UI (`CopilotModeSwitcher`, `LeadProgressBar`, `RouteProposalCard` with cross-scope guard), live voice WebSocket/Audio/Screen client, and main-composer bridge. |
| **Skill** | `skills/profi-engineer/SKILL.md` | Bundled companion methodology skill attached to companion threads. |

## Module Structure

The codebase follows **Structured Modules — Technical Layers** under gradual migration (see [`.ai-factory/ARCHITECTURE.md`](../.ai-factory/ARCHITECTURE.md)):

- **Active feature modules (`src/modules/`):**
  - `src/modules/background-workers/` — shared hidden worker runner with timeout, cancellation, token invalidation, and guaranteed thread cleanup.
  - `src/modules/companion/` — main-thread reader, paginated project discovery via `offset` (no 200 cap) with a 15s invalidated per-project cache, durable companion & `continue-offer:*` repositories, exclusive 1:1 rebinding (`withRebindLock`, `companion-owner:*` with `bindingEpoch`, transactional rollback on mid-transfer failure, silent switch with deferred hidden `agent-only` rebind notice, Watch/Lead detach guards), `archiveCompanion` (with Lead conflict guard), 3-group history grouping (`this-thread` / `this-section` / `whole-project`), `bb.agents.configure` routing, `SidebarHeaderBar` («Profi chats» / «Чаты Профи» + inline archive) / `ContinueProfiBanner` / `LeadConflictBanner` UI, and live card target store (`companion-target-store.ts`).
  - `src/modules/composer-bridge/` — scope resolution, TTL-bounded handoff queue (`HANDOFF_TTL_MS`), native sidebar opening, and Compose redirect recovery.
  - `src/modules/copilot/` — Copilot "Nearby" mode (`Off` / `Watch` / `Lead`), `copilot:mode:*`, `copilot:state:*`, `copilot:activation:*` & `copilot:shared-handoff:*` KV persistence, invisible `agent-only` Watch right-chat turn relay, Lead 6-step cycle (`explore → plan → improve → implement → verify → commit`), `route-proposal` card, and `aif-chat` `handoffLaunchPlan` integration.
  - `src/modules/glossary/` — SQLite-backed personal glossary repository (`bb.storage.database()` + `bb.storage.migrate()`, table `glossary_terms`) with automatic idempotent one-time migration from legacy KV `glossary:v1`.
  - `src/modules/i18n/` — typed EN/RU dictionary (`t()`, `formatLineUnit`), BB DOM & browser locale detection, and `useLocale()` hook.
  - `src/modules/prompts/` — Saved Prompts Library models, normalization, `prompts:v1` KV repository, and `PromptsLibraryTab`.
  - `src/modules/session-brief/` — Two-Stage Role Scout prompt/parser services, domain mastery calculator, stem/token role similarity & cross-breeding, `PersonaPassportPopover`, and `RolesCatalogTab`.
- **Legacy root & flat `src/` files:** `server.ts`, `app.tsx`, `app.css`, and flat helpers (`src/contract.ts`, `src/client-contract.ts`, `src/events.ts`, `src/types.ts`, `src/event-parser.ts`, `src/prompts.ts`, `src/smart-actions.ts`, `src/gemini.ts`, `src/visuals.ts`, `src/glossary-extractor.ts`, `src/live-draft.ts`, `src/live-call.ts`, `src/cards.tsx`, `src/glossary.tsx`, `src/settings.tsx`) remain in place and migrate incrementally when touched.

All new features belong in `src/modules/<module>/` (`index.ts`, `models/`, `server/{handlers,services,repositories}/`, `ui/`).

## Contracts & Agent Tools

### Dual RPC Contract (Zero-Zod Browser Bundle)

- **Server (`src/contract.ts`):** full Zod 4 validation across 45 RPC methods (31 original: `getPrefs`, `setPrefs`, `listSetupOptions`, `getCompanion`, `listCompanions`, `selectCompanion`, `startCompanion`, `resetCompanion`, `syncMainDraft`, `getCard`, `createLiveSession`, `synthesizeTts`, `searchTermImage`, `getPersona`, `setPersona`, `prepareSessionBrief`, `getDomainMastery`, `listRoles`, `selectSavedRole`, `deleteSavedRole`, `consolidateRoles`, `listGlossary`, `toggleGlossaryMastered`, `deleteGlossaryTerm`, `updateGlossaryTerm`, `recordGlossaryUse`, `listPrompts`, `savePrompt`, `deletePrompt`, `togglePromptPinned`, `recordPromptUse`; 8 Copilot methods: `getCopilotState`, `setCopilotMode`, `dismissCopilotHint`, `checkCopilotDraft`, `confirmCopilotProposal`, `rejectCopilotProposal`, `setLeadStage`, `getCopilotProposalStatus`; `autofillPrompt` and `importGlossary`; 3 continue-offer methods: `getContinueOffer`, `registerContinueOffer`, `dismissContinueOffer`; plus `archiveCompanion`).
- **Client (`src/client-contract.ts`):** zero-dependency Standard Schema V1 pass-through for the 13 read queries used by `experimental_useRpcQuery` (10 original + `getCopilotState` + `getCopilotProposalStatus` + `getContinueOffer`). Never import `zod` at runtime in `app.tsx` or `src/**/*.tsx` — this keeps ~198 KB of Zod out of `dist/app.js`.

### Companion Agent Tools

| Tool Name | Purpose |
| --- | --- |
| `profi_read_main_thread` | Paginates backward over main-thread events and includes live synced left-composer drafts |
| `profi_emit_card` | Validates and persists an interactive card (`style-gallery`, `term-picker`, `before-after`, `visual-card`, `prompt-bridge`, `critic`), triggers async glossary enrichment |
| `profi_set_persona` | Updates the active specialist role/domain/focus (blocked when user pinned a `manual` role) |
| `profi_save_prompt` | Saves or deduplicates a reusable prompt into `prompts:v1` with `source: "agent"` |
| `profi_list_prompts` | Lists saved prompts so the companion can reuse or reference existing templates |
| `profi_propose_launch` | Creates a Lead-mode launch proposal (`route-proposal` card) for explicit user confirmation before launching in the left thread, a new thread, or handing off to `aif-chat` |

## Persistence (BB KV & Local Secrets)

| Key / Path | Owner | Purpose |
| --- | --- | --- |
| `prefs` | `settings` | Normalized `ProfiPrefs` (never stores raw API keys) |
| `<dataDir>/secrets.json` (`0600`) | `settings` | Optional manual fallback Gemini API key |
| `companion:<scopeKey>` | `companion` | Active companion thread ID per main thread or new-thread scope |
| `companion-owner:<companionThreadId>` | `companion` | Exclusive 1:1 reverse-binding index with `bindingEpoch`, lazily hydrated from legacy v1.5.1 `companion:*` + metadata |
| `continue-offer:<scopeKey>` | `companion` | 24h TTL non-automatic "Continue with this Profi" offer created when a card prompt is sent/inserted into a new left chat |
| `history:<scopeKey>` | `companion` | Per-scope companion history index (merged with full offset-paginated project discovery; no 200-item display cap) |
| `card:<cardId>` | `cards` | Persisted `ProfiCardPayload` rendered by `ProfiCardDirective` |
| `persona:<scopeKey>` | `persona` | Active `PersonaLens` (`auto` or `manual`) |
| `data.db` (`glossary_terms`) | `glossary` | Plugin SQLite table (`bb.storage.database()`) storing unlimited cross-domain glossary items with `mastered` state (auto-migrated from legacy KV `glossary:v1`) |
| `roles:v1` | `session-brief` | Cross-project `StoredRoleProfile[]` catalog with criteria, red flags, and aliases |
| `rubric:<roleKey>` | `session-brief` | Cached Stage 2 chat-blind rubrics keyed by normalized `{ role, domain }` |
| `prompts:v1` | `prompts` | Bounded (`<= 200`) saved prompts (`user` and `agent` sources) |
| `copilot:mode:<scopeKey>` | `copilot` | Compatibility mirror. Read only for legacy snapshots without `modeCommitted`. |
| `copilot:state:<scopeKey>` | `copilot` | Atomic mode and state snapshot, including draft-check hint, Watch pending relay queue & relayed turn keys, Lead cycle, launch proposals and left-thread event cursors. |
| `copilot:activation:<threadId>:<queuedMessageId>` | `copilot` | Queued Lead instruction and its original scope. Remove only after confirmed deletion, dispatch or cancellation. |
| `copilot:shared-handoff:<threadId>` | `copilot` | Require an exact task ID for shared Handoff targets, even after restart or history trimming. |

## Security & Isolation Invariants

1. **Strict secret isolation:** Gemini API keys never leave the server, are never saved in KV, and are never logged. Live calls mint short-lived ephemeral tokens and proxy through `/live-ws` (`{ auth: "local" }`).
2. **Companion & worker lifecycle, silent rebinding, transactional rollback & fail-closed ownership:** **Durable companion threads** spawn with `visibility: "hidden"` and **omit** `lifecycleOwnerThreadId`, `parentThreadId`, and `sourceThreadId` so they survive archiving/deleting their original left thread. Pre-update v1.5.1 companions retain their original lifecycle owner with a soft UI warning badge when moved because BB Core forbids clearing `lifecycleOwnerThreadId` (HTTP 400), cascades archive onto hidden `fork`s via `sourceThreadId`, and restricts `experimental_import` to deleted threads (HTTP 409), so no copy button is offered. **Ephemeral background workers** (glossary, Role Scout, rubric, prompt-autofill, Lead summary) continue to spawn with `lifecycleOwnerThreadId` so short-lived workers auto-clean. `listCompanions` paginates across the project via `offset` (no 200 cap) with a 15s invalidated per-project cache. `selectCompanion` verifies ownership metadata, serializes exclusive 1:1 rebinding via `withRebindLock`, rolls back transactionally on mid-transfer failure, switches silently (zero `threads.send`; deferred hidden `agent-only` `rebindNotice` attaches to the next `startCompanion` / `Watch` turn, `profi_read_main_thread`, and `bb.agents.configure` — note BB SDK `0.6.255` limitation that `ThreadChat` / `message.dispatch` cannot amend input on an already-warm direct `<ThreadChat />` session), and fails closed on metadata errors. `archiveCompanion` enforces Lead conflict guards, detaches bindings/Watch queues, invalidates caches, and fails closed on worker/metadata errors.
3. **Two-stage information barrier:** Stage 2 rubric compilation receives `{ role, domain }` only — never raw chat history.
4. **Untrusted content & HTML safety:** all untrusted text placed inside XML prompt boundaries goes through `escapeBoundaryTag`; all `mockupHtml` passes through `wrapMockupHtml` (strips `<script>` tags) inside sandboxed iframes.
5. **Manual persona protection:** `profi_set_persona`, `profi_emit_card`, and automatic Role Scout runs never overwrite a `manual` pinned `PersonaLens`.
6. **Structured diagnostics & privacy:** background workers and services log with structured `bb.log` prefixes (`[background-workers]`, `[companion.*]`, `[companion.rebind]`, `[copilot.watch]`, `[copilot.lead]`, `[server.continue-offer]`) and never log API keys, tokens, or full user private drafts. Hidden worker threads enforce timeouts, cancellation, token invalidation, and guaranteed cleanup.

## Development & Verification Commands

Server and pure shared files use explicit `.ts` extensions on relative imports (`allowImportingTsExtensions: true`) so Node executes tests directly without a transpile step:

```sh
npm run typecheck    # tsc --noEmit
npm test             # node --experimental-strip-types --test src/*.test.ts (276 tests across 8 files: 30 profi + 165 copilot + 10 prompts-autofill + 1 prompts-markdown + 18 watch-relay + 13 watch-mandate + 4 glossary-db + 35 shared-companion-history)
npm run build        # npm run typecheck && npm test && bb plugin build .
```

## See Also

- [Getting Started](getting-started.md) — installation and plugin configuration
- [Features & Workflow](features.md) — user-facing behavior of tabs, cards, and live voice
- [Product & UX Spec (RU)](SPEC.md) — Russian product specification
