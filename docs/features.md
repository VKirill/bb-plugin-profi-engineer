[← Getting Started](getting-started.md) · [Back to README](../README.md) · [Architecture & Development →](architecture.md)

# Features & Workflow

Profi Engineer organizes its right sidebar into four tabs (**Chat**, **Prompts**, **Roles**, **Glossary**), paired with a live Role Passport popover and optional Gemini Live voice calls.

## 1. Companion Chat (`Chat`)

The **Chat** tab embeds BB's native `<ThreadChat variant="compact" />` running inside a durable hidden companion thread (`visibility: "hidden"`, omitting `lifecycleOwnerThreadId`, `parentThreadId`, and `sourceThreadId`) so your Profi dialogs survive archiving or deleting the original left chat.

- **Zero clutter on the left:** exploratory brainstorming, reference URLs, screenshots, and plain-language explanations stay on the right until you explicitly push a prompt left.
- **Draft detection:** if you have an unsent draft in the left composer, Profi Engineer surfaces a draft spotlight banner and offers **🧪 Critique my draft ruthlessly**.
- **Starter quick actions:**
  - **💡 Just explain the latest left reply** — translates the main agent's technical reply into plain language.
  - **✨ Pick craft terms for my next reply** — runs Reverse Glossary to surface 2–4 exact craft terms.
  - **🎨 Pick a visual style (3–4 options)** — generates a visual style gallery with sandboxed HTML/CSS previews.
  - **🧪 Critique my draft / task ruthlessly** — scores weaknesses and suggests concrete improvements.
- **Shared 3-group searchable «Profi chats» history (`🕒`), silent 1:1 rebinding & inline archive:**
  - Open **Profi chats** (`Чаты Профи`) to browse and filter all past Profi dialogs across **This chat**, **This section** (native BB `sectionId`; omitted when the chat is unsectioned), and **Whole project** — discovered via full `offset` pagination (no 200-chat cap) with a 15s invalidated per-project cache for fast reopen. Each row shows its title, localized timestamp, currently bound left chat, and an inline **Archive** (`В архив`) action with confirmation (`archiveCompanion` RPC, guarded against active Lead runs). Background workers, archived threads, and dialogs from other projects are excluded.
  - Selecting a Profi dialog performs a **silent switch** (no unsolicited Profi reply) that binds it exclusively 1:1 to the active left chat with transactional rollback on mid-transfer failure, preserves its history entry on the previous left thread, attaches a deferred one-shot hidden `agent-only` rebind notice to the next `startCompanion` / `Watch` turn, `profi_read_main_thread`, and `bb.agents.configure`, cleans up pending Watch turns / queued BB messages on detach, and live re-targets historical cards in that dialog to the new left chat.
  - If a Lead run is active on the current or source scope, Profi asks for explicit confirmation (**Wait for result** vs **Stop tracking & move/start fresh/archive**) before detaching. Legacy v1.5.1 pre-update companions retain their original lifecycle owner and show a soft warning badge when moved (BB Core forbids clearing `lifecycleOwnerThreadId` [HTTP 400], cascades archive onto hidden `fork`s via `sourceThreadId`, and restricts `experimental_import` to deleted threads [HTTP 409], so no copy button is offered).
  - Click **+ New** to start a clean dialog while preserving previous history.
- **Continue with this Profi banner:** after you send or insert a card prompt into a new left chat, Profi offers a non-automatic 1-click **Continue with this Profi** banner (24h TTL) to rebind that Profi dialog to the new left chat on demand.

## 2. Interactive Prompt Cards (`profi-card`)

The companion agent emits structured cards via the `profi_emit_card` tool. Every card renders natively in BB's theme with a compact tabbed footer (**📄 Prompt**, **✨ New words**, **↺ Repeat**), **⭐ Save to favorite prompts**, **→ Put in left input**, **⚡ Send left**, and **↩ Restore draft** undo protection.

| Card Kind | Purpose | Key UI Controls |
| --- | --- | --- |
| `style-gallery` | Compare 2–4 visual or architectural directions | 16:9 scaled sandboxed HTML/CSS mockups (`wrapMockupHtml`), full-screen lightbox (`←` / `→` / `Esc`), 1-click option select |
| `term-picker` | Reverse Glossary craft-term selector | Interactive checkboxes, `≤ 4` overload indicator (`optimal` vs `too many`), built-in SVG diagrams or Wikimedia photo references |
| `before-after` | Contrast weak vs sharp wording or layout | Side-by-side **Before** / **After** panels plus assembled prompt |
| `visual-card` | Explain a concept or show a draft screen | Built-in SVG, Wikimedia reference photo, or sandboxed HTML/CSS mockup iframe |
| `prompt-bridge` | Final ready-to-send prompt with optional explanation | Plain-language summary, optional 1-click **▶ Listen to explanation** (Gemini 3.8 TTS), prompt preview & send actions |
| `critic` | Honest critique of a draft or agent reply | Numeric score (`/ 10`), concrete weak spots, and fix-oriented prompt |
| `route-proposal` | Lead-mode execution launch proposal (`profi_propose_launch`) | Target route (`self`, `left-thread`, `new-thread`, `handoff`), cross-scope guard against stale proposals from another left chat, summary, and explicit **Confirm** / **Cancel** controls |

## 3. Saved Prompts Library (`Prompts`)

Keep your reusable prompts across all projects in the **Prompts** tab (`prompts:v1`):

- **Three ways to save:** add prompts manually (`+ Prompt`), star any Profi card (`⭐`), or ask the companion agent to save/list prompts (`profi_save_prompt`, `profi_list_prompts`).
- **Pinning & search:** pin go-to prompts to the top and filter by title, body, category, or note.
- **Flexible dispatch:**
  - **← To left chat** — inserts directly into the active left composer (or copies to clipboard if no left composer is open).
  - **To Profi Engineer** — sends into the current Profi Engineer dialog (keeping history).
  - **▾ → To clean chat** — starts a brand-new Profi Engineer dialog (`forceFresh`) without old history.

## 4. Specialist Roles Catalog & Two-Stage Role Scout (`Roles`)

Profi Engineer adapts its engineering lens automatically or lets you pin any profession (software architect, renovation foreman, video editor, lawyer, etc.).

### Two-Stage Information Barrier

When a fast background model is configured, the Role Scout separates chat context from professional standards:

```mermaid
flowchart LR
  C[Left chat + draft] --> S1["Stage 1: Classifier\n{ role, domain, contextSnapshot }"]
  S1 -->|"role + domain ONLY (chat-blind)"| S2["Stage 2: Rubric Compiler\nQuality criteria, red flags, anchor terms"]
  S2 --> R["Global Roles Catalog (roles:v1)"]
```

- **Stage 1** reads the left chat strictly to classify `{ role, domain, contextSnapshot }`.
- **Stage 2** is strictly **chat-blind**: it receives only `{ role, domain }` and compiles timeless industry quality criteria, red flags, and anchor craft terms so one-off bugs never pollute reusable role rubrics.

### Catalog Management & Role Consolidation

- **Role Passport popover:** click the active role pill in the sidebar to inspect or hand-edit criteria, red flags, anchor terms, your domain mastery level, and your personal profile — or pin a role manually (manual pins are never overwritten by agents or automatic scout runs).
- **Mathematical similarity & cross-breeding:** paraphrased role names are matched by stem/token similarity and progressively merged into richer profiles; click **🧬 Merge duplicates** in the **Roles** tab to consolidate existing entries on demand.

## 5. Async Personal Glossary (`Glossary`)

Every time a card is emitted (and a fast background model is enabled), an async background worker extracts craft terms without slowing down the main reply:

- Deduplicates terms across all domains and abbreviations in the plugin's SQLite database (`glossary_terms`, migrated automatically from legacy `glossary:v1`).
- Displays **New words** separately from **Repeat** reinforcement words in the card footer.
- Lets you mark terms **✓ Known** / **○ Learning** (`toggleGlossaryMastered`) — your domain mastery summary is injected into future sessions so Profi Engineer stops over-explaining vocabulary you already know.
- Includes 1-click **→ Insert left** to inject any saved term straight into the main composer.

## 6. Live Voice + Screen Share (Gemini Live)

Click **📞 Call** in the sidebar header to talk with Profi Engineer in real time:

- **Audio + optional screen share:** toggle **🎙 Mic** and **🖥 Screen** during the call.
- **Live drafting into the left composer:** Profi Engineer drafts or submits prompts into the exact left composer while preserving your original draft across multiple voice drafts (`LiveDraftState`).
- **Server-relayed security:** the server mints a short-lived ephemeral token and proxies `/live-ws` (`{ auth: "local" }`) to Google so your Gemini API key never reaches the browser.

## 7. Copilot "Nearby" Mode (`Off / Watch / Lead`)

Switch the per-thread mode pill in the sidebar header (`CopilotModeSwitcher`) to control how actively Profi Engineer works alongside the main thread:

- **Off:** standard passive companion — replies only when you ask.
- **Watch:** when a linked Profi chat is open on the right, each completed left-chat turn (owner message + agent reply) is automatically relayed to the right chat once using Profi's regular model in `agent-only` visibility (so no extra incoming bubble clutters the right chat) while passing the full escaped turn data so Profi replies with what was done, what is unverified or doubtful, and what to answer next (or 1 short line for trivial turns). If no right chat exists, nothing is sent and no new chat is created; if Profi is busy, turns batch into one message once Profi finishes.
- **Lead:** guides complex work through a 6-step engineering cycle (`explore → plan → improve → implement → verify → commit`) tracked in `LeadProgressBar`. Before launching execution in the left thread, a new thread, or handing off a plan to `aif-chat` (`handoffLaunchPlan`), the companion calls `profi_propose_launch` to emit a `route-proposal` card requiring explicit user confirmation.

## See Also

- [Getting Started](getting-started.md) — installation, settings table, and Gemini key resolution order
- [Architecture & Development](architecture.md) — internal modules, RPC contracts, agent tools, and tests
- [Product & UX Spec (RU)](SPEC.md) — Russian product specification
