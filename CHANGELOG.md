# Changelog

All notable changes to `bb-plugin-profi-engineer` are documented in this file.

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
