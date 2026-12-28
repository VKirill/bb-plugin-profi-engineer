import type { PluginAgentConfigurationContext } from "@get-bb/plugin-sdk";
import type { ExtractedMessage } from "../../../event-parser.ts";
import type { MainThreadContextStatus } from "../../../gemini.ts";
import type { PersonaLens, ProfiPrefs, StoredGlossaryItem } from "../../../types.ts";

export const COMPANION_PREFIX = "companion:";
export const HISTORY_PREFIX = "history:";
export const CONTINUE_OFFER_PREFIX = "continue-offer:";
export const COMPANION_OWNER_PREFIX = "companion-owner:";
export const CONTINUE_OFFER_TTL_MS = 24 * 60 * 60 * 1000;
export const COMPANION_LOG = "[companion]";
export const COMPANION_REBIND_LOG = "[companion.rebind]";
export const MAX_HISTORY_ENTRIES = 200;
export const MAX_COMPANION_CACHE = 200;
export const EVENT_PAGE_SIZE = 100;
export const MAX_EVENT_PAGES = 5;

export const GLOSSARY_WORKER_TITLE_PREFIX = "📚 Словарь · ";
export const BRIEF_SCOUT_TITLE_PREFIX = "🧭 Бриф · ";
export const RUBRIC_SCOUT_TITLE_PREFIX = "📐 Рубрика · ";
export const WATCH_WORKER_TITLE_PREFIX = "👁️ Watch · ";
export const LEAD_SUMMARY_WORKER_TITLE_PREFIX = "📋 Итог · ";
export const PROMPT_AUTOFILL_WORKER_TITLE_PREFIX = "✨ Промпт · ";

export type CompanionHistoryGroup = "this-thread" | "this-section" | "whole-project";

export interface CompanionOwnerBinding {
  companionThreadId: string;
  scopeKey: string;
  mainThreadId: string | null;
  projectId: string | null;
  sectionId: string | null;
  bindingEpoch: number;
  updatedAt: number;
}

export interface RebindNoticeMetadata {
  fromScopeKey: string | null;
  fromMainThreadId: string | null;
  toScopeKey: string;
  toMainThreadId: string | null;
  toMainTitle?: string | null;
  rebindAt: number;
  deliveredAt?: number;
}

export type LeadConflictAction = "stop-tracking";

export interface LeadBlockingRunSummary {
  proposalId: string;
  scopeKey: string;
  mainThreadId?: string | null;
  stage: string;
  route: string;
  status: string;
  title?: string;
  handoffTaskId?: string;
}

export interface ContinueOffer {
  scopeKey: string;
  companionThreadId: string;
  companionTitle: string;
  sourceScopeKey?: string | null;
  cardId?: string | null;
  createdAt: number;
  expiresAt: number;
}

export interface StoredHistoryEntry {
  id: string;
  title: string;
  createdAt: number;
  updatedAt?: number;
  projectId?: string | null;
  sectionId?: string | null;
}

export interface CompanionSummary {
  id: string;
  title: string;
  createdAt: number;
  isActive: boolean;
  updatedAt?: number;
  group?: CompanionHistoryGroup;
  boundScopeKey?: string | null;
  boundMainThreadId?: string | null;
  boundMainTitle?: string | null;
  sectionId?: string | null;
  legacyLifecycleOwnerId?: string | null;
}

export interface SelectCompanionResult {
  companionThreadId: string | null;
  ok?: boolean;
  status?: "selected" | "blocked_by_lead";
  transferredFromScopeKey?: string | null;
  companionBusy?: boolean;
  legacyLifecycleWarning?: boolean;
  blockingRuns?: LeadBlockingRunSummary[];
}

export interface ResetCompanionResult {
  ok: boolean;
  companionThreadId?: string | null;
  status?: "reset" | "blocked_by_lead";
  blockingRuns?: LeadBlockingRunSummary[];
}

export interface ArchiveCompanionResult {
  ok: boolean;
  status: "archived" | "blocked_by_lead";
  companionThreadId: string;
  blockingRuns?: LeadBlockingRunSummary[];
}

export interface MainThreadReadResult {
  status: MainThreadContextStatus;
  messages: ExtractedMessage[];
  threadStatus?: string;
  error?: string;
}

export interface MainThreadContextInfo {
  projectId: string | null;
  sectionId: string | null;
  environmentId: string | null;
}

export interface ComposerRequestInput {
  projectId: string;
  providerId: string;
  model: string;
  reasoningLevel: string;
  permissionMode: string;
  serviceTier?: string;
  sessionOptions?: Record<string, unknown>;
  executionInputSources?: Record<string, unknown>;
  environment: unknown;
  input: unknown[];
  sendAt?: number;
  pluginSubmission?: {
    pluginId: string;
    data: unknown;
  };
  [key: string]: unknown;
}

export interface StartCompanionInput {
  scopeKey: string;
  mainThreadId: string | null;
  projectId: string | null;
  sectionId?: string | null;
  prompt?: string;
  composerRequest?: ComposerRequestInput;
  mainDraftText?: string;
  forceFresh?: boolean;
  leadConflictAction?: LeadConflictAction;
}

export interface StartCompanionResult {
  companionThreadId: string | null;
  status?: "started" | "blocked_by_lead";
  blockingRuns?: LeadBlockingRunSummary[];
}

export interface CompanionScoutLaunchArgs {
  scopeKey: string;
  mainThreadId: string | null;
  projectId: string | null;
  companionThreadId: string | null;
  mode: "auto" | "manual";
  mainDraftText?: string;
  notifyLiveChat?: boolean;
  prefs: ProfiPrefs;
}

export interface ExtraWorkerRoleResult {
  instructions: string;
  tools?: string[];
  skills?: string[];
}

export type ExtraWorkerRoleConfig = (
  ctx: PluginAgentConfigurationContext,
) => ExtraWorkerRoleResult | null;

/**
 * Synchronous provider for additional companion instructions (e.g. Lead mode).
 * Must be synchronous (backed by in-memory cache) because `bb.agents.configure`
 * is strictly synchronous in the BB Plugin SDK.
 */
export type CompanionModeContextProvider = (
  scopeKey: string | null,
  mainThreadId: string | null,
) => string | null | undefined;

export const LEAD_EXECUTOR_ROLE = "profi-lead-executor";

export interface AgentConfigureContextDeps {
  pluginId: string;
  getCachedPersona: (scopeKey: string) => PersonaLens | null;
  getCachedPrefs: () => ProfiPrefs | null;
  getCachedGlossary: () => StoredGlossaryItem[] | null;
  extraWorkerRoles?: Record<string, ExtraWorkerRoleConfig>;
  getExtraCompanionInstructions?: CompanionModeContextProvider;
  extraCompanionTools?: readonly string[];
  log?: { debug: (message: string) => void };
}

function threadPluginMetadata(row: Record<string, unknown>): Record<string, unknown> {
  const metadata = unwrapMetadata(row.metadata);
  return unwrapMetadata(row.pluginMetadata ?? metadata.pluginMetadata ?? metadata);
}

export function isProfiWorkerRow(row: Record<string, unknown>, metadata?: Record<string, unknown>): boolean {
  // Workers and companions share the same plugin origin and lifecycle owner.
  const role = threadPluginMetadata(row).role;
  if ([role, metadata?.role].some((value) => value != null && value !== "profi-companion")) {
    return true;
  }
  const title = typeof row.title === "string" ? row.title : "";
  return (
    title.startsWith(GLOSSARY_WORKER_TITLE_PREFIX) ||
    title.startsWith(BRIEF_SCOUT_TITLE_PREFIX) ||
    title.startsWith(RUBRIC_SCOUT_TITLE_PREFIX) ||
    title.startsWith(WATCH_WORKER_TITLE_PREFIX) ||
    title.startsWith(LEAD_SUMMARY_WORKER_TITLE_PREFIX) ||
    title.startsWith(PROMPT_AUTOFILL_WORKER_TITLE_PREFIX) ||
    title.startsWith("Lead · ")
  );
}

export function isArchivedThreadRow(row: Record<string, unknown>): boolean {
  return row.archivedAt != null || row.status === "archived" || row.deletedAt != null;
}

export function isProfiThreadRow(row: Record<string, unknown>): boolean {
  if (isProfiWorkerRow(row)) return false;
  if (isArchivedThreadRow(row)) return false;
  return row.originPluginId === "profi-engineer" || hasCompanionMarker(row);
}

export function hasCompanionMarker(row: Record<string, unknown>): boolean {
  const metadata = threadPluginMetadata(row);
  if (metadata.role === "profi-companion" || metadata.profiCompanion === true) return true;
  const title = typeof row.title === "string" ? row.title : "";
  return title.startsWith("Профи Инженер") || title.startsWith("🔥 Профи");
}

export function extractFirstTextFromInput(input?: unknown[]): string {
  if (!Array.isArray(input)) return "";
  for (const part of input) {
    if (part && typeof part === "object" && typeof (part as Record<string, unknown>).text === "string") {
      const t = String((part as Record<string, unknown>).text).trim();
      if (t) return t;
    }
  }
  return "";
}

export function unwrapMetadata(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object") return {};
  if ("metadata" in raw && raw.metadata && typeof raw.metadata === "object") {
    return raw.metadata as Record<string, unknown>;
  }
  return raw as Record<string, unknown>;
}

export function formatMessagesForContext(messages: readonly ExtractedMessage[]): string {
  return messages
    .map((m, i) => {
      const label =
        m.role === "user"
          ? "User"
          : m.role === "agent_initiator"
            ? "Prompt (agent-initiated)"
            : "Main agent";
      return `[${i + 1}] ${label}:\n${m.text}`;
    })
    .join("\n\n---\n\n");
}
