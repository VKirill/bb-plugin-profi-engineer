import type { CopilotRoute, LeadStage } from "./modules/copilot/models/types.ts";

export type SendMode = "draft" | "send";

export type UiLocalePref = "auto" | "en" | "ru";

export type GeminiVoiceName = "Charon" | "Puck" | "Fenrir" | "Kore" | "Aoede";

export type GeminiLiveModel =
  | "gemini-3.8-live"
  | "gemini-4-live"
  | "gemini-3.8-live-extended-thinking"
  | "gemini-2.5-flash-native-audio-latest";

export interface ProfiPrefs {
  /** Provider ID for the right-side companion ThreadChat (empty = synced with BB default). */
  providerId: string;
  /** Model ID for the right-side companion ThreadChat (empty = synced with BB default). */
  model: string;
  /** Reasoning level for the right-side companion ThreadChat (empty = synced with BB default). */
  reasoningLevel: string;
  /** Optional fast background model provider for async glossary extraction (empty = off, main model writes glossary). */
  glossaryProviderId: string;
  /** Optional fast background model ID for async glossary extraction (e.g. Gemini 4 Hydrogen). */
  glossaryModel: string;
  /** Reasoning level for the async glossary extractor (defaults to "low" when enabled). */
  glossaryReasoningLevel: string;
  /** Optional fast observer model provider for Copilot Watch mode (empty = inherit glossary fast model). */
  copilotProviderId: string;
  /** Optional fast observer model ID for Copilot Watch mode (empty = inherit glossary fast model). */
  copilotModel: string;
  /** Reasoning level for the Copilot Watch observer model (defaults to "low"). */
  copilotReasoningLevel: string;
  /** Persistent user profile injected into every session (who you are, preferred explanation style, non-negotiables). */
  userProfile: string;
  /** Env Catalog secret name for Gemini API key (used for Live Voice + TTS). */
  geminiKeyCatalog: string;
  /** Whether a manual fallback key is stored in plugin secrets (never sent raw to UI). */
  hasManualGeminiKey: boolean;
  /** Live Voice model (bidiGenerateContent). */
  liveModel: GeminiLiveModel;
  /** Voice name for Gemini Live & TTS explanations. */
  voiceName: GeminiVoiceName;
  /** Auto-open right sidebar on New Thread screen. */
  autoOpenOnNewThread: boolean;
  /** Default action when engineer pushes a prompt to the main chat. */
  defaultSendMode: SendMode;
  /** How many recent messages to read from the main thread (5..20). */
  contextMessagesLimit: number;
  /** Maximum messages Profi may auto-send to the left chat during one Watch mandate (1..200, default 30). */
  watchMandateMaxMessages: number;
  /** Interface language preference ("auto" detects from BB/browser). */
  uiLocale: UiLocalePref;
}

export const DEFAULT_WATCH_MANDATE_MAX_MESSAGES = 30;
export const MIN_WATCH_MANDATE_MAX_MESSAGES = 1;
export const MAX_WATCH_MANDATE_MAX_MESSAGES = 200;

export const DEFAULT_PREFS: ProfiPrefs = {
  providerId: "",
  model: "",
  reasoningLevel: "",
  glossaryProviderId: "",
  glossaryModel: "",
  glossaryReasoningLevel: "low",
  copilotProviderId: "",
  copilotModel: "",
  copilotReasoningLevel: "low",
  userProfile: "",
  geminiKeyCatalog: "GEMINI_API_KEY_AISTUDIO",
  hasManualGeminiKey: false,
  liveModel: "gemini-3.8-live",
  voiceName: "Charon",
  autoOpenOnNewThread: false,
  defaultSendMode: "draft",
  contextMessagesLimit: 12,
  watchMandateMaxMessages: DEFAULT_WATCH_MANDATE_MAX_MESSAGES,
  uiLocale: "auto",
};

export const LIVE_MODELS: readonly { id: GeminiLiveModel; label: string }[] = [
  { id: "gemini-3.8-live", label: "Gemini 3.8 Live (рекомендуется)" },
  { id: "gemini-4-live", label: "Gemini 4 Live" },
  { id: "gemini-3.8-live-extended-thinking", label: "Gemini 3.8 Live · Thinking" },
  { id: "gemini-2.5-flash-native-audio-latest", label: "Gemini 2.5 Flash Native Audio" },
];

export const GEMINI_VOICES: readonly { id: GeminiVoiceName; label: string }[] = [
  { id: "Charon", label: "Charon — спокойный мужской (рекомендуется)" },
  { id: "Fenrir", label: "Fenrir — глубокий уверенный мужской" },
  { id: "Puck", label: "Puck — живой энергичный мужской" },
  { id: "Kore", label: "Kore — чёткий женский" },
  { id: "Aoede", label: "Aoede — мягкий женский" },
];

const VALID_LIVE_MODELS = new Set<string>(LIVE_MODELS.map((m) => m.id));
const VALID_VOICES = new Set<string>(GEMINI_VOICES.map((v) => v.id));

/** Field-by-field safe normalization so schema evolution never wipes user settings. */
export function normalizePrefs(raw: Record<string, unknown> | null | undefined, hasManualKey = false): ProfiPrefs {
  const src = raw && typeof raw === "object" ? raw : {};
  const providerId = typeof src.providerId === "string" ? src.providerId.trim() : DEFAULT_PREFS.providerId;
  const model = typeof src.model === "string" ? src.model.trim() : DEFAULT_PREFS.model;
  const reasoningLevel = typeof src.reasoningLevel === "string" ? src.reasoningLevel.trim() : DEFAULT_PREFS.reasoningLevel;
  const glossaryProviderId =
    typeof src.glossaryProviderId === "string" ? src.glossaryProviderId.trim() : DEFAULT_PREFS.glossaryProviderId;
  const glossaryModel =
    typeof src.glossaryModel === "string" ? src.glossaryModel.trim() : DEFAULT_PREFS.glossaryModel;
  const glossaryReasoningLevel =
    typeof src.glossaryReasoningLevel === "string" && src.glossaryReasoningLevel.trim()
      ? src.glossaryReasoningLevel.trim()
      : DEFAULT_PREFS.glossaryReasoningLevel;
  const copilotProviderId =
    typeof src.copilotProviderId === "string" ? src.copilotProviderId.trim() : DEFAULT_PREFS.copilotProviderId;
  const copilotModel =
    typeof src.copilotModel === "string" ? src.copilotModel.trim() : DEFAULT_PREFS.copilotModel;
  const copilotReasoningLevel =
    typeof src.copilotReasoningLevel === "string" && src.copilotReasoningLevel.trim()
      ? src.copilotReasoningLevel.trim()
      : DEFAULT_PREFS.copilotReasoningLevel;
  const userProfile =
    typeof src.userProfile === "string" ? src.userProfile.trim().slice(0, 600) : DEFAULT_PREFS.userProfile;
  const geminiKeyCatalog =
    typeof src.geminiKeyCatalog === "string" ? src.geminiKeyCatalog.trim() : DEFAULT_PREFS.geminiKeyCatalog;
  const liveModel =
    typeof src.liveModel === "string" && VALID_LIVE_MODELS.has(src.liveModel)
      ? (src.liveModel as GeminiLiveModel)
      : DEFAULT_PREFS.liveModel;
  const voiceName =
    typeof src.voiceName === "string" && VALID_VOICES.has(src.voiceName)
      ? (src.voiceName as GeminiVoiceName)
      : DEFAULT_PREFS.voiceName;
  const autoOpenOnNewThread =
    typeof src.autoOpenOnNewThread === "boolean" ? src.autoOpenOnNewThread : DEFAULT_PREFS.autoOpenOnNewThread;
  const defaultSendMode: SendMode =
    src.defaultSendMode === "send" || src.defaultSendMode === "draft"
      ? src.defaultSendMode
      : DEFAULT_PREFS.defaultSendMode;
  const limitNum = typeof src.contextMessagesLimit === "number" ? Math.round(src.contextMessagesLimit) : DEFAULT_PREFS.contextMessagesLimit;
  const contextMessagesLimit = Number.isFinite(limitNum) && limitNum >= 1 ? limitNum : DEFAULT_PREFS.contextMessagesLimit;
  const rawMandateLimit =
    typeof src.watchMandateMaxMessages === "number"
      ? Math.round(src.watchMandateMaxMessages)
      : DEFAULT_WATCH_MANDATE_MAX_MESSAGES;
  const watchMandateMaxMessages = Number.isFinite(rawMandateLimit)
    ? Math.max(MIN_WATCH_MANDATE_MAX_MESSAGES, Math.min(MAX_WATCH_MANDATE_MAX_MESSAGES, rawMandateLimit))
    : DEFAULT_WATCH_MANDATE_MAX_MESSAGES;
  const uiLocale: UiLocalePref =
    src.uiLocale === "en" || src.uiLocale === "ru" || src.uiLocale === "auto"
      ? src.uiLocale
      : DEFAULT_PREFS.uiLocale;

  return {
    providerId,
    model,
    reasoningLevel,
    glossaryProviderId,
    glossaryModel,
    glossaryReasoningLevel,
    copilotProviderId,
    copilotModel,
    copilotReasoningLevel,
    userProfile,
    geminiKeyCatalog,
    hasManualGeminiKey: hasManualKey,
    liveModel,
    voiceName,
    autoOpenOnNewThread,
    defaultSendMode,
    contextMessagesLimit,
    watchMandateMaxMessages,
    uiLocale,
  };
}

export interface PersonaLens {
  /** "auto" = chosen dynamically by the agent or Pre-Flight Scout; "manual" = pinned by the user. */
  mode: "auto" | "manual";
  /** Human-readable specialist title (e.g. "Архитектор систем", "Прораб отделочных работ"). */
  role: string;
  /** Broad shelf name for grouping terms in the personal glossary (e.g. "Архитектура", "Ремонт и отделка"). */
  domain: string;
  /** 1-2 line craft vocabulary & standards focus injected into the companion's lens. */
  vocabularyFocus: string;
  /** Concrete observable criteria of "done well" in this craft (replaces theatrical role-play). */
  qualityCriteria?: string[];
  /** Common traps, risks, or sloppy shortcuts this specialist must catch. */
  redFlags?: string[];
  /** Anchor craft terms that steer high-quality prompts in this domain. */
  craftTerms?: string[];
  /** Compact 2-3 line summary of the left thread compiled by the Pre-Flight Scout. */
  contextSnapshot?: string;
  /** Model label that compiled this operational rubric (e.g. "gemini-4-hydrogen"). */
  compiledBy?: string;
  /** Background rubric compilation status. */
  status?: "loading" | "ready" | "error";
  updatedAt: number;
}

export interface CardGlossaryEntry {
  term: string;
  en?: string;
  /** Plain 1-sentence explanation ("что это"). */
  meaning: string;
  /** Concrete effect or when to say it to an agent ("что делает / зачем говорить"). */
  action?: string;
  /** Optional domain shelf badge (shown on repeat reminders when the term lives in another domain). */
  domain?: string;
}

export interface StoredGlossaryItem extends CardGlossaryEntry {
  id: string;
  domain: string;
  role: string;
  usedCount: number;
  /** User-confirmed mastery flag ("✓ Знаю") used by Explainable User Modeling (ExUM). */
  mastered?: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface TermItem {
  name: string;
  en?: string;
  desc: string;
  recommended?: boolean;
  mockupHtml?: string;
  visualQuery?: string;
  svgKey?: string;
  imageUrl?: string;
  imageCaption?: string;
}

export interface StyleVariant {
  title: string;
  tag?: string;
  desc: string;
  recommended?: boolean;
  /** Compact self-contained HTML+CSS miniature preview (rendered in sandboxed 16:9 iframe). */
  mockupHtml?: string;
  visualQuery?: string;
  svgKey?: string;
  imageUrl?: string;
  imageCaption?: string;
  /** Ready-to-send prompt for this specific visual/style option. */
  prompt: string;
}

export type ProfiCardKind =
  | "style-gallery"
  | "term-picker"
  | "before-after"
  | "visual-card"
  | "prompt-bridge"
  | "critic"
  | "route-proposal";

export interface ProfiCardProposal {
  proposalId: string;
  scopeKey: string;
  route: CopilotRoute;
  stage: LeadStage;
  reason: string;
  prompt?: string;
  planPath?: string;
  planTitle?: string;
  aifChatAvailable?: boolean;
}

export interface ProfiCardPayload {
  id: string;
  kind: ProfiCardKind;
  title: string;
  subtitle?: string;
  /** Linked main thread ID (when emitted from a thread-bound companion) so composer actions target the exact thread. */
  mainThreadId?: string | null;
  /** Active specialist role badge declared by the agent for this card (e.g. "UI/UX-дизайнер", "Прораб"). */
  role?: string;
  /** Domain shelf name used to file glossary items (e.g. "UI и дизайн", "Ремонт и отделка"). */
  domain?: string;
  /** Newly added learning terms from this reply (rendered FIRST in inline C-strip & saved to personal glossary). */
  glossary?: CardGlossaryEntry[];
  /** Already-known terms referenced in this reply (NOT duplicated in global glossary; rendered BELOW new terms for reinforcement). */
  repeatGlossary?: CardGlossaryEntry[];
  /** Async background glossary extractor status when a separate fast model is configured. */
  glossaryStatus?: "loading" | "done" | "error";
  /** Display label of the async glossary extractor model (e.g. "gemini-4-hydrogen"). */
  glossaryModelLabel?: string;
  /** Style gallery variants (2-4 clickable visual options with mini-mockups or photos) */
  variants?: StyleVariant[];
  /** Term picker items */
  terms?: TermItem[];
  /** Prompt template or ready-to-send prompt (supports {{TERMS}} placeholder for term-picker) */
  prompt?: string;
  /** Before / After comparison */
  before?: string;
  after?: string;
  /** Visual card fields */
  svgKey?: string;
  imageUrl?: string;
  imageCaption?: string;
  mockupHtml?: string;
  /** Critic fields */
  score?: number;
  weaknesses?: string[];
  /** Lead-mode route proposal card payload */
  proposal?: ProfiCardProposal;
  /** Optional concise Russian text for on-demand 1-click TTS playback */
  speechText?: string;
  createdAt: number;
}
