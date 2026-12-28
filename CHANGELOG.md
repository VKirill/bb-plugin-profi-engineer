# Changelog

All notable changes to `bb-plugin-profi-engineer` are documented in this file.

## [1.6.0] - 2026-12-28

### Added
- **Shared project-wide Profi companion history (`src/modules/companion/`):**
  - Searchable 3-group «Чаты Профи» / `Profi chats` history popover (`This chat`, `This section`, `Whole project`) paginated across the entire project via `offset` (no 200-thread cap) with a 15-second invalidated cache and inline «В архив» / `Archive` confirmation (`archiveCompanion` RPC).
  - Durable ownerless companion threads (`visibility: "hidden"` without `lifecycleOwnerThreadId`, `parentThreadId`, or `sourceThreadId`) that survive archiving/deleting their original left chat, with exclusive 1:1 rebinding (`companion-owner:<companionThreadId>` + `bindingEpoch`), transactional rollback on mid-transfer failure, silent switching (deferred `rebindNotice` delivered via `steer` on active turns, `startCompanion`, `Watch`, `profi_read_main_thread`, and `bb.agents.configure`), and Lead conflict protection (`LeadConflictBanner` with starter-draft preservation when edited).
  - «Продолжить с этим Профи» / `Continue with this Profi` banner (`ContinueProfiBanner`, `continue-offer:*` KV + `message.dispatch` `profi-card-send` capture) when a prompt sent from Profi opens a new left chat.
- **Watch mode owner mandates («доведи до конца», `src/modules/copilot/`):**
  - Owner-initiated Watch mandates (`profi_manage_watch_mandate`: `start`, `pause`, `resume`, `complete`, `stop`) and dedicated signed left-chat delivery tool (`profi_send_to_left_thread` with `[Профи · по поручению владельца]` / `[Profi · on owner's behalf]`), allowing Profi to drive a multi-step left-chat task to completion with at most 1 message per left reply and crash/reload duplicate protection.
  - Strict server-side turn provenance via `message.dispatch` (`initiator === "user" && senderThreadId === null && origin === null && originPluginId === null`), single-use turn authority bound to `(scopeKey, mainThreadId, bindingEpoch)`, mixed-queue safety (captures only owner row text, strips `allowedSensitiveActions`), and rejection of Watch relays, `bb thread tell`, system turns, other plugins, and `join-turn` steers.
  - `WatchMandateBar` at the top of the right sidebar showing status, goal, owner request text, `sent / max` counter, and immediate «Остановить» / `Stop` button (`stopWatchMandate` RPC with fail-closed left-queue cancellation).
  - Configurable message cap in Settings (`watchMandateMaxMessages`, 1–200, default 30).
  - Automatic pause & stall prevention on owner left-chat intervention (`owner_intervened`), left-chat errors (`left_failed`), manual stop (`left_interrupted`), send errors (`send_failed`), companion rebind/archive, Watch-off, one-time right-chat notices for `interaction.pending` forms/approvals (without pausing), and trigger advancement on direct `bb thread tell`.
- Expanded test suite to **276 tests** across 8 files (`src/shared-companion-history.test.ts` + `src/watch-mandate.test.ts`).

## [1.5.1] - 2026-12-28

### Added
- **SQLite personal glossary (`src/modules/glossary/`):** migrated `glossary:v1` from BB KV storage (which hit the 256 KB value cap at ~496 terms) to the plugin's own SQLite database (`bb.storage.database()` + append-only `bb.storage.migrate()`, table `glossary_terms`), with one-time transactional idempotent migration preserving all existing terms without a 500-item limit and deleting legacy `glossary:v1` only after SQLite commit.
- **Native Markdown rendering in Saved Prompts (`src/modules/prompts/`):** prompt cards and notes now render through BB's native `Markdown` component with theme-safe typography (headings, nested lists, code fences, tables, blockquotes, `<details>`), automatic angle-bracket placeholder preservation (`<впиши модель...>`, `<model>`, `<file_path>`) outside code blocks and inline code, a bounded scrollable preview (`220px`), and an Edit/Preview toggle in the prompt form.

### Changed
- **Invisible Watch («Слежу») auto-relay:** Watch mode now delivers left-chat turn relays solely via `visibility: "agent-only"` so no extra incoming bubble clutters the right chat timeline while Profi still replies directly.
- **Cleaner UI across Prompts, Roles, Glossary & Settings:** removed the «Проверить перед отправкой» banner above the left composer, the separate `2b` draft-check fast-model setting, the «показать / свернуть» prompt toggle, usage counter chips (`1×`, `🧬 ×N`), and raw model-name chips (`deepseek-v4.1-flash`) on role cards and passport.

### Fixed
- **Watch relay missing owner text (`(без текста)`) and duplicate `bb thread tell` relays:** switched left-turn reading (`readLatestLeftTurn`) and right-chat direct-tell / loop detection (`hasDirectTellFromLeftToCompanion`, `isCompanionAutoRelayLoop`) from unfiltered 25–30 event queries to server-filtered `types` queries with `beforeSeq` pagination (`ev.seq ?? ev.sequence`), preventing high-volume streaming delta events from pushing out `client/turn/requested`. Also skips `visibility: "agent-only"` input parts (e.g. `hindsight-memory`) and represents `localImage` screenshots cleanly instead of `(без текста)`.
- **Watch relay hardening:** re-checks `mode === "watch"` immediately before `bb.sdk.threads.send` and schedules backoff retry instead of dropping queued turns on transient `getCompanionId` lookup failures.
- Expanded the test suite to **227 tests** (`src/glossary-db.test.ts`, `src/prompts-markdown.test.ts`, and new `src/watch-relay.test.ts` regressions).

## [1.5.0] - 2026-12-28

### Added
- **Saved Prompts auto-fill (`src/modules/prompts/`):** the Prompts form now puts the prompt text field first as the only required input, with optional title, category, and note fields marked as auto-filled. Saving creates the prompt immediately with a temporary title derived from the first words and runs a background worker on the configured fast model to fill empty fields (reusing existing categories, matching the prompt language, and never overwriting manual fields or prompt text). Includes live «Заполняю…» / `Filling…` indicator, a manual «Заполнить автоматически» / `Auto-fill` retry button for failed or older prompts, edit-form diff payloads so in-flight autofill is never clobbered, synchronous double-click deduplication, and localized default category (`General` / `Общее`) on cards and filters.
- **Reworked Watch («Слежу») mode (`src/modules/copilot/`):** finished left-chat turns now relay automatically once to the linked right Profi chat as a compact 1-line visible header (`👁️ Автопередача…` / `👁️ Auto-relay…`) plus an `agent-only` escaped untrusted-data payload with explicit message author attribution (`owner` / `agent` / `system`). Accumulates turns while the right chat is busy (with a 96 KB UTF-8 KV byte budget safely below BB's 256 KB cap), flushes on settle or right-chat switch, retries transient errors with exponential backoff, preserves head + tail on long text truncation (`8,000` reply / `2,400` incoming chars), prevents loops and duplicates when the left agent already sent a direct `bb thread tell` (including tells after the final text), and strips queued turn texts from client state RPCs. Explicit `Check before sending` remains click-only with a neutral «Подсказка» / `Hint` badge.
- Added `--test-timeout=15000` to `npm test` and expanded the test suite to **219 tests** (`src/prompts-autofill.test.ts`, `src/watch-relay.test.ts`, `src/copilot.test.ts`, `src/profi.test.ts`).

### Fixed
- **Strict JSON RPC results (`Lead` cancel & `Stop tracking`):** removed explicit `undefined` keys from `rejectCopilotProposal`, `confirmCopilotProposal`, and `getCopilotProposalStatus` responses so cancelling or stopping tracking no longer triggers red client RPC serialization errors; enforced strict JSON checks globally across all mock RPC calls in tests.
- **Pause notice deduplication & timezone-independent `retryAfter`:** track delivered pause episodes in memory when KV persistence fails, render `retryAfter` as localized relative time (independent of server timezone), and humanize `manualReview.handoffReason` labels.
- **Atomic Watch mode activation:** capture the pre-Watch turn baseline before persisting mode so enabling Watch emits a single KV write and single realtime notification.

## [1.4.2] - 2026-12-27

### Fixed
- **Lead Handoff (`aif-chat`) contract & pause lifecycle:** read real `handoffStatus` task `id` (`rec.taskId ?? rec.id`), `block` (`blockedReason`, `gateBlockers`, `retryAfter`), `manualReview`, and string `question`; settle on `"verified"` and `"done"` (naming owner acceptance as the needed decision on `"done"`, with zero duplicate summary on subsequent `"verified"`); handle `"blocked_external"`, `"stopped"`, and `manualReview.required` as resumable pauses (`awaiting_decision` / «Ждёт решения» / `Needs decision`) with a single localized notice per continuous pause, exponential backoff on send failure, continuous polling across reloads, and a «Больше не следить» / `Stop tracking` exit action that frees the chat without stopping Handoff.
- **Route proposal card:** removed duplicate `reason` text from `route-proposal` card headers.
- **Watch mode «Скрыть» (`Dismiss`):** hide the hint bar optimistically on click, refetch immediately on success, and restore the bar if the RPC fails.
- Added 11 regression tests in `src/copilot.test.ts` (191 total tests).

## [1.4.1] - 2026-12-27

### Changed
- Removed numeric count badges from the top sidebar tabs (`Prompts`, `Roles`, `Glossary`) and dropped the three eager background count queries from the header shell.

## [1.4.0] - 2026-12-27

### Added
- **Copilot "Nearby" mode (`src/modules/copilot/`):** per-left-chat `Off / Watch / Lead` mode switcher persisted across reloads (defaults to `Off`, zero model calls when `Off`).
- **Watch mode (`Слежу`):** fast background observer triggered after left-thread replies (`thread.idle`) or explicit click on `Check before sending` (never on keystrokes). Emits silent-by-default deduplicated `risk` / `correction` / `tip` hints in a thin bar above the left composer with `Insert` (appends via `composer.insert` without erasing or submitting drafts), `Discuss on right`, and `Dismiss`. Cancels stale checks when a new user message is sent and skips hidden/service/Profi threads.
- **Lead mode (`Веду`):** guides `explore → plan → improve → implement → verify → commit` from the right sidebar with a live stage progress bar, `profi_propose_launch` tool + confirmation-gated `route-proposal` cards (`self`, `left-thread`, `new-thread`, or `aif-chat` Handoff via `bb.sdk.plugins.callRpc`), idempotent double-click protection, restart-safe recovery, and plain-language 3-part return summaries. Automatically hides only the Handoff route when `aif-chat` is not installed.
- **Observer model settings & EN/RU localization:** dedicated observer fast-model selector in Settings (inherits the glossary fast model when unset) and full English/Russian copy across Copilot UI.
- **150 new unit & integration tests** in `src/copilot.test.ts` (180 total tests).

### Changed
- **Modular server & UI refactoring:** extracted shared hidden background worker runner (`src/modules/background-workers/`, migrating glossary, brief classifier, and blind rubric compiler), companion lifecycle/history/main-thread reader/agent configuration (`src/modules/companion/`), and `SidebarHeaderBar` UI while preserving all existing RPC names, agent tools, and KV keys.
- Updated project documentation (`README.md`, `README.ru.md`, `PLUGIN_OVERVIEW.md`, `AGENTS.md`, `docs/`, `skills/profi-engineer/SKILL.md`).

## [1.3.5] - 2026-12-26

### Fixed
- Keep pending native right-sidebar open armed until destination `panel.openTab` succeeds.
