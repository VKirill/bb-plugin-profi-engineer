[Back to README](../README.md) · [Features & Workflow →](features.md)

# Getting Started

This guide covers installing **Profi Engineer**, configuring models and optional Gemini Live voice keys, and opening the sidebar from any BB workspace.

## Prerequisites

- **BB:** version `>= 0.51.0` (`@get-bb/plugin-sdk >= 0.6.216`).
- **Any configured LLM provider in BB:** used by the right-sidebar companion chat (synced with BB's active model by default).
- **Optional fast background model:** recommended for instant role rubrics and async glossary extraction (for example `Gemini 4 Hydrogen` or `DeepSeek Flash` on `low` reasoning).
- **Optional Google Gemini API key:** required only for Gemini Live voice + screen-share calls and 1-click card TTS audio.

## Installation

Install the plugin from GitHub using the BB CLI:

```sh
bb plugin install https://github.com/VKirill/bb-plugin-profi-engineer.git
```

For local development from a cloned repository:

```sh
npm install
npm run build
```

## Opening Profi Engineer

You can open the companion sidebar in four ways:

1. **Thread header button:** click **🔥 Profi Engineer** in the top-right thread header (or toggle the right panel with `⌘ J`).
2. **New Thread screen:** click **🔥 Profi Engineer** in the right panel action bar to design your first prompt before starting a main chat.
3. **Composer `+` menu:** open the `+` menu inside any composer and choose **Profi Engineer** to jump straight into the native right sidebar.
4. **Composer `Send` dropdown:** write a rough draft in the left composer and select **Send → To Engineer** to hand your draft over to Profi Engineer without sending it to the main coding agent.

## 1-Minute Setup

Click **⚙** in the Profi Engineer sidebar header (or open **Settings → Profi Engineer** in BB) to configure five sections:

| Setting | Default | What it controls |
| --- | --- | --- |
| **Interface language (`uiLocale`)** | `auto` | UI language (`Auto`, `English`, or `Русский`). The assistant always replies in the language you type or speak. |
| **Text assistant (`providerId` / `model` / `reasoningLevel`)** | Synced with BB | Starter model for new Profi Engineer companion dialogs. Click **Sync with BB** to follow BB's active model. |
| **Fast background model (`glossaryProviderId` / `glossaryModel`)** | Off | Powers two background loops: pre-warming the two-stage Role Scout rubric and extracting deduplicated glossary terms after each card. |
| **Draft-check fast model (`copilotProviderId` / `copilotModel` / `copilotReasoningLevel`)** | Fallback to glossary fast model | Fast model used **only** for the on-click «Check before sending» button in `Watch` mode (automatic Watch turn relays to the right chat use Profi's main model). Falls back to the glossary fast model when unset. |
| **My profile (`userProfile`)** | Empty (max 600 chars) | Persistent 2–3 line bio (who you are, how you prefer explanations, non-negotiables) injected into every session. |
| **Gemini API key (`geminiKeyCatalog` / manual fallback)** | `GEMINI_API_KEY_AISTUDIO` | Secret name in BB `env-catalog`, or a manual fallback key saved locally on the server with `0600` permissions. Keys never leave the server. |
| **Live voice model (`liveModel`)** | `gemini-3.8-live` | Model for `/live-ws` calls (`gemini-3.8-live`, `gemini-4-live`, `gemini-3.8-live-extended-thinking`, `gemini-2.5-flash-native-audio-latest`). |
| **Voice (`voiceName`)** | `Charon` | Google voice for live calls and card TTS (`Charon`, `Fenrir`, `Puck`, `Kore`, `Aoede`). |
| **Auto-open on New Thread (`autoOpenOnNewThread`)** | `false` | Automatically opens the Profi Engineer sidebar whenever you open the New Thread screen. |
| **Voice call send mode (`defaultSendMode`)** | `draft` | `draft` places voice prompts into the left composer for review; `send` dispatches immediately when you say go. |
| **Main chat read depth (`contextMessagesLimit`)** | `12` | Number of recent main-thread messages read by `profi_read_main_thread` (`5`, `12`, `25`, `50`, or `100`). |

### Gemini Key Resolution Order

When starting a Gemini Live call or synthesizing card TTS, the server resolves the Gemini API key in this strict order:

1. BB **`env-catalog`** plugin RPC (`env_get_value` for the selected `geminiKeyCatalog` entry).
2. Local server fallback file `<pluginDataDir>/secrets.json` (`0600` permissions, never stored in BB KV).
3. Server environment variables (`GEMINI_API_KEY_AISTUDIO`, then `GEMINI_API_KEY`).

## Verify Your Setup

1. Open any BB thread and click **🔥 Profi Engineer**.
2. Tap **💡 Just explain the latest left reply** (or type a plain-language goal on a New Thread).
3. Confirm that Profi Engineer responds with an interactive card and that **→ Put in left input** inserts the assembled prompt into the left composer with an **↩ Restore draft** option.

## See Also

- [Features & Workflow](features.md) — deep dive into the 4 sidebar tabs, interactive cards, and live voice calls
- [Architecture & Development](architecture.md) — module layout, RPC contracts, security invariants, and test commands
- [Product & UX Spec (RU)](SPEC.md) — original Russian specification and design rationale
