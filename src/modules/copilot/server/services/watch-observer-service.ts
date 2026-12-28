import { createHash, randomUUID } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { extractMessagesFromEvents, type ExtractedMessage } from "../../../../event-parser.ts";
import type { ProfiPrefs } from "../../../../types.ts";
import type { BackgroundWorkerRunner } from "../../../background-workers/index.ts";
import {
  BRIEF_SCOUT_TITLE_PREFIX,
  GLOSSARY_WORKER_TITLE_PREFIX,
  LEAD_SUMMARY_WORKER_TITLE_PREFIX,
  PROMPT_AUTOFILL_WORKER_TITLE_PREFIX,
  RUBRIC_SCOUT_TITLE_PREFIX,
  WATCH_WORKER_TITLE_PREFIX,
  formatRebindPromptBlock,
  isProfiThreadRow,
  isProfiWorkerRow,
  unwrapMetadata,
  type CompanionRepository,
  type MainThreadReader,
  type RebindNoticeMetadata,
} from "../../../companion/index.ts";
import {
  boundWatchPendingTurns,
  buildHintFingerprint,
  isRepeatedHint,
  isWatchParseErrorReason,
  normalizeCopilotState,
  parseWatchWorkerOutput,
  resolveObserverModelTriple,
} from "../../models/mode-state.ts";
import {
  MAX_WATCH_RELAY_RECEIPTS,
  MAX_WATCH_RELAYED_TURN_KEYS,
  WATCH_RECEIPTS_PREFIX,
  type CopilotHint,
  type CopilotState,
  type WatchDraftCheckOutcome,
  type WatchMessageSource,
  type WatchPendingTurn,
  type WatchRelayReceipt,
} from "../../models/types.ts";
import {
  buildWatchDraftCheckPrompt,
  buildWatchRelayMessage,
  truncateWatchOwnerMessage,
  truncateWatchReply,
} from "../../models/watch-prompts.ts";
import { hasMandateSignaturePrefix } from "../../models/watch-mandate.ts";
import type { CopilotRepository } from "../repositories/copilot-repository.ts";
import type { WatchMandateService } from "./watch-mandate-service.ts";

export const WATCH_JOB_KEY_PREFIX = "copilot-watch:";
export { WATCH_WORKER_TITLE_PREFIX };
const WATCH_WORKER_TIMEOUT_MS = 30_000;
const DEFAULT_RELAY_RETRY_BASE_MS = 2_000;
const DEFAULT_RELAY_RETRY_MAX_MS = 60_000;

export interface WatchDraftCheckInput {
  scopeKey: string;
  mainThreadId: string;
  draftText: string;
  locale?: "en" | "ru";
}

export interface WatchDraftCheckResult {
  ok: boolean;
  outcome?: WatchDraftCheckOutcome;
  state: CopilotState;
  error?: string;
}

export interface WatchObserverServiceDeps {
  bb: BbPluginApi;
  copilotRepo: CopilotRepository;
  companionRepo?: Pick<CompanionRepository, "getCompanionId"> &
    Partial<
      Pick<
        CompanionRepository,
        "getBindingEpoch" | "getOwnerBindingEpoch" | "getCompanionOwner"
      >
    >;
  workerRunner: BackgroundWorkerRunner;
  mainThreadReader: MainThreadReader;
  getPrefs: () => Promise<ProfiPrefs>;
  watchMandateService?: Pick<
    WatchMandateService,
    "getRelayContext" | "isMandateOwnedLeftTurn" | "advanceTriggerOnDirectTell"
  >;
  retryBaseMs?: number;
  retryMaxMs?: number;
}

export interface WatchObserverService {
  captureScopeEpoch(threadId: string): number;
  prepareWatchBaseline(
    scopeKey: string,
    mainThreadId?: string | null,
  ): Promise<{ baselineTurnKey?: string; enabledAt: number }>;
  onLeftThreadIdle(
    payload: { thread?: unknown; lastAssistantText?: string | null },
    expectedEpoch?: number,
  ): Promise<void>;
  onCompanionThreadSettled(companionThreadId: string): Promise<void>;
  onCompanionThreadClosed(companionThreadId: string): Promise<void>;
  onCompanionChanged(scopeKey: string, opts?: { flush?: boolean }): Promise<void>;
  onScopeDetached(
    scopeKey: string,
    companionThreadId: string,
    opts?: { keepPendingTurns?: boolean },
  ): Promise<void>;
  onDirectTellObserved(entry: {
    id?: string;
    threadId?: string;
    senderThreadId?: string | null;
    originPluginId?: string | null;
    createdAt?: number;
  }): void;
  isAutoRelayActive(companionThreadId: string): boolean;
  restorePendingRelays(): Promise<void>;
  onLeftThreadActivity(threadId: string): Promise<void>;
  cancelForScope(scopeKey: string, reason?: string): Promise<void>;
  checkDraft(input: WatchDraftCheckInput): Promise<WatchDraftCheckResult>;
  dispose(): void;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function extractThreadPluginMeta(thread: Record<string, unknown>): Record<string, unknown> | null {
  const direct = asRecord(thread.pluginMetadata);
  if (direct) return direct;
  const meta = asRecord(thread.metadata);
  if (meta) {
    const nested = asRecord(meta.pluginMetadata);
    if (nested) return nested;
    return meta;
  }
  return null;
}

function isProfiServiceThread(thread: Record<string, unknown>, pluginId: string): string | null {
  if (thread.visibility === "hidden") return "hidden";
  if (thread.originPluginId === pluginId) return "origin-plugin";
  if (isProfiWorkerRow(thread)) return "profi-worker-row";
  if (isProfiThreadRow(thread)) return "profi-thread-row";

  const title = typeof thread.title === "string" ? thread.title : "";
  if (
    title.startsWith(GLOSSARY_WORKER_TITLE_PREFIX) ||
    title.startsWith(BRIEF_SCOUT_TITLE_PREFIX) ||
    title.startsWith(RUBRIC_SCOUT_TITLE_PREFIX) ||
    title.startsWith(WATCH_WORKER_TITLE_PREFIX) ||
    title.startsWith(LEAD_SUMMARY_WORKER_TITLE_PREFIX) ||
    title.startsWith(PROMPT_AUTOFILL_WORKER_TITLE_PREFIX) ||
    title.startsWith("Lead · ")
  ) {
    return "worker-title";
  }

  const pluginMeta = extractThreadPluginMeta(thread);
  if (pluginMeta) {
    if (pluginMeta.profiCompanion === true) return "plugin-metadata-companion";
    if (typeof pluginMeta.role === "string" && pluginMeta.role.trim().length > 0) {
      return "plugin-metadata-role";
    }
  }

  return null;
}

interface WatchTurn {
  ownerMessage: string;
  messageSource: WatchMessageSource;
  agentReply: string;
  replyEventId?: string;
  turnStartedAt: number;
  replyCreatedAt: number;
  latestEventCreatedAt: number;
  senderThreadId?: string | null;
  originPluginId?: string | null;
  requestSequence?: number | null;
}

function detectMessageSourceFromText(text: string): WatchMessageSource {
  const trimmed = text.trim();
  if (trimmed.startsWith("[bb system]")) return "system";
  if (trimmed.startsWith("[bb message from thread:")) return "agent";
  return "owner";
}

function findLatestTurn(
  messages: readonly ExtractedMessage[],
): Omit<WatchTurn, "turnStartedAt" | "replyCreatedAt" | "latestEventCreatedAt"> | null {
  let assistantIdx = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === "assistant" && messages[i]?.text.trim()) {
      assistantIdx = i;
      break;
    }
  }
  if (assistantIdx < 0) return null;

  let ownerMessage = "";
  let messageSource: WatchMessageSource = "owner";
  for (let i = assistantIdx - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m && (m.role === "user" || m.role === "agent_initiator") && m.text.trim()) {
      ownerMessage = m.text.trim();
      const fromText = detectMessageSourceFromText(ownerMessage);
      messageSource =
        fromText !== "owner" ? fromText : m.role === "agent_initiator" ? "agent" : "owner";
      break;
    }
  }

  const reply = messages[assistantIdx]!;
  return {
    ownerMessage,
    messageSource,
    agentReply: reply.text.trim(),
    replyEventId: reply.replyEventId,
  };
}

function extractFirstTextFromTurnEventData(data: Record<string, unknown>): string {
  if (Array.isArray(data.input)) {
    for (const part of data.input) {
      const rec = asRecord(part);
      if (!rec || rec.visibility === "agent-only") continue;
      if (typeof rec.text === "string" && rec.text.trim()) {
        return rec.text.trim();
      }
    }
  }
  if (typeof data.prompt === "string" && data.prompt.trim()) return data.prompt.trim();
  if (typeof data.text === "string" && data.text.trim()) return data.text.trim();
  return "";
}

function getEventSeq(ev: Record<string, unknown>): number | string | null {
  const raw = ev.seq ?? ev.sequence;
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string" && raw.trim()) return raw.trim();
  return null;
}

function extractTurnTimingFromRawEvents(
  eventsDesc: readonly unknown[],
  pluginId?: string,
): {
  turnStartedAt: number;
  replyCreatedAt: number;
  latestEventCreatedAt: number;
  senderThreadId: string | null;
  originPluginId: string | null;
  requestSequence: number | null;
  messageSource: WatchMessageSource | null;
} {
  let replyCreatedAt = 0;
  let latestEventCreatedAt = 0;
  let seenReply = false;
  let fallbackBeforeReply: {
    turnStartedAt: number;
    senderThreadId: string | null;
    originPluginId: string | null;
    requestSequence: number | null;
    messageSource: WatchMessageSource;
  } | null = null;

  for (const raw of eventsDesc) {
    const ev = asRecord(raw);
    if (!ev) continue;
    const type = String(ev.type ?? ev.kind ?? "");
    const data = asRecord(ev.data) ?? asRecord(ev.payload) ?? ev;
    const createdAt =
      typeof ev.createdAt === "number" && Number.isFinite(ev.createdAt) ? ev.createdAt : 0;
    if (createdAt > latestEventCreatedAt) {
      latestEventCreatedAt = createdAt;
    }

    if (!seenReply) {
      const item = asRecord(data.item);
      const isAssistant =
        (type === "item/completed" && item?.type === "agentMessage") ||
        type.toLowerCase().includes("assistant") ||
        data.role === "assistant";
      if (isAssistant) {
        seenReply = true;
        replyCreatedAt = createdAt;
        continue;
      }
    }

    if (type === "client/turn/requested" || type.toLowerCase().includes("user") || data.role === "user") {
      const sender =
        typeof data.senderThreadId === "string" && data.senderThreadId.trim()
          ? data.senderThreadId.trim()
          : null;
      const originPlugin =
        typeof data.originPluginId === "string" && data.originPluginId.trim()
          ? data.originPluginId.trim()
          : null;
      const reqSeq =
        typeof ev.sequence === "number" && Number.isSafeInteger(ev.sequence)
          ? ev.sequence
          : typeof ev.seq === "number" && Number.isSafeInteger(ev.seq)
            ? ev.seq
            : null;
      const initiator = typeof data.initiator === "string" ? data.initiator.trim().toLowerCase() : "";
      const sampleText = extractFirstTextFromTurnEventData(data);
      const fromText = sampleText ? detectMessageSourceFromText(sampleText) : "owner";
      let messageSource: WatchMessageSource = "owner";
      if (pluginId && originPlugin === pluginId && hasMandateSignaturePrefix(sampleText)) {
        messageSource = "profi-mandate";
      } else if (initiator === "system" || fromText === "system") {
        messageSource = "system";
      } else if (initiator === "agent" || sender !== null || fromText === "agent") {
        messageSource = "agent";
      }
      if (!seenReply) {
        if (!fallbackBeforeReply) {
          fallbackBeforeReply = {
            turnStartedAt: createdAt,
            senderThreadId: sender,
            originPluginId: originPlugin,
            requestSequence: reqSeq,
            messageSource,
          };
        }
        continue;
      }
      return {
        turnStartedAt: createdAt,
        replyCreatedAt,
        latestEventCreatedAt,
        senderThreadId: sender,
        originPluginId: originPlugin,
        requestSequence: reqSeq,
        messageSource,
      };
    }
  }
  return {
    turnStartedAt: fallbackBeforeReply?.turnStartedAt ?? 0,
    replyCreatedAt,
    latestEventCreatedAt,
    senderThreadId: fallbackBeforeReply?.senderThreadId ?? null,
    originPluginId: fallbackBeforeReply?.originPluginId ?? null,
    requestSequence: fallbackBeforeReply?.requestSequence ?? null,
    messageSource: fallbackBeforeReply?.messageSource ?? null,
  };
}

function computeTurnKey(turn: Pick<WatchTurn, "ownerMessage" | "agentReply" | "replyEventId">): string {
  const identity = turn.replyEventId ?? JSON.stringify([turn.ownerMessage, turn.agentReply]);
  return `turn_${createHash("sha256").update(identity).digest("hex").slice(0, 32)}`;
}

function resolveWatchLocale(
  prefs: ProfiPrefs,
  sampleText: string,
  explicitLocale?: "en" | "ru",
): "en" | "ru" {
  if (explicitLocale === "en" || explicitLocale === "ru") return explicitLocale;
  if (prefs.uiLocale === "en" || prefs.uiLocale === "ru") return prefs.uiLocale;
  return /[а-яёА-ЯЁ]/.test(sampleText) ? "ru" : "en";
}

function isThreadClosedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return /not\s*found|does not exist|deleted|archived|404/i.test(msg);
}

function inspectCompanionThreadState(
  thread: Record<string, unknown>,
): "idle" | "busy" | "closed" {
  if (thread.deletedAt != null || thread.archivedAt != null) return "closed";
  const status = typeof thread.status === "string" ? thread.status.trim().toLowerCase() : "";
  if (status === "archived" || status === "deleted") return "closed";
  if (
    status === "active" ||
    status === "pending" ||
    status === "running" ||
    status === "stopping" ||
    status === "starting" ||
    status === "provisioning"
  ) {
    return "busy";
  }
  return "idle";
}

const SAFE_WATCH_ERROR_CODES = new Set([
  "timeout",
  "rate_limited",
  "auth_error",
  "upstream_5xx",
  "network_error",
  "context_length",
  "cancelled",
  "superseded",
  "mode-off",
  "mode-not-watch",
  "scope-mismatch",
  "project-unresolved",
  "no-fast-model",
  "provider_error",
  "finalize_error",
  "spawn_error",
  "idle_queue_error",
  "empty_output",
  "malformed_json",
  "invalid_payload",
  "unknown_action",
  "invalid_kind",
  "empty_message",
  "failed",
]);

function toSafeWatchErrorCode(raw: unknown, fallback = "provider_error"): string {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (SAFE_WATCH_ERROR_CODES.has(trimmed)) return trimmed;
    const lower = trimmed.toLowerCase();
    if (!lower) return "failed";
    if (/\btimed?\s*out\b|\bdeadline\b/.test(lower)) return "timeout";
    if (/\b429\b|rate[\s_-]*limit|too many requests|quota/.test(lower)) return "rate_limited";
    if (/\b401\b|\b403\b|unauthori[sz]ed|forbidden|auth/.test(lower)) return "auth_error";
    if (/\b50[0234]\b|upstream|overloaded|service unavailable/.test(lower)) return "upstream_5xx";
    if (/econnrefused|econnreset|etimedout|enotfound|fetch failed|network/.test(lower)) {
      return "network_error";
    }
    if (/context[\s_-]*length|too many tokens|token limit/.test(lower)) return "context_length";
    if (/\bcancell?ed\b|\babort(?:ed)?\b|\bsuperseded\b/.test(lower)) return "cancelled";
    return fallback;
  }
  if (raw instanceof Error) {
    return toSafeWatchErrorCode(raw.message, fallback);
  }
  return fallback;
}

function appendCappedKeys(existing: readonly string[] | undefined, keys: readonly string[]): string[] {
  const next = [...(existing ?? [])];
  for (const key of keys) {
    if (!key) continue;
    const idx = next.indexOf(key);
    if (idx >= 0) next.splice(idx, 1);
    next.push(key);
  }
  return next.length > MAX_WATCH_RELAYED_TURN_KEYS
    ? next.slice(-MAX_WATCH_RELAYED_TURN_KEYS)
    : next;
}

function normalizeWatchRelayReceipts(raw: unknown): WatchRelayReceipt[] {
  if (!Array.isArray(raw)) return [];
  const out: WatchRelayReceipt[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const scopeKey = typeof rec.scopeKey === "string" ? rec.scopeKey.trim() : "";
    const threadId = typeof rec.threadId === "string" ? rec.threadId.trim() : "";
    const queuedMessageId =
      typeof rec.queuedMessageId === "string" ? rec.queuedMessageId.trim() : "";
    if (!scopeKey || !threadId || !queuedMessageId) continue;
    const turnKeys = Array.isArray(rec.turnKeys)
      ? rec.turnKeys.filter((k): k is string => typeof k === "string" && k.trim().length > 0)
      : [];
    const createdAt =
      typeof rec.createdAt === "number" && Number.isFinite(rec.createdAt)
        ? rec.createdAt
        : Date.now();
    out.push({ scopeKey, threadId, queuedMessageId, turnKeys, createdAt });
  }
  return out.length > MAX_WATCH_RELAY_RECEIPTS ? out.slice(-MAX_WATCH_RELAY_RECEIPTS) : out;
}

export function createWatchObserverService(deps: WatchObserverServiceDeps): WatchObserverService {
  const { bb, copilotRepo, workerRunner, mainThreadReader, getPrefs, watchMandateService } = deps;
  const companionRepo = deps.companionRepo ?? { getCompanionId: async () => null };
  const retryBaseMs = deps.retryBaseMs ?? DEFAULT_RELAY_RETRY_BASE_MS;
  const retryMaxMs = deps.retryMaxMs ?? DEFAULT_RELAY_RETRY_MAX_MS;

  const pendingDraftResolvers = new Map<string, (error: string, state?: CopilotState) => void>();
  const scopeEpochs = new Map<string, number>();
  const modeEpochs = new Map<string, number>();
  const draftEpochs = new Map<string, number>();
  const idleQueues = new Map<string, Promise<void>>();
  const flushInFlight = new Map<string, Promise<void>>();
  const flushRescanRequested = new Set<string>();
  const relayBackoffs = new Map<string, { attempts: number; timer?: ReturnType<typeof setTimeout> }>();
  const companionToScopes = new Map<string, Set<string>>();
  // In-memory delivered turn keys guard against duplicate sends / token loops if KV persistence fails after send.
  const deliveredTurnKeys = new Map<string, Set<string>>();
  // Tracks companions whose currently running turn was initiated by our own auto-relay (fallback if events.list is empty).
  const activeAutoRelayCompanions = new Set<string>();
  // Live tracking of direct `bb thread tell` messages (`${senderThreadId}:${targetThreadId}` -> recent entries).
  const directTellEntries = new Map<string, Array<{ createdAt: number; key: string }>>();
  const consumedTellKeys = new Set<string>();
  // In-memory mirror of persisted Watch queued-message receipts (`copilot:watch-receipts:<scopeKey>`).
  const watchRelayReceipts = new Map<string, WatchRelayReceipt[]>();
  let restorePromise: Promise<void> | null = null;
  let disposed = false;

  const watchReceiptsKey = (scopeKey: string): string => `${WATCH_RECEIPTS_PREFIX}${scopeKey}`;

  const mergeWatchReceipts = (
    primary: readonly WatchRelayReceipt[],
    secondary: readonly WatchRelayReceipt[],
  ): WatchRelayReceipt[] => {
    const byId = new Map<string, WatchRelayReceipt>();
    for (const item of [...primary, ...secondary]) {
      const key = `${item.threadId}:${item.queuedMessageId}`;
      byId.set(key, item);
    }
    const merged = [...byId.values()];
    return merged.length > MAX_WATCH_RELAY_RECEIPTS
      ? merged.slice(-MAX_WATCH_RELAY_RECEIPTS)
      : merged;
  };

  const loadWatchReceipts = async (scopeKey: string): Promise<WatchRelayReceipt[]> => {
    const inMem = watchRelayReceipts.get(scopeKey) ?? [];
    const persistedRaw = await bb.storage.kv
      .get<WatchRelayReceipt[]>(watchReceiptsKey(scopeKey))
      .catch(() => null);
    const persisted = normalizeWatchRelayReceipts(persistedRaw);
    const merged = mergeWatchReceipts(persisted, inMem);
    if (merged.length > 0) {
      watchRelayReceipts.set(scopeKey, merged);
    }
    return merged;
  };

  const saveWatchReceipts = async (
    scopeKey: string,
    receipts: WatchRelayReceipt[],
  ): Promise<void> => {
    const capped =
      receipts.length > MAX_WATCH_RELAY_RECEIPTS
        ? receipts.slice(-MAX_WATCH_RELAY_RECEIPTS)
        : receipts;
    if (capped.length === 0) {
      watchRelayReceipts.delete(scopeKey);
      await bb.storage.kv.delete(watchReceiptsKey(scopeKey)).catch(() => undefined);
      return;
    }
    watchRelayReceipts.set(scopeKey, capped);
    await bb.storage.kv.set(watchReceiptsKey(scopeKey), capped).catch(() => undefined);
  };

  const recordWatchReceipt = async (receipt: WatchRelayReceipt): Promise<void> => {
    const existing = watchRelayReceipts.get(receipt.scopeKey) ?? [];
    const next = mergeWatchReceipts(existing, [receipt]);
    await saveWatchReceipts(receipt.scopeKey, next);
  };

  const pruneSettledReceiptsForCompanion = async (
    companionThreadId: string,
    opts?: { checkQueueList?: boolean },
  ): Promise<void> => {
    const candidateScopes = new Set<string>();
    for (const [scopeKey, list] of watchRelayReceipts.entries()) {
      if (list.some((r) => r.threadId === companionThreadId)) {
        candidateScopes.add(scopeKey);
      }
    }
    const linked = companionToScopes.get(companionThreadId);
    if (linked) {
      for (const scopeKey of linked) candidateScopes.add(scopeKey);
    }
    if (candidateScopes.size === 0) return;

    let activeQueuedIds: Set<string> | null = null;
    if (opts?.checkQueueList) {
      if (typeof bb.sdk?.threads?.queuedMessages?.list !== "function") {
        bb.log.debug(
          `[copilot.watch] prune-skipped-no-queue-list companion=${companionThreadId}`,
        );
        return;
      }
      try {
        const rows = await bb.sdk.threads.queuedMessages.list({ threadId: companionThreadId });
        if (!Array.isArray(rows)) {
          bb.log.warn(
            `[copilot.watch] prune-skipped-invalid-queue-list companion=${companionThreadId}`,
          );
          return;
        }
        activeQueuedIds = new Set(
          rows
            .map((row) => asRecord(row))
            .map((rec) => (typeof rec?.id === "string" ? rec.id : ""))
            .filter(Boolean),
        );
      } catch (err) {
        if (isThreadClosedError(err)) {
          activeQueuedIds = new Set();
        } else {
          bb.log.warn(
            `[copilot.watch] prune-skipped-queue-list-error companion=${companionThreadId}`,
          );
          return;
        }
      }
    }

    for (const scopeKey of candidateScopes) {
      const current = await loadWatchReceipts(scopeKey);
      if (current.length === 0) continue;
      const remaining = current.filter((r) => {
        if (r.threadId !== companionThreadId) return true;
        if (activeQueuedIds !== null) return activeQueuedIds.has(r.queuedMessageId);
        return false;
      });
      if (remaining.length !== current.length) {
        await saveWatchReceipts(scopeKey, remaining);
      }
    }
  };

  const getScopeEpoch = (scopeKey: string): number => scopeEpochs.get(scopeKey) ?? 0;
  const getModeEpoch = (scopeKey: string): number => modeEpochs.get(scopeKey) ?? 0;
  const getDraftEpoch = (scopeKey: string): number => draftEpochs.get(scopeKey) ?? 0;

  const rememberDeliveredKeys = (scopeKey: string, keys: readonly string[]) => {
    let set = deliveredTurnKeys.get(scopeKey);
    if (!set) {
      set = new Set();
      deliveredTurnKeys.set(scopeKey, set);
      if (deliveredTurnKeys.size > 500) {
        const oldest = deliveredTurnKeys.keys().next().value;
        if (oldest !== undefined) deliveredTurnKeys.delete(oldest);
      }
    }
    for (const key of keys) {
      if (!key) continue;
      set.delete(key);
      set.add(key);
    }
    while (set.size > 200) {
      const oldestKey = set.values().next().value;
      if (oldestKey === undefined) break;
      set.delete(oldestKey);
    }
  };

  const hasDeliveredKeyInMemory = (scopeKey: string, turnKey: string): boolean =>
    Boolean(deliveredTurnKeys.get(scopeKey)?.has(turnKey));

  const bumpModeEpoch = (scopeKey: string): number => {
    const next = getModeEpoch(scopeKey) + 1;
    if (modeEpochs.has(scopeKey)) modeEpochs.delete(scopeKey);
    modeEpochs.set(scopeKey, next);
    if (modeEpochs.size > 500) {
      const oldest = modeEpochs.keys().next().value;
      if (oldest !== undefined) modeEpochs.delete(oldest);
    }
    return next;
  };

  const unlinkScopeFromCompanions = (scopeKey: string) => {
    for (const [compId, scopes] of companionToScopes) {
      scopes.delete(scopeKey);
      if (scopes.size === 0) companionToScopes.delete(compId);
    }
  };

  const setScopeCompanionLink = (scopeKey: string, companionThreadId: string | null) => {
    unlinkScopeFromCompanions(scopeKey);
    if (!companionThreadId) return;
    let set = companionToScopes.get(companionThreadId);
    if (!set) {
      set = new Set();
      companionToScopes.set(companionThreadId, set);
    }
    set.add(scopeKey);
  };

  const clearRelayRetry = (scopeKey: string) => {
    const entry = relayBackoffs.get(scopeKey);
    if (entry?.timer) clearTimeout(entry.timer);
    relayBackoffs.delete(scopeKey);
  };

  const bumpDraftEpoch = (scopeKey: string, reason: string): number => {
    const next = getDraftEpoch(scopeKey) + 1;
    if (draftEpochs.has(scopeKey)) draftEpochs.delete(scopeKey);
    draftEpochs.set(scopeKey, next);
    if (draftEpochs.size > 500) {
      const oldest = draftEpochs.keys().next().value;
      if (oldest !== undefined) draftEpochs.delete(oldest);
    }
    bb.log.debug(
      `[FIX:verify-watch-draft-idle-overlap] [copilot.watch] bump-draft-epoch scope=${scopeKey} draftEpoch=${next} reason=${reason}`,
    );
    return next;
  };

  const bumpScopeEpoch = (scopeKey: string, reason: string): number => {
    const next = getScopeEpoch(scopeKey) + 1;
    if (scopeEpochs.has(scopeKey)) scopeEpochs.delete(scopeKey);
    scopeEpochs.set(scopeKey, next);
    if (scopeEpochs.size > 500) {
      const oldest = scopeEpochs.keys().next().value;
      if (oldest !== undefined) scopeEpochs.delete(oldest);
    }
    bb.log.debug(
      `[FIX:verify-watch-invalidation] [copilot.watch] invalidate-scope scope=${scopeKey} epoch=${next} reason=${reason}`,
    );
    return next;
  };

  const enqueueIdleForScope = (scopeKey: string, task: () => Promise<void>): Promise<void> => {
    const prev = idleQueues.get(scopeKey) ?? Promise.resolve();
    const next = prev
      .catch(() => undefined)
      .then(task)
      .catch((err) => {
        bb.log.warn(
          `[FIX:verify-watch-idempotency] [copilot.watch] idle-queue-error scope=${scopeKey} code=${toSafeWatchErrorCode(err, "idle_queue_error")}`,
        );
      });
    idleQueues.set(scopeKey, next);
    void next.finally(() => {
      if (idleQueues.get(scopeKey) === next) {
        idleQueues.delete(scopeKey);
      }
    });
    return next;
  };

  const settlePendingDraftCheck = async (
    scopeKey: string,
    errorReason: string,
  ): Promise<void> => {
    const resolver = pendingDraftResolvers.get(scopeKey);
    if (!resolver) return;
    pendingDraftResolvers.delete(scopeKey);
    const error = toSafeWatchErrorCode(errorReason, "cancelled");
    const log = `[FIX:verify-watch-cancellation-storage-failure] [copilot.watch] scope=${scopeKey} reason=${error}`;
    bb.log.debug(`${log} settling-draft`);
    let state: CopilotState | undefined;
    try {
      state = await copilotRepo.setChecking(scopeKey, false);
    } catch {
      bb.log.warn(`${log} clear-checking-failed`);
      state = await copilotRepo.getState(scopeKey).catch(() => undefined);
      if (!state) bb.log.warn(`${log} state-read-failed using-draft-snapshot`);
    } finally {
      resolver(error, state);
      bb.log.debug(`${log} draft-settled`);
    }
  };

  type ThreadEventTypesFilter = NonNullable<
    Parameters<BbPluginApi["sdk"]["threads"]["events"]["list"]>[0]["types"]
  >;

  const listEventsPaged = async (opts: {
    threadId: string;
    types: ThreadEventTypesFilter;
    pageSize: number;
    maxPages: number;
    stopWhen?: (accumulatedDesc: readonly unknown[]) => boolean;
  }): Promise<{ events: unknown[]; listed: boolean }> => {
    const listFn = bb.sdk?.threads?.events?.list;
    if (typeof listFn !== "function") return { events: [], listed: false };
    const accumulated: unknown[] = [];
    let beforeSeq: number | string | undefined;
    let listed = false;

    for (let pageIdx = 0; pageIdx < opts.maxPages; pageIdx += 1) {
      const pageRaw = await listFn({
        threadId: opts.threadId,
        limit: opts.pageSize,
        order: "desc",
        ...(beforeSeq !== undefined ? { beforeSeq } : {}),
        types: opts.types,
      });
      if (!Array.isArray(pageRaw)) break;
      listed = true;
      if (pageRaw.length === 0) break;
      accumulated.push(...pageRaw);
      if (opts.stopWhen?.(accumulated)) break;
      if (pageRaw.length < opts.pageSize) break;
      const lastEv = asRecord(pageRaw[pageRaw.length - 1]);
      const nextBeforeSeq = lastEv ? getEventSeq(lastEv) : null;
      if (nextBeforeSeq === null || nextBeforeSeq === beforeSeq) break;
      beforeSeq = nextBeforeSeq;
    }

    return { events: accumulated, listed };
  };

  const resolveCompanionIdSafe = async (
    scopeKey: string,
  ): Promise<{ ok: true; companionId: string | null } | { ok: false }> => {
    try {
      const companionId = await companionRepo.getCompanionId(scopeKey);
      return { ok: true, companionId };
    } catch (err) {
      bb.log.warn(
        `[copilot.watch] companion-lookup-failed scope=${scopeKey} code=${toSafeWatchErrorCode(err, "storage_error")}`,
      );
      return { ok: false };
    }
  };

  const readLatestLeftTurn = async (
    threadId: string,
    fallbackAssistantText?: string | null,
  ): Promise<WatchTurn | null> => {
    let rawEvents: unknown[] = [];
    let listedDirectly = false;
    try {
      const paged = await listEventsPaged({
        threadId,
        types: ["client/turn/requested", "item/completed", "turn/completed"],
        pageSize: 100,
        maxPages: 5,
        stopWhen: (acc) => {
          const turn = findLatestTurn(extractMessagesFromEvents(acc, 6));
          return Boolean(turn?.agentReply && turn.ownerMessage);
        },
      });
      rawEvents = paged.events;
      listedDirectly = paged.listed;
    } catch {
      rawEvents = [];
    }

    const timing = extractTurnTimingFromRawEvents(rawEvents, bb.pluginId);
    const extracted = rawEvents.length > 0 ? extractMessagesFromEvents(rawEvents, 6) : [];
    let baseTurn = findLatestTurn(extracted);

    if (!baseTurn && fallbackAssistantText?.trim()) {
      let ownerMessage = "";
      let messageSource: WatchMessageSource = "owner";
      for (let i = extracted.length - 1; i >= 0; i -= 1) {
        const m = extracted[i];
        if (m && (m.role === "user" || m.role === "agent_initiator") && m.text.trim()) {
          ownerMessage = m.text.trim();
          const fromText = detectMessageSourceFromText(ownerMessage);
          messageSource =
            fromText !== "owner" ? fromText : m.role === "agent_initiator" ? "agent" : "owner";
          break;
        }
      }
      baseTurn = { ownerMessage, messageSource, agentReply: fallbackAssistantText.trim() };
    }

    if (!baseTurn && !listedDirectly) {
      const mainCtx = await mainThreadReader.readMainThreadContext(threadId, 6).catch(() => null);
      if (mainCtx) {
        baseTurn = findLatestTurn(mainCtx.messages);
        if (!baseTurn && fallbackAssistantText?.trim()) {
          let ownerMessage = "";
          let messageSource: WatchMessageSource = "owner";
          for (let i = mainCtx.messages.length - 1; i >= 0; i -= 1) {
            const m = mainCtx.messages[i];
            if (m && (m.role === "user" || m.role === "agent_initiator") && m.text.trim()) {
              ownerMessage = m.text.trim();
              const fromText = detectMessageSourceFromText(ownerMessage);
              messageSource =
                fromText !== "owner" ? fromText : m.role === "agent_initiator" ? "agent" : "owner";
              break;
            }
          }
          baseTurn = { ownerMessage, messageSource, agentReply: fallbackAssistantText.trim() };
        }
      }
    }

    if (!baseTurn || !baseTurn.agentReply) return null;
    return {
      ...baseTurn,
      messageSource: timing.messageSource ?? baseTurn.messageSource,
      turnStartedAt: timing.turnStartedAt,
      replyCreatedAt: timing.replyCreatedAt,
      latestEventCreatedAt: timing.latestEventCreatedAt,
      senderThreadId: timing.senderThreadId,
      originPluginId: timing.originPluginId,
      requestSequence: timing.requestSequence,
    };
  };

  /**
   * Distinguishes a real auto-relay loop (left message sent during a companion turn whose own
   * `client/turn/requested` had `originPluginId === bb.pluginId`) from an owner-requested
   * Profi->left task (whose companion turn was initiated by the owner without our originPluginId).
   */
  const isCompanionAutoRelayLoop = async (
    companionThreadId: string,
    leftTurnStartedAt: number,
  ): Promise<boolean> => {
    try {
      const { events } = await listEventsPaged({
        threadId: companionThreadId,
        types: ["client/turn/requested"],
        pageSize: 50,
        maxPages: 3,
        stopWhen: (acc) => {
          for (const raw of acc) {
            const ev = asRecord(raw);
            if (!ev || String(ev.type ?? ev.kind ?? "") !== "client/turn/requested") continue;
            const createdAt =
              typeof ev.createdAt === "number" && Number.isFinite(ev.createdAt) ? ev.createdAt : 0;
            if (leftTurnStartedAt <= 0 || (createdAt > 0 && createdAt <= leftTurnStartedAt)) {
              return true;
            }
          }
          return false;
        },
      });
      if (events.length > 0) {
        let fallbackLatest: { originPluginId: string } | null = null;
        for (const raw of events) {
          const ev = asRecord(raw);
          if (!ev) continue;
          if (String(ev.type ?? ev.kind ?? "") !== "client/turn/requested") continue;
          const data = asRecord(ev.data) ?? asRecord(ev.payload) ?? ev;
          const originPluginId =
            typeof data.originPluginId === "string" ? data.originPluginId.trim() : "";
          const createdAt =
            typeof ev.createdAt === "number" && Number.isFinite(ev.createdAt) ? ev.createdAt : 0;
          if (!fallbackLatest) {
            fallbackLatest = { originPluginId };
          }
          if (leftTurnStartedAt > 0 && createdAt > 0) {
            if (createdAt <= leftTurnStartedAt) {
              return originPluginId === bb.pluginId;
            }
          } else {
            return originPluginId === bb.pluginId;
          }
        }
        if (fallbackLatest) {
          return fallbackLatest.originPluginId === bb.pluginId;
        }
      }
    } catch {
      // fall through to in-memory tracker
    }
    return activeAutoRelayCompanions.has(companionThreadId);
  };

  const rememberConsumedTell = (key: string) => {
    consumedTellKeys.add(key);
    if (consumedTellKeys.size > 500) {
      const oldest = consumedTellKeys.values().next().value;
      if (oldest !== undefined) consumedTellKeys.delete(oldest);
    }
  };

  const matchesTurnWindow = (
    tellTs: number,
    tellKey: string,
    turnStartedAt: number,
    turnEndedAt: number,
  ): boolean => {
    if (turnStartedAt > 0 && tellTs > 0) {
      if (tellTs < turnStartedAt) return false;
      if (turnEndedAt > 0 && tellTs > turnEndedAt) return false;
      return true;
    }
    if (consumedTellKeys.has(tellKey)) return false;
    rememberConsumedTell(tellKey);
    return true;
  };

  /**
   * Detects whether the left thread already directly messaged this same right companion via
   * `bb thread tell` during the given left turn (up through turn end, including tells sent
   * after the final agentMessage text).
   */
  const hasDirectTellFromLeftToCompanion = async (
    mainThreadId: string,
    companionThreadId: string,
    turnStartedAt: number,
    turnEndedAt = 0,
  ): Promise<boolean> => {
    const pairKey = `${mainThreadId}:${companionThreadId}`;
    const liveEntries = directTellEntries.get(pairKey);
    if (liveEntries) {
      for (const entry of liveEntries) {
        if (matchesTurnWindow(entry.createdAt, entry.key, turnStartedAt, turnEndedAt)) {
          return true;
        }
      }
    }

    try {
      const { events } = await listEventsPaged({
        threadId: companionThreadId,
        types: ["client/turn/requested"],
        pageSize: 50,
        maxPages: 3,
        stopWhen: (acc) => {
          for (const raw of acc) {
            const ev = asRecord(raw);
            if (!ev || String(ev.type ?? ev.kind ?? "") !== "client/turn/requested") continue;
            const data = asRecord(ev.data) ?? asRecord(ev.payload) ?? ev;
            const sender = typeof data.senderThreadId === "string" ? data.senderThreadId.trim() : "";
            const originPlugin =
              typeof data.originPluginId === "string" ? data.originPluginId.trim() : "";
            const createdAt =
              typeof ev.createdAt === "number" && Number.isFinite(ev.createdAt) ? ev.createdAt : 0;
            if (sender === mainThreadId && originPlugin !== bb.pluginId) {
              if (
                turnStartedAt <= 0 ||
                createdAt <= 0 ||
                (createdAt >= turnStartedAt && (turnEndedAt <= 0 || createdAt <= turnEndedAt))
              ) {
                return true;
              }
            }
            if (turnStartedAt > 0 && createdAt > 0 && createdAt < turnStartedAt) {
              return true;
            }
          }
          return false;
        },
      });
      for (const raw of events) {
        const ev = asRecord(raw);
        if (!ev) continue;
        const type = String(ev.type ?? ev.kind ?? "");
        if (type !== "client/turn/requested") continue;
        const data = asRecord(ev.data) ?? asRecord(ev.payload) ?? ev;
        const sender = typeof data.senderThreadId === "string" ? data.senderThreadId.trim() : "";
        const originPlugin = typeof data.originPluginId === "string" ? data.originPluginId.trim() : "";
        const createdAt =
          typeof ev.createdAt === "number" && Number.isFinite(ev.createdAt) ? ev.createdAt : 0;
        if (sender === mainThreadId && originPlugin !== bb.pluginId) {
          const evKey = `ev:${pairKey}:${getEventSeq(ev) ?? ev.id ?? createdAt}`;
          if (matchesTurnWindow(createdAt, evKey, turnStartedAt, turnEndedAt)) {
            return true;
          }
        }
      }
    } catch {
      // best-effort check
    }

    try {
      const listQueued = bb.sdk?.threads?.queuedMessages?.list;
      if (typeof listQueued === "function") {
        const rows = await listQueued({ threadId: companionThreadId });
        if (Array.isArray(rows)) {
          for (const raw of rows) {
            const row = asRecord(raw);
            if (!row) continue;
            const sender = typeof row.senderThreadId === "string" ? row.senderThreadId.trim() : "";
            const originPlugin = typeof row.originPluginId === "string" ? row.originPluginId.trim() : "";
            const createdAt =
              typeof row.createdAt === "number" && Number.isFinite(row.createdAt) ? row.createdAt : 0;
            if (sender === mainThreadId && originPlugin !== bb.pluginId) {
              const qKey = `q:${pairKey}:${row.id ?? createdAt}`;
              if (matchesTurnWindow(createdAt, qKey, turnStartedAt, turnEndedAt)) {
                return true;
              }
            }
          }
        }
      }
    } catch {
      // best-effort check
    }

    return false;
  };

  const dropPendingQueue = async (scopeKey: string, reason: string): Promise<void> => {
    clearRelayRetry(scopeKey);
    unlinkScopeFromCompanions(scopeKey);
    await copilotRepo
      .updateState(scopeKey, (latest) => {
        if (!latest.watchPendingTurns?.length) return null;
        const { watchPendingTurns: _drop, ...rest } = latest;
        return rest;
      })
      .catch(() => undefined);
    bb.log.debug(`[copilot.watch] drop-queue scope=${scopeKey} reason=${reason}`);
  };

  const scheduleRelayRetry = (scopeKey: string): void => {
    if (disposed) return;
    const prev = relayBackoffs.get(scopeKey);
    if (prev?.timer) clearTimeout(prev.timer);
    const attempts = (prev?.attempts ?? 0) + 1;
    const delayMs = Math.min(retryBaseMs * 2 ** (attempts - 1), retryMaxMs);
    const timer = setTimeout(() => {
      const current = relayBackoffs.get(scopeKey);
      if (current) delete current.timer;
      if (disposed) return;
      void flushPendingTurns(scopeKey);
    }, delayMs);
    timer.unref?.();
    relayBackoffs.set(scopeKey, { attempts, timer });
    bb.log.warn(
      `[copilot.watch] relay-retry-scheduled scope=${scopeKey} attempts=${attempts} delayMs=${delayMs}`,
    );
  };

  const persistDeliveredKeys = async (scopeKey: string, keys: readonly string[]): Promise<CopilotState | null> => {
    const deliveredSet = new Set(keys);
    const inMemSet = deliveredTurnKeys.get(scopeKey);
    if (inMemSet) {
      for (const k of inMemSet) deliveredSet.add(k);
    }
    const allKeys = [...deliveredSet];
    const updatedRes = await copilotRepo
      .updateState(scopeKey, (latest) => {
        const currentPending = latest.watchPendingTurns ?? [];
        const remaining = currentPending.filter((t) => !deliveredSet.has(t.turnKey));
        const nextRelayed = appendCappedKeys(latest.watchRelayedTurnKeys, allKeys);
        const pendingChanged = remaining.length !== currentPending.length;
        const keysChanged =
          nextRelayed.length !== (latest.watchRelayedTurnKeys?.length ?? 0) ||
          nextRelayed.some((k, idx) => latest.watchRelayedTurnKeys?.[idx] !== k);
        if (!pendingChanged && !keysChanged) return null;
        const { watchPendingTurns: _drop, ...rest } = latest;
        return {
          ...rest,
          ...(remaining.length > 0 ? { watchPendingTurns: remaining } : {}),
          watchRelayedTurnKeys: nextRelayed,
        };
      })
      .catch(() => {
        bb.log.warn(`[copilot.watch] persist-delivered-failed scope=${scopeKey}`);
        return null;
      });
    return updatedRes?.state ?? null;
  };

  /**
   * Executes one flush pass for `scopeKey`, ALWAYS resolving the current companion from `companionRepo`.
   * Returns true if another pass should run immediately (e.g., companion switched mid-flight).
   */
  const flushPendingTurnsOnce = async (scopeKey: string): Promise<boolean> => {
    if (disposed) return false;
    const startModeEpoch = getModeEpoch(scopeKey);
    const state = await copilotRepo.getState(scopeKey).catch(() => null);
    if (!state || state.mode !== "watch" || !state.watchPendingTurns?.length) {
      clearRelayRetry(scopeKey);
      return false;
    }

    // Filter out turns already delivered in memory (e.g. after a previous KV write failure) to prevent token loops.
    const alreadyDeliveredKeys: string[] = [];
    const undelivered: WatchPendingTurn[] = [];
    for (const turn of state.watchPendingTurns) {
      if (
        state.watchRelayedTurnKeys?.includes(turn.turnKey) ||
        hasDeliveredKeyInMemory(scopeKey, turn.turnKey)
      ) {
        alreadyDeliveredKeys.push(turn.turnKey);
      } else {
        undelivered.push(turn);
      }
    }

    if (undelivered.length === 0) {
      clearRelayRetry(scopeKey);
      await persistDeliveredKeys(scopeKey, alreadyDeliveredKeys);
      return false;
    }

    // Always resolve current companion from companionRepo before checking status or sending.
    // Transient lookup failures schedule a retry instead of dropping queued turns as "no-companion".
    const compLookup = await resolveCompanionIdSafe(scopeKey);
    if (!compLookup.ok) {
      scheduleRelayRetry(scopeKey);
      return false;
    }
    const companionThreadId = compLookup.companionId;
    if (!companionThreadId) {
      await dropPendingQueue(scopeKey, "no-companion");
      return false;
    }
    const readBindingEpoch = async (
      targetScope: string,
      targetCompanion: string,
      fallback: number,
    ): Promise<number> => {
      if (companionRepo.getOwnerBindingEpoch) {
        return companionRepo.getOwnerBindingEpoch(targetCompanion).catch(() => fallback);
      }
      if (companionRepo.getBindingEpoch) {
        return companionRepo.getBindingEpoch(targetScope).catch(() => fallback);
      }
      return 0;
    };
    const checkCompanionOwnership = async (
      targetScope: string,
      targetCompanion: string,
    ): Promise<"ok" | "mismatch" | "error"> => {
      if (!companionRepo.getCompanionOwner) return "ok";
      try {
        const owner = await companionRepo.getCompanionOwner(targetCompanion);
        if (owner && owner.scopeKey !== targetScope) {
          return "mismatch";
        }
        return "ok";
      } catch {
        return "error";
      }
    };
    const initialOwnership = await checkCompanionOwnership(scopeKey, companionThreadId);
    if (initialOwnership === "error") {
      scheduleRelayRetry(scopeKey);
      return false;
    }
    if (initialOwnership === "mismatch") {
      clearRelayRetry(scopeKey);
      bb.log.debug(
        `[copilot.watch] flush-aborted-owner-mismatch scope=${scopeKey} companion=${companionThreadId}`,
      );
      return false;
    }
    const initialBindingEpoch = await readBindingEpoch(scopeKey, companionThreadId, 0);
    setScopeCompanionLink(scopeKey, companionThreadId);

    let companionState: "idle" | "busy" | "closed";
    try {
      const threadRow = (await bb.sdk.threads.get({
        threadId: companionThreadId,
      })) as unknown as Record<string, unknown>;
      companionState = inspectCompanionThreadState(threadRow);
    } catch (err) {
      if (isThreadClosedError(err)) {
        // Re-check companionRepo in case the owner switched to a new right chat while looking up the old one.
        const latestLookup = await resolveCompanionIdSafe(scopeKey);
        if (!latestLookup.ok) {
          scheduleRelayRetry(scopeKey);
          return false;
        }
        if (latestLookup.companionId && latestLookup.companionId !== companionThreadId) {
          setScopeCompanionLink(scopeKey, latestLookup.companionId);
          return true;
        }
        await dropPendingQueue(scopeKey, "companion-missing");
        return false;
      }
      scheduleRelayRetry(scopeKey);
      return false;
    }

    if (companionState === "closed") {
      const latestLookup = await resolveCompanionIdSafe(scopeKey);
      if (!latestLookup.ok) {
        scheduleRelayRetry(scopeKey);
        return false;
      }
      if (latestLookup.companionId && latestLookup.companionId !== companionThreadId) {
        setScopeCompanionLink(scopeKey, latestLookup.companionId);
        return true;
      }
      await dropPendingQueue(scopeKey, "companion-closed");
      return false;
    }

    if (companionState === "busy") {
      // Right chat is busy — keep turns accumulated until companion finishes its turn.
      bb.log.debug(
        `[copilot.watch] defer-companion-busy scope=${scopeKey} companion=${companionThreadId} pending=${undelivered.length}`,
      );
      return false;
    }

    const batchKeys = [...alreadyDeliveredKeys, ...undelivered.map((t) => t.turnKey)];
    const mainThreadId = scopeKey.startsWith("thread:") ? scopeKey.slice("thread:".length) : "";
    const toSend: WatchPendingTurn[] = [];
    for (let i = 0; i < undelivered.length; i += 1) {
      const item = undelivered[i]!;
      const nextTurnStart = undelivered[i + 1]?.turnStartedAt ?? 0;
      const effectiveEnd =
        item.turnEndedAt && item.turnEndedAt > 0
          ? nextTurnStart > 0
            ? Math.min(item.turnEndedAt, nextTurnStart - 1)
            : item.turnEndedAt
          : nextTurnStart > 0
            ? nextTurnStart - 1
            : 0;
      if (
        mainThreadId &&
        (await hasDirectTellFromLeftToCompanion(
          mainThreadId,
          companionThreadId,
          item.turnStartedAt ?? 0,
          effectiveEnd,
        ))
      ) {
        bb.log.info(
          `[copilot.watch] skip-direct-tell-on-flush scope=${scopeKey} companion=${companionThreadId} turnKey=${item.turnKey}`,
        );
        await watchMandateService
          ?.advanceTriggerOnDirectTell(
            scopeKey,
            companionThreadId,
            item.turnKey,
            item.turnStartedAt ?? 0,
          )
          .catch(() => undefined);
        continue;
      }
      toSend.push(item);
    }

    // Re-check current companion right before calling threads.send so a mid-check switch goes to the new chat.
    const targetLookup = await resolveCompanionIdSafe(scopeKey);
    if (!targetLookup.ok) {
      scheduleRelayRetry(scopeKey);
      return false;
    }
    const targetCompanionId = targetLookup.companionId;
    if (!targetCompanionId) {
      await dropPendingQueue(scopeKey, "no-companion-before-send");
      return false;
    }
    if (targetCompanionId !== companionThreadId) {
      setScopeCompanionLink(scopeKey, targetCompanionId);
      return true;
    }

    if (toSend.length > 0) {
      const prefs = await getPrefs().catch(() => null);
      const sampleText = toSend.map((t) => `${t.ownerMessage}\n${t.agentReply}`).join("\n");
      const locale = resolveWatchLocale(prefs ?? ({ uiLocale: "auto" } as ProfiPrefs), sampleText);
      const latestTurnKey = toSend[toSend.length - 1]!.turnKey;
      const mandateContext = watchMandateService
        ? await watchMandateService
            .getRelayContext(scopeKey, targetCompanionId, latestTurnKey)
            .catch(() => ({ kind: "none" as const }))
        : { kind: "none" as const };
      const built = buildWatchRelayMessage({ turns: toSend, locale, mandateContext });

      // Re-verify mode, companion binding, and binding epoch immediately before calling threads.send
      // so a concurrent mode switch, detach, or companion rebind never leaks a relay.
      if (disposed || getModeEpoch(scopeKey) !== startModeEpoch) {
        clearRelayRetry(scopeKey);
        bb.log.debug(
          `[copilot.watch] flush-aborted-rebind scope=${scopeKey} companion=${targetCompanionId} reason=mode-epoch-changed`,
        );
        return false;
      }
      let latestModeState: CopilotState;
      try {
        latestModeState = await copilotRepo.getState(scopeKey);
      } catch {
        scheduleRelayRetry(scopeKey);
        return false;
      }
      if (disposed || latestModeState.mode !== "watch") {
        clearRelayRetry(scopeKey);
        bb.log.debug(
          `[copilot.watch] abort-before-send scope=${scopeKey} mode=${latestModeState.mode}`,
        );
        return false;
      }
      const preSendLookup = await resolveCompanionIdSafe(scopeKey);
      if (!preSendLookup.ok) {
        scheduleRelayRetry(scopeKey);
        return false;
      }
      if (preSendLookup.companionId !== targetCompanionId) {
        clearRelayRetry(scopeKey);
        bb.log.debug(
          `[copilot.watch] flush-aborted-rebind scope=${scopeKey} expectedCompanion=${targetCompanionId} currentCompanion=${preSendLookup.companionId ?? "none"}`,
        );
        return false;
      }
      const preSendOwnership = await checkCompanionOwnership(scopeKey, targetCompanionId);
      if (preSendOwnership === "error") {
        scheduleRelayRetry(scopeKey);
        return false;
      }
      if (preSendOwnership === "mismatch") {
        clearRelayRetry(scopeKey);
        bb.log.debug(
          `[copilot.watch] flush-aborted-owner-mismatch scope=${scopeKey} companion=${targetCompanionId}`,
        );
        return false;
      }
      if (initialBindingEpoch > 0) {
        const currentBindingEpoch = await readBindingEpoch(scopeKey, targetCompanionId, -1);
        if (currentBindingEpoch !== initialBindingEpoch) {
          clearRelayRetry(scopeKey);
          bb.log.debug(
            `[copilot.watch] flush-aborted-rebind scope=${scopeKey} companion=${targetCompanionId} initialEpoch=${initialBindingEpoch} currentEpoch=${currentBindingEpoch}`,
          );
          return false;
        }
      }

      const compMeta = unwrapMetadata(
        await bb.sdk.threads
          .getPluginMetadata({ pluginId: bb.pluginId, threadId: targetCompanionId })
          .catch(() => ({})),
      );
      const pendingRebind = compMeta.rebindNotice as RebindNoticeMetadata | undefined;
      const rebindNoticeBlock =
        pendingRebind && typeof pendingRebind === "object" && !pendingRebind.deliveredAt
          ? formatRebindPromptBlock(pendingRebind)
          : "";
      const sendInput = rebindNoticeBlock
        ? ([
            {
              type: "text" as const,
              text: rebindNoticeBlock,
              visibility: "agent-only" as const,
              mentions: [],
            },
            ...built.input,
          ] as Parameters<typeof bb.sdk.threads.send>[0]["input"])
        : built.input;

      let sendRes: Awaited<ReturnType<typeof bb.sdk.threads.send>>;
      try {
        sendRes = await bb.sdk.threads.send({
          threadId: targetCompanionId,
          input: sendInput,
          originPluginId: bb.pluginId,
          mode: "queue-if-active",
        });
        if (!sendRes || !(sendRes as { ok?: boolean }).ok) {
          throw new Error("send-rejected");
        }
      } catch (err) {
        if (isThreadClosedError(err)) {
          const latestLookup = await resolveCompanionIdSafe(scopeKey);
          if (!latestLookup.ok) {
            scheduleRelayRetry(scopeKey);
            return false;
          }
          if (latestLookup.companionId && latestLookup.companionId !== targetCompanionId) {
            setScopeCompanionLink(scopeKey, latestLookup.companionId);
            return true;
          }
          await dropPendingQueue(scopeKey, "companion-closed-on-send");
          return false;
        }
        scheduleRelayRetry(scopeKey);
        return false;
      }

      if (rebindNoticeBlock && pendingRebind) {
        await bb.sdk.threads
          .updatePluginMetadata({
            pluginId: bb.pluginId,
            threadId: targetCompanionId,
            set: {
              rebindNotice: JSON.parse(
                JSON.stringify({ ...pendingRebind, deliveredAt: Date.now() }),
              ) as unknown as Record<string, never>,
            },
          })
          .catch(() => undefined);
        bb.log.debug(
          `[companion.rebind] attached-notice-to-watch-relay companion=${targetCompanionId} scope=${scopeKey}`,
        );
      }

      if (sendRes.delivery === "queued" && sendRes.queuedMessage?.id) {
        await recordWatchReceipt({
          scopeKey,
          threadId: targetCompanionId,
          queuedMessageId: sendRes.queuedMessage.id,
          turnKeys: toSend.map((t) => t.turnKey),
          createdAt: Date.now(),
        });
      }

      activeAutoRelayCompanions.add(targetCompanionId);
    }

    // Record delivered keys in memory IMMEDIATELY after send succeeds so a KV write error can never loop.
    rememberDeliveredKeys(scopeKey, batchKeys);
    clearRelayRetry(scopeKey);

    const updatedState = await persistDeliveredKeys(scopeKey, batchKeys);

    if (toSend.length > 0) {
      bb.log.info(
        `[copilot.watch] relayed scope=${scopeKey} companion=${targetCompanionId} turns=${toSend.length}`,
      );
    }

    if (updatedState?.watchPendingTurns?.length && updatedState.mode === "watch") {
      setScopeCompanionLink(scopeKey, targetCompanionId);
    }
    return false;
  };

  const flushPendingTurns = async (scopeKey: string): Promise<void> => {
    if (disposed) return;
    const existing = flushInFlight.get(scopeKey);
    if (existing) {
      // Signal the active flush runner to re-scan once its current pass finishes so new turns never stall.
      flushRescanRequested.add(scopeKey);
      await existing;
      if (flushRescanRequested.delete(scopeKey) && !disposed) {
        await flushPendingTurns(scopeKey);
      }
      return;
    }

    const run = (async () => {
      let passes = 0;
      while (!disposed && passes < 5) {
        passes += 1;
        flushRescanRequested.delete(scopeKey);
        const shouldContinue = await flushPendingTurnsOnce(scopeKey);
        if (!shouldContinue && !flushRescanRequested.has(scopeKey)) {
          break;
        }
      }
    })();

    flushInFlight.set(scopeKey, run);
    try {
      await run;
    } finally {
      if (flushInFlight.get(scopeKey) === run) {
        flushInFlight.delete(scopeKey);
      }
    }
  };

  const prepareWatchBaseline = async (
    scopeKey: string,
    mainThreadId?: string | null,
  ): Promise<{ baselineTurnKey?: string; enabledAt: number }> => {
    bumpModeEpoch(scopeKey);
    clearRelayRetry(scopeKey);
    const resolvedThreadId =
      mainThreadId?.trim() ||
      (scopeKey.startsWith("thread:") ? scopeKey.slice("thread:".length) : "");

    let baselineTurnKey: string | undefined;
    if (resolvedThreadId) {
      const latestTurn = await readLatestLeftTurn(resolvedThreadId).catch(() => null);
      if (latestTurn) {
        baselineTurnKey = computeTurnKey(latestTurn);
      }
    }

    const enabledAt = Date.now();
    bb.log.debug(
      `[copilot.watch] watch-enabled scope=${scopeKey} baseline=${baselineTurnKey ? "captured" : "none"}`,
    );
    return {
      ...(baselineTurnKey ? { baselineTurnKey } : {}),
      enabledAt,
    };
  };

  const cancelForScope = async (scopeKey: string, reason = "mode-changed"): Promise<void> => {
    bumpScopeEpoch(scopeKey, reason);
    bumpModeEpoch(scopeKey);
    clearRelayRetry(scopeKey);
    unlinkScopeFromCompanions(scopeKey);
    const jobKey = `${WATCH_JOB_KEY_PREFIX}${scopeKey}`;
    const cancelled = workerRunner.cancelByKey(jobKey, reason);
    if (cancelled) {
      bb.log.debug(`[copilot.watch] cancel-stale scope=${scopeKey} reason=${reason}`);
    }
    if (pendingDraftResolvers.has(scopeKey)) {
      await settlePendingDraftCheck(scopeKey, reason);
    } else if (cancelled) {
      await copilotRepo.setChecking(scopeKey, false).catch(() => undefined);
    }
    await copilotRepo
      .updateState(scopeKey, (latest) => {
        if (!latest.watchPendingTurns?.length) return null;
        const { watchPendingTurns: _drop, ...rest } = latest;
        return rest;
      })
      .catch(() => undefined);
  };

  const onLeftThreadActivity = async (threadId: string): Promise<void> => {
    const cleanId = typeof threadId === "string" ? threadId.trim() : "";
    if (!cleanId) return;
    const scopeKey = `thread:${cleanId}`;
    bumpScopeEpoch(scopeKey, "stale-activity");
    const jobKey = `${WATCH_JOB_KEY_PREFIX}${scopeKey}`;
    const cancelled = workerRunner.cancelByKey(jobKey, "stale-activity");
    if (cancelled) {
      bb.log.debug(`[copilot.watch] cancel-stale scope=${scopeKey} reason=stale-activity`);
    }
    if (pendingDraftResolvers.has(scopeKey)) {
      await settlePendingDraftCheck(scopeKey, "stale-activity");
    } else if (cancelled) {
      await copilotRepo.setChecking(scopeKey, false).catch(() => undefined);
    }
  };

  const captureScopeEpoch = (threadId: string): number => {
    const cleanId = typeof threadId === "string" ? threadId.trim() : "";
    if (!cleanId) return 0;
    return getScopeEpoch(`thread:${cleanId}`);
  };

  const onLeftThreadIdle = async (
    payload: {
      thread?: unknown;
      lastAssistantText?: string | null;
    },
    _expectedEpoch?: number,
  ): Promise<void> => {
    if (disposed) return;
    const thread = asRecord(payload?.thread);
    if (!thread) return;
    const threadId = typeof thread.id === "string" ? thread.id.trim() : "";
    if (!threadId) return;

    const serviceReason = isProfiServiceThread(thread, bb.pluginId);
    if (serviceReason) {
      bb.log.debug(
        `[copilot.watch] skip-service-thread thread=${threadId} reason=${serviceReason}`,
      );
      return;
    }

    const scopeKey = `thread:${threadId}`;
    const startModeEpoch = getModeEpoch(scopeKey);
    await enqueueIdleForScope(scopeKey, async () => {
      if (disposed || getModeEpoch(scopeKey) !== startModeEpoch) return;
      const state = await copilotRepo.getState(scopeKey);
      if (state.mode !== "watch" || getModeEpoch(scopeKey) !== startModeEpoch) {
        bb.log.debug(`[copilot.watch] skip-mode scope=${scopeKey} mode=${state.mode}`);
        return;
      }

      const companionThreadId = await companionRepo.getCompanionId(scopeKey).catch(() => null);
      if (!companionThreadId) {
        bb.log.debug(`[copilot.watch] skip-no-companion scope=${scopeKey}`);
        return;
      }
      if (companionThreadId === threadId) {
        bb.log.debug(`[copilot.watch] skip-self-companion scope=${scopeKey}`);
        return;
      }

      // Check companion existence before queueing; never spawn a new companion in Watch mode.
      try {
        const compRow = (await bb.sdk.threads.get({
          threadId: companionThreadId,
        })) as unknown as Record<string, unknown>;
        if (inspectCompanionThreadState(compRow) === "closed") {
          await dropPendingQueue(scopeKey, "companion-closed");
          return;
        }
      } catch (err) {
        if (isThreadClosedError(err)) {
          await dropPendingQueue(scopeKey, "companion-missing");
          return;
        }
        // Transient lookup error — continue queueing so retry can flush when BB recovers.
      }

      const turn = await readLatestLeftTurn(threadId, payload.lastAssistantText);
      if (!turn || getModeEpoch(scopeKey) !== startModeEpoch) {
        if (!turn) bb.log.debug(`[copilot.watch] skip-empty-turn scope=${scopeKey}`);
        return;
      }

      // Anti-loop: allow mandate-sent turns (originPluginId === bb.pluginId + mandate signature)
      // and owner-requested Profi->left tasks to relay back (unless left replied directly),
      // while skipping auto-relay loops where left was messaged via bb thread tell during an auto-relay turn.
      const isMandateTurn = watchMandateService
        ? await watchMandateService
            .isMandateOwnedLeftTurn(scopeKey, companionThreadId, {
              originPluginId: turn.originPluginId,
              ownerMessage: turn.ownerMessage,
              turnStartedAt: turn.turnStartedAt,
              requestSequence: turn.requestSequence,
            })
            .catch(() => false)
        : false;
      if (isMandateTurn && turn.messageSource !== "profi-mandate") {
        turn.messageSource = "profi-mandate";
      }
      if (!isMandateTurn && turn.senderThreadId && turn.senderThreadId === companionThreadId) {
        const isLoop = await isCompanionAutoRelayLoop(companionThreadId, turn.turnStartedAt);
        if (isLoop) {
          bb.log.debug(`[copilot.watch] skip-auto-relay-loop scope=${scopeKey}`);
          return;
        }
      }

      const turnKey = computeTurnKey(turn);
      if (
        state.watchRelayedTurnKeys?.includes(turnKey) ||
        state.watchPendingTurns?.some((t) => t.turnKey === turnKey) ||
        hasDeliveredKeyInMemory(scopeKey, turnKey)
      ) {
        bb.log.debug(`[copilot.watch] skip-duplicate-turn scope=${scopeKey} turnKey=${turnKey}`);
        return;
      }

      const latestTurnTs = Math.max(turn.latestEventCreatedAt, turn.replyCreatedAt);
      if (latestTurnTs > 0 && state.watchEnabledAt && latestTurnTs < state.watchEnabledAt) {
        bb.log.debug(`[copilot.watch] skip-pre-watch-turn scope=${scopeKey} turnKey=${turnKey}`);
        return;
      }

      const idleObservedAt = Date.now();
      const threadUpdatedAt =
        typeof thread.updatedAt === "number" && Number.isFinite(thread.updatedAt)
          ? thread.updatedAt
          : 0;
      const turnEndedAt =
        turn.turnStartedAt > idleObservedAt
          ? Math.max(turn.latestEventCreatedAt, turn.replyCreatedAt, threadUpdatedAt)
          : Math.max(turn.latestEventCreatedAt, turn.replyCreatedAt, threadUpdatedAt, idleObservedAt);

      // Item 6: if left agent already sent a direct `bb thread tell` to this companion during this turn
      // (including AFTER the final agentMessage text, up through turn end), skip relay.
      const alreadyTold = await hasDirectTellFromLeftToCompanion(
        threadId,
        companionThreadId,
        turn.turnStartedAt,
        turn.turnStartedAt > idleObservedAt ? 0 : turnEndedAt,
      );
      if (alreadyTold) {
        bb.log.info(
          `[copilot.watch] skip-direct-tell scope=${scopeKey} companion=${companionThreadId} turnKey=${turnKey}`,
        );
        await watchMandateService
          ?.advanceTriggerOnDirectTell(
            scopeKey,
            companionThreadId,
            turnKey,
            turn.turnStartedAt,
          )
          .catch(() => undefined);
        rememberDeliveredKeys(scopeKey, [turnKey]);
        await persistDeliveredKeys(scopeKey, [turnKey]);
        return;
      }

      if (getModeEpoch(scopeKey) !== startModeEpoch) return;

      const prefs = await getPrefs().catch(() => null);
      const locale = resolveWatchLocale(
        prefs ?? ({ uiLocale: "auto" } as ProfiPrefs),
        `${turn.ownerMessage}\n${turn.agentReply}`,
      );
      const clippedOwner = truncateWatchOwnerMessage(turn.ownerMessage, locale);
      const clippedReply = truncateWatchReply(turn.agentReply, locale);
      const pendingTurn: WatchPendingTurn = {
        turnKey,
        ownerMessage: clippedOwner.text,
        ...(turn.messageSource !== "owner" ? { messageSource: turn.messageSource } : {}),
        ...(clippedOwner.truncated ? { ownerTruncated: true } : {}),
        agentReply: clippedReply.text,
        ...(clippedReply.truncated ? { replyTruncated: true } : {}),
        ...(turn.turnStartedAt > 0 ? { turnStartedAt: turn.turnStartedAt } : {}),
        ...(turnEndedAt > 0 ? { turnEndedAt } : {}),
        capturedAt: idleObservedAt,
      };

      const queuedRes = await copilotRepo.updateState(scopeKey, (latest) => {
        if (latest.mode !== "watch" || getModeEpoch(scopeKey) !== startModeEpoch) return null;
        if (
          latest.watchRelayedTurnKeys?.includes(turnKey) ||
          latest.watchPendingTurns?.some((t) => t.turnKey === turnKey) ||
          hasDeliveredKeyInMemory(scopeKey, turnKey)
        ) {
          return null;
        }
        const combined = [...(latest.watchPendingTurns ?? []), pendingTurn];
        const bounded = boundWatchPendingTurns(combined);
        return {
          ...latest,
          watchPendingTurns: bounded,
        };
      });

      if (!queuedRes.updated || getModeEpoch(scopeKey) !== startModeEpoch) return;
      setScopeCompanionLink(scopeKey, companionThreadId);
      await flushPendingTurns(scopeKey);
    });
  };

  const onCompanionThreadSettled = async (companionThreadId: string): Promise<void> => {
    if (disposed || !companionThreadId) return;
    activeAutoRelayCompanions.delete(companionThreadId);
    if (restorePromise) await restorePromise.catch(() => undefined);
    await pruneSettledReceiptsForCompanion(companionThreadId, { checkQueueList: true });
    const scopes = companionToScopes.get(companionThreadId);
    if (!scopes || scopes.size === 0) return;
    for (const scopeKey of [...scopes]) {
      const currentCompanionId = await companionRepo.getCompanionId(scopeKey).catch(() => null);
      if (currentCompanionId !== companionThreadId) {
        setScopeCompanionLink(scopeKey, currentCompanionId);
      }
      await flushPendingTurns(scopeKey);
    }
  };

  const onCompanionThreadClosed = async (companionThreadId: string): Promise<void> => {
    if (!companionThreadId) return;
    activeAutoRelayCompanions.delete(companionThreadId);
    if (restorePromise) await restorePromise.catch(() => undefined);
    await pruneSettledReceiptsForCompanion(companionThreadId, { checkQueueList: false });
    const scopes = companionToScopes.get(companionThreadId);
    if (!scopes || scopes.size === 0) return;
    companionToScopes.delete(companionThreadId);
    for (const scopeKey of [...scopes]) {
      // Never drop the queue if the owner already switched this scope to a newer right chat or on transient lookup failure.
      const currentLookup = await resolveCompanionIdSafe(scopeKey);
      if (!currentLookup.ok) {
        scheduleRelayRetry(scopeKey);
        continue;
      }
      if (currentLookup.companionId && currentLookup.companionId !== companionThreadId) {
        setScopeCompanionLink(scopeKey, currentLookup.companionId);
        await flushPendingTurns(scopeKey);
      } else {
        await dropPendingQueue(scopeKey, "companion-closed-event");
      }
    }
  };

  const onCompanionChanged = async (
    scopeKey: string,
    opts?: { flush?: boolean },
  ): Promise<void> => {
    if (disposed || !scopeKey) return;
    if (restorePromise) await restorePromise.catch(() => undefined);
    const currentCompanionId = await companionRepo.getCompanionId(scopeKey).catch(() => null);
    setScopeCompanionLink(scopeKey, currentCompanionId);
    if (currentCompanionId && opts?.flush === true) {
      await flushPendingTurns(scopeKey);
    }
  };

  const onScopeDetached = async (
    scopeKey: string,
    companionThreadId: string,
    opts?: { keepPendingTurns?: boolean },
  ): Promise<void> => {
    if (!scopeKey) return;
    if (restorePromise) await restorePromise.catch(() => undefined);
    const keepPendingTurns = Boolean(opts?.keepPendingTurns);
    if (!keepPendingTurns) {
      bumpScopeEpoch(scopeKey, "scope-detached");
      bumpModeEpoch(scopeKey);
      clearRelayRetry(scopeKey);
      flushRescanRequested.delete(scopeKey);
    }

    if (companionThreadId) {
      const linkedScopes = companionToScopes.get(companionThreadId);
      if (linkedScopes) {
        linkedScopes.delete(scopeKey);
        if (linkedScopes.size === 0) companionToScopes.delete(companionThreadId);
      }
    }

    const inFlight = flushInFlight.get(scopeKey);
    if (inFlight) {
      await inFlight.catch(() => undefined);
    }

    let droppedPending = 0;
    let cancelledQueued = 0;
    const receipts = await loadWatchReceipts(scopeKey);
    const matching = companionThreadId
      ? receipts.filter((r) => r.threadId === companionThreadId)
      : [];
    const otherReceipts = companionThreadId
      ? receipts.filter((r) => r.threadId !== companionThreadId)
      : [];
    const queue = bb.sdk?.threads?.queuedMessages;
    const deleteFailedIds = new Set<string>();

    let threadConfirmedClosed = false;
    for (const receipt of matching) {
      try {
        const res = await queue?.delete?.({
          threadId: companionThreadId,
          queuedMessageId: receipt.queuedMessageId,
        });
        if (res?.ok && res.progress !== "in-progress") {
          cancelledQueued += 1;
        } else {
          deleteFailedIds.add(receipt.queuedMessageId);
        }
      } catch (err) {
        if (isThreadClosedError(err)) {
          threadConfirmedClosed = true;
        } else {
          deleteFailedIds.add(receipt.queuedMessageId);
        }
      }
    }

    let survivingIds: Set<string> | null = null;
    if (!threadConfirmedClosed && matching.length > 0 && typeof queue?.list === "function") {
      try {
        const rows = await queue.list({ threadId: companionThreadId });
        if (Array.isArray(rows)) {
          survivingIds = new Set(
            rows
              .map((row) => asRecord(row))
              .map((rec) => (typeof rec?.id === "string" ? rec.id : ""))
              .filter(Boolean),
          );
        }
      } catch (err) {
        if (isThreadClosedError(err)) {
          threadConfirmedClosed = true;
        }
      }
    }

    const survivingReceipts = threadConfirmedClosed
      ? []
      : matching.filter(
          (receipt) =>
            deleteFailedIds.has(receipt.queuedMessageId) ||
            Boolean(survivingIds?.has(receipt.queuedMessageId)),
        );

    if (survivingReceipts.length > 0) {
      for (const receipt of survivingReceipts) {
        bb.log.warn(
          `[copilot.watch] scope-detached-queued-survived scope=${scopeKey} companion=${companionThreadId} row=${receipt.queuedMessageId}`,
        );
      }
      const preserved = mergeWatchReceipts(otherReceipts, survivingReceipts);
      await saveWatchReceipts(scopeKey, preserved);
      bb.log.warn(
        `[copilot.watch] scope-detach-failed-surviving-queue scope=${scopeKey} companion=${companionThreadId} surviving=${survivingReceipts.length}`,
      );
      throw new Error(
        `Failed to clear ${survivingReceipts.length} queued Watch message(s) on ${companionThreadId} before detach.`,
      );
    }

    if (!keepPendingTurns) {
      await copilotRepo
        .updateState(scopeKey, (latest) => {
          if (!latest.watchPendingTurns?.length) return null;
          droppedPending = latest.watchPendingTurns.length;
          const { watchPendingTurns: _drop, ...rest } = latest;
          return rest;
        })
        .catch(() => undefined);
    }

    if (otherReceipts.length > 0) {
      await saveWatchReceipts(scopeKey, otherReceipts);
    } else {
      watchRelayReceipts.delete(scopeKey);
      await bb.storage.kv.delete(watchReceiptsKey(scopeKey)).catch(() => undefined);
    }

    bb.log.info(
      `[copilot.watch] scope-detached scope=${scopeKey} companion=${companionThreadId} keepPending=${keepPendingTurns} droppedPending=${droppedPending} cancelledQueued=${cancelledQueued}`,
    );
  };

  const onDirectTellObserved: WatchObserverService["onDirectTellObserved"] = (entry) => {
    if (!entry?.threadId || !entry?.senderThreadId) return;
    if (entry.originPluginId === bb.pluginId) return;
    const pairKey = `${entry.senderThreadId}:${entry.threadId}`;
    const ts =
      typeof entry.createdAt === "number" && Number.isFinite(entry.createdAt)
        ? entry.createdAt
        : Date.now();
    const key = `live:${pairKey}:${entry.id ?? ts}`;
    let list = directTellEntries.get(pairKey);
    if (!list) {
      list = [];
      directTellEntries.set(pairKey, list);
    }
    if (!list.some((item) => item.key === key)) {
      list.push({ createdAt: ts, key });
      if (list.length > 20) list.splice(0, list.length - 20);
    }
    if (directTellEntries.size > 500) {
      const oldest = directTellEntries.keys().next().value;
      if (oldest !== undefined) directTellEntries.delete(oldest);
    }
  };

  const restorePendingRelays = async (): Promise<void> => {
    if (disposed) return;
    const run = (async () => {
      try {
        const scopes = await copilotRepo.listStateScopes();
        for (const scopeKey of scopes) {
          if (disposed) return;
          const state = await copilotRepo.getState(scopeKey).catch(() => null);
          if (!state || state.mode !== "watch" || !state.watchPendingTurns?.length) continue;
          const compLookup = await resolveCompanionIdSafe(scopeKey);
          if (!compLookup.ok) {
            scheduleRelayRetry(scopeKey);
            continue;
          }
          if (!compLookup.companionId) {
            await dropPendingQueue(scopeKey, "restore-no-companion");
            continue;
          }
          setScopeCompanionLink(scopeKey, compLookup.companionId);
          void flushPendingTurns(scopeKey);
        }
      } catch {
        bb.log.warn("[copilot.watch] restore-pending-relays-failed");
      }
    })();
    restorePromise = run;
    await run;
  };

  const checkDraft = async (input: WatchDraftCheckInput): Promise<WatchDraftCheckResult> => {
    const scopeKey = typeof input.scopeKey === "string" ? input.scopeKey.trim() : "";
    const mainThreadId = typeof input.mainThreadId === "string" ? input.mainThreadId.trim() : "";
    const { draftText, locale: requestedLocale } = input;
    if (!mainThreadId || scopeKey !== `thread:${mainThreadId}`) {
      bb.log.warn(
        `[copilot.watch] scope-thread-mismatch scope=${scopeKey} mainThreadId=${mainThreadId}`,
      );
      const fallbackScope = scopeKey || (mainThreadId ? `thread:${mainThreadId}` : "unknown");
      const state = await copilotRepo
        .getState(fallbackScope)
        .catch(() => normalizeCopilotState(fallbackScope, null));
      return { ok: false, outcome: "error", state, error: "scope-mismatch" };
    }

    const startEpoch = bumpScopeEpoch(scopeKey, "draft-check");
    const startDraftEpoch = bumpDraftEpoch(scopeKey, "draft-check");
    const isDraftStale = (): boolean =>
      getScopeEpoch(scopeKey) !== startEpoch || getDraftEpoch(scopeKey) !== startDraftEpoch;

    const jobKey = `${WATCH_JOB_KEY_PREFIX}${scopeKey}`;
    const readStateClearingIfIdle = async (fallback: CopilotState): Promise<CopilotState> => {
      if (!workerRunner.hasJobKey(jobKey)) {
        return copilotRepo.setChecking(scopeKey, false).catch(() =>
          copilotRepo.getState(scopeKey).catch(() => fallback),
        );
      }
      return copilotRepo.getState(scopeKey).catch(() => fallback);
    };
    const cancelledPrev = workerRunner.cancelByKey(jobKey, "draft-check");
    if (cancelledPrev) {
      bb.log.debug(`[copilot.watch] cancel-stale scope=${scopeKey} reason=draft-check`);
    }
    if (pendingDraftResolvers.has(scopeKey)) {
      await settlePendingDraftCheck(scopeKey, "superseded");
      if (isDraftStale()) {
        bb.log.debug(
          `[FIX:verify-watch-draft-preflight-invalidation] [copilot.watch] abort-stale-draft scope=${scopeKey} stage=after-supersede startEpoch=${startEpoch} currentEpoch=${getScopeEpoch(scopeKey)}`,
        );
        const latest = await copilotRepo.getState(scopeKey);
        return { ok: false, outcome: "error", state: latest, error: "cancelled" };
      }
    } else if (cancelledPrev) {
      await copilotRepo.setChecking(scopeKey, false).catch(() => undefined);
    }

    const [prefs, initialState] = await Promise.all([getPrefs(), copilotRepo.getState(scopeKey)]);
    if (isDraftStale()) {
      bb.log.debug(
        `[FIX:verify-watch-draft-preflight-invalidation] [copilot.watch] abort-stale-draft scope=${scopeKey} stage=after-preflight-read startEpoch=${startEpoch} currentEpoch=${getScopeEpoch(scopeKey)}`,
      );
      const latest = await copilotRepo.getState(scopeKey);
      return { ok: false, outcome: "error", state: latest, error: "cancelled" };
    }

    if (initialState.mode !== "watch") {
      const modeErr = initialState.mode === "off" ? "mode-off" : "mode-not-watch";
      bb.log.debug(
        `[FIX:verify-off-draft-model-call] [copilot.watch] skip-mode scope=${scopeKey} mode=${initialState.mode} source=draft-check`,
      );
      return { ok: false, outcome: "error", state: initialState, error: modeErr };
    }

    const triple = resolveObserverModelTriple(prefs);
    if (!triple) {
      bb.log.debug(`[copilot.watch] no-fast-model scope=${scopeKey} source=draft-check`);
      return { ok: false, outcome: "error", state: initialState, error: "no-fast-model" };
    }

    const log = `[FIX:verify-watch-draft-preparation-stuck-checking] [copilot.watch] scope=${scopeKey}`;
    bb.log.debug(`${log} prepare-draft`);
    let projectId: string;
    let environmentId: string | null;
    let prompt: string;
    try {
      const threadCtx = await mainThreadReader.resolveMainThreadContext(mainThreadId);
      if (isDraftStale()) {
        const latest = await readStateClearingIfIdle(initialState);
        return { ok: false, outcome: "error", state: latest, error: "cancelled" };
      }
      if (!threadCtx.projectId) {
        bb.log.warn(
          `[copilot.watch] draft-project-unresolved scope=${scopeKey} mainThreadId=${mainThreadId}`,
        );
        const latest = await readStateClearingIfIdle(initialState);
        return { ok: false, outcome: "error", state: latest, error: "project-unresolved" };
      }
      const mainCtx = await mainThreadReader.readMainThreadContext(mainThreadId, 6);
      projectId = threadCtx.projectId;
      environmentId = threadCtx.environmentId;
      prompt = buildWatchDraftCheckPrompt({
        draftText,
        recentMessages: mainCtx.messages,
        recentHints: initialState.seenFingerprints,
        locale: resolveWatchLocale(prefs, draftText, requestedLocale),
      });
    } catch (err) {
      const stale = isDraftStale();
      const error = stale ? "cancelled" : toSafeWatchErrorCode(err, "preparation_error");
      bb.log.warn(`${log} prepare-draft-failed code=${error}`);
      const state = stale
        ? await copilotRepo.getState(scopeKey).catch(() => initialState)
        : await readStateClearingIfIdle(initialState);
      return { ok: false, outcome: "error", state, error };
    }

    const marked = await copilotRepo.updateState(scopeKey, (latest) => {
      if (isDraftStale() || latest.mode !== "watch") return null;
      return {
        ...latest,
        activeHint: latest.activeHint?.source === "draft-check" ? null : latest.activeHint,
        checking: true,
        checkingSource: "draft-check",
      };
    });
    if (!marked.updated) {
      bb.log.debug(
        `[FIX:verify-watch-draft-preflight-invalidation] [copilot.watch] abort-stale-draft scope=${scopeKey} stage=before-set-checking startEpoch=${startEpoch} currentEpoch=${getScopeEpoch(scopeKey)}`,
      );
      return { ok: false, outcome: "error", state: marked.state, error: "cancelled" };
    }
    if (isDraftStale()) {
      bb.log.debug(
        `[FIX:verify-watch-draft-preflight-invalidation] [copilot.watch] abort-stale-draft scope=${scopeKey} stage=after-set-checking startEpoch=${startEpoch} currentEpoch=${getScopeEpoch(scopeKey)}`,
      );
      const latest = await readStateClearingIfIdle(marked.state);
      return { ok: false, outcome: "error", state: latest, error: "cancelled" };
    }

    bb.log.debug(`${log} spawn-draft-check model=${triple.providerId}/${triple.model}`);

    return new Promise<WatchDraftCheckResult>((resolve) => {
      let settled = false;
      let lifecycleStarted = false;
      const finish = (result: WatchDraftCheckResult): void => {
        if (settled) return;
        settled = true;
        if (pendingDraftResolvers.get(scopeKey) === cancel) {
          pendingDraftResolvers.delete(scopeKey);
        }
        resolve(result);
      };

      const cancel = (error: string, state?: CopilotState): void => {
        finish({
          ok: false,
          outcome: "error",
          state: state ?? normalizeCopilotState(scopeKey, { ...marked.state, checking: false }),
          error,
        });
      };
      pendingDraftResolvers.set(scopeKey, cancel);

      void workerRunner
        .spawn({
          jobKey,
          replaceExisting: true,
          projectId,
          environmentId,
          lifecycleOwnerThreadId: mainThreadId,
          providerId: triple.providerId,
          model: triple.model,
          reasoningLevel: triple.reasoningLevel,
          title: `${WATCH_WORKER_TITLE_PREFIX}${scopeKey.slice(-16)}`,
          pluginMetadata: {
            role: "profi-copilot-watcher",
            scopeKey,
            mainThreadId,
          },
          prompt,
          timeoutMs: WATCH_WORKER_TIMEOUT_MS,
          onSuccess: async (lastAssistantText) => {
            lifecycleStarted = true;
            try {
              if (isDraftStale()) {
                bb.log.debug(
                  `[FIX:verify-watch-draft-preflight-invalidation] [copilot.watch] discard-stale-draft-result scope=${scopeKey} startEpoch=${startEpoch} currentEpoch=${getScopeEpoch(scopeKey)}`,
                );
                const updated = await readStateClearingIfIdle(initialState);
                finish({ ok: false, outcome: "error", state: updated, error: "cancelled" });
                return;
              }
              const decision = parseWatchWorkerOutput(lastAssistantText ?? "");
              if (decision.action === "silent") {
                if (isWatchParseErrorReason(decision.reason)) {
                  const errCode = decision.reason ?? "malformed_json";
                  bb.log.warn(
                    `[copilot.watch] invalid-draft-output scope=${scopeKey} source=draft-check code=${errCode}`,
                  );
                  const updated = await copilotRepo.setChecking(scopeKey, false);
                  finish({ ok: false, outcome: "error", state: updated, error: errCode });
                  return;
                }
                bb.log.debug(
                  `[FIX:verify-watch-private-draft-logging] [copilot.watch] hint-silent scope=${scopeKey} source=draft-check reason=${decision.reason ?? "ok"}`,
                );
                const updated = await copilotRepo.setChecking(scopeKey, false);
                finish({ ok: true, outcome: "clean", state: updated });
                return;
              }

              const fingerprint = buildHintFingerprint(decision.kind, decision.message);
              let duplicate = false;
              let emitted = false;
              let blockedMode: CopilotState["mode"] | null = null;
              const updatedRes = await copilotRepo.updateState(scopeKey, (latest) => {
                if (isDraftStale()) {
                  return latest.checking && !workerRunner.hasJobKey(jobKey)
                    ? { ...latest, checking: false }
                    : null;
                }
                if (latest.mode !== "watch") {
                  blockedMode = latest.mode;
                  return latest.checking && !workerRunner.hasJobKey(jobKey)
                    ? { ...latest, checking: false }
                    : null;
                }
                if (isRepeatedHint(latest.seenFingerprints, fingerprint)) {
                  duplicate = true;
                  return latest.checking ? { ...latest, checking: false } : null;
                }
                const hint: CopilotHint = {
                  id: `hint_${randomUUID().replace(/-/g, "").slice(0, 10)}`,
                  kind: decision.kind,
                  message: decision.message,
                  ...(decision.suggestedPrompt ? { suggestedPrompt: decision.suggestedPrompt } : {}),
                  fingerprint,
                  createdAt: Date.now(),
                  source: "draft-check",
                };
                emitted = true;
                return {
                  ...latest,
                  activeHint: hint,
                  seenFingerprints: [...latest.seenFingerprints, fingerprint],
                  checking: false,
                };
              });
              if (blockedMode || isDraftStale()) {
                finish({
                  ok: false,
                  outcome: "error",
                  state: updatedRes.state,
                  error:
                    blockedMode === "off"
                      ? "mode-off"
                      : blockedMode
                        ? "mode-not-watch"
                        : "cancelled",
                });
                return;
              }
              if (duplicate) {
                bb.log.debug(
                  `[copilot.watch] hint-duplicate-suppressed scope=${scopeKey} source=draft-check kind=${decision.kind}`,
                );
                finish({ ok: true, outcome: "duplicate", state: updatedRes.state });
                return;
              }
              if (emitted) {
                bb.log.info(
                  `[copilot.watch] hint-emitted scope=${scopeKey} kind=${decision.kind} source=draft-check`,
                );
                finish({ ok: true, outcome: "hint", state: updatedRes.state });
                return;
              }
              finish({ ok: false, outcome: "error", state: updatedRes.state, error: "cancelled" });
            } catch (err) {
              const code = toSafeWatchErrorCode(err, "finalize_error");
              bb.log.warn(
                `[copilot.watch] finalize-error scope=${scopeKey} source=draft-check code=${code}`,
              );
              const updated = await readStateClearingIfIdle(initialState);
              finish({ ok: false, outcome: "error", state: updated, error: code });
            }
          },
          onError: async (reason) => {
            lifecycleStarted = true;
            const code = toSafeWatchErrorCode(reason, "provider_error");
            bb.log.warn(
              `[copilot.watch] worker-error scope=${scopeKey} source=draft-check code=${code}`,
            );
            const updated = await readStateClearingIfIdle(initialState);
            finish({ ok: false, outcome: "error", state: updated, error: code });
          },
        })
        .then(async (handle) => {
          if (!settled && !lifecycleStarted && !workerRunner.hasJob(handle.workerThreadId)) {
            bb.log.debug(
              `[FIX:verify-watch-draft-idle-overlap] [copilot.watch] settle-cancelled-in-flight-draft scope=${scopeKey} thread=${handle.workerThreadId}`,
            );
            const updated = await readStateClearingIfIdle(initialState);
            finish({ ok: false, outcome: "error", state: updated, error: "superseded" });
          }
        })
        .catch(async (err) => {
          const code = toSafeWatchErrorCode(err, "spawn_error");
          bb.log.warn(
            `[copilot.watch] spawn-error scope=${scopeKey} source=draft-check code=${code}`,
          );
          const updated = await readStateClearingIfIdle(initialState);
          finish({ ok: false, outcome: "error", state: updated, error: code });
        });
    });
  };

  const dispose = () => {
    disposed = true;
    for (const entry of relayBackoffs.values()) {
      if (entry.timer) clearTimeout(entry.timer);
    }
    relayBackoffs.clear();
    flushRescanRequested.clear();
    companionToScopes.clear();
    deliveredTurnKeys.clear();
    activeAutoRelayCompanions.clear();
    directTellEntries.clear();
    consumedTellKeys.clear();
    watchRelayReceipts.clear();
  };

  const isAutoRelayActive = (companionThreadId: string): boolean =>
    Boolean(companionThreadId && activeAutoRelayCompanions.has(companionThreadId));

  return {
    captureScopeEpoch,
    prepareWatchBaseline,
    onLeftThreadIdle,
    onCompanionThreadSettled,
    onCompanionThreadClosed,
    onCompanionChanged,
    onScopeDetached,
    onDirectTellObserved,
    isAutoRelayActive,
    restorePendingRelays,
    onLeftThreadActivity,
    cancelForScope,
    checkDraft,
    dispose,
  };
}
