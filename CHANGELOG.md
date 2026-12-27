# Changelog

All notable changes to `bb-plugin-profi-engineer` are documented in this file.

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
