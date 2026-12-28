import {
  MAX_SEEN_HINT_FINGERPRINTS,
  MAX_WATCH_PENDING_BYTES,
  MAX_WATCH_PENDING_TURNS,
  MAX_WATCH_RELAYED_TURN_KEYS,
  type CopilotHint,
  type CopilotHintKind,
  type CopilotMode,
  type CopilotProposal,
  type CopilotProposalStatus,
  type CopilotRoute,
  type CopilotState,
  type LeadCycleState,
  type LeadStage,
  type ObserverModelTriple,
  type WatchMessageSource,
  type WatchPendingTurn,
  type WatchSilentReason,
  type WatchWorkerDecision,
} from "./types.ts";
import { normalizeWatchMandateState } from "./watch-mandate.ts";

const VALID_HINT_KINDS = new Set<CopilotHintKind>(["risk", "correction", "tip"]);
const VALID_LEAD_STAGES = new Set<LeadStage>([
  "explore",
  "plan",
  "improve",
  "implement",
  "verify",
  "commit",
]);
const VALID_ROUTES = new Set<CopilotRoute>(["self", "left-thread", "new-thread", "handoff"]);
const VALID_PROPOSAL_STATUSES = new Set<CopilotProposalStatus>([
  "pending",
  "launching",
  "running",
  "awaiting_decision",
  "completed",
  "failed",
  "rejected",
]);

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asFiniteNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

export function normalizeCopilotMode(raw: unknown): CopilotMode {
  if (raw === "watch" || raw === "lead") return raw;
  return "off";
}

export function buildHintFingerprint(kind: CopilotHintKind, message: string): string {
  const normalized = message
    .toLowerCase()
    .normalize("NFKC")
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 160);
  return `${kind}:${normalized}`;
}

export function isRepeatedHint(seenFingerprints: readonly string[], fingerprint: string): boolean {
  if (!fingerprint) return false;
  return seenFingerprints.includes(fingerprint);
}

function normalizeHint(raw: unknown): CopilotHint | null {
  const rec = asRecord(raw);
  if (!rec) return null;

  const id = asNonEmptyString(rec.id);
  const kind =
    typeof rec.kind === "string" && VALID_HINT_KINDS.has(rec.kind as CopilotHintKind)
      ? (rec.kind as CopilotHintKind)
      : null;
  const message = asNonEmptyString(rec.message);
  const source = rec.source === "idle" || rec.source === "draft-check" ? rec.source : null;

  if (!id || !kind || !message || !source) return null;

  const fingerprint = asNonEmptyString(rec.fingerprint) ?? buildHintFingerprint(kind, message);
  const suggestedPrompt = asNonEmptyString(rec.suggestedPrompt);
  const turnKey = asNonEmptyString(rec.turnKey);

  return {
    id,
    kind,
    message,
    ...(suggestedPrompt ? { suggestedPrompt } : {}),
    fingerprint,
    createdAt: asFiniteNumber(rec.createdAt, 0),
    source,
    ...(turnKey ? { turnKey } : {}),
  };
}

function normalizeLeadCycle(raw: unknown): LeadCycleState | undefined {
  const rec = asRecord(raw);
  if (!rec) return undefined;

  const currentStage =
    typeof rec.currentStage === "string" && VALID_LEAD_STAGES.has(rec.currentStage as LeadStage)
      ? (rec.currentStage as LeadStage)
      : null;
  if (!currentStage) return undefined;

  const completedStages: LeadStage[] = [];
  if (Array.isArray(rec.completedStages)) {
    for (const item of rec.completedStages) {
      if (
        typeof item === "string" &&
        VALID_LEAD_STAGES.has(item as LeadStage) &&
        !completedStages.includes(item as LeadStage)
      ) {
        completedStages.push(item as LeadStage);
      }
    }
  }

  return {
    currentStage,
    completedStages,
    updatedAt: asFiniteNumber(rec.updatedAt, 0),
  };
}

function normalizeProposal(raw: unknown, fallbackScopeKey: string): CopilotProposal | null {
  const rec = asRecord(raw);
  if (!rec) return null;

  const id = asNonEmptyString(rec.id);
  const scopeKey = asNonEmptyString(rec.scopeKey) ?? fallbackScopeKey;
  const route =
    typeof rec.route === "string" && VALID_ROUTES.has(rec.route as CopilotRoute)
      ? (rec.route as CopilotRoute)
      : null;
  const stage =
    typeof rec.stage === "string" && VALID_LEAD_STAGES.has(rec.stage as LeadStage)
      ? (rec.stage as LeadStage)
      : null;
  const reason = asNonEmptyString(rec.reason);
  const status =
    typeof rec.status === "string" && VALID_PROPOSAL_STATUSES.has(rec.status as CopilotProposalStatus)
      ? (rec.status as CopilotProposalStatus)
      : null;

  if (!id || !route || !stage || !reason || !status) return null;

  const mainThreadId = asNonEmptyString(rec.mainThreadId);
  const companionThreadId = asNonEmptyString(rec.companionThreadId);
  const prompt = asNonEmptyString(rec.prompt);
  const planPath = asNonEmptyString(rec.planPath);
  const planTitle = asNonEmptyString(rec.planTitle);
  const targetThreadId = asNonEmptyString(rec.targetThreadId);
  const queuedMessageId = asNonEmptyString(rec.queuedMessageId);
  const dispatchedMessageId = route === "left-thread" && !queuedMessageId
    ? asNonEmptyString(rec.dispatchedMessageId) : undefined;
  const cursor = asRecord(rec.leftTurn);
  const leftTurn = route === "left-thread" && cursor && Number.isSafeInteger(cursor.afterSeq)
    ? {
        afterSeq: asFiniteNumber(cursor.afterSeq),
        ...(Number.isSafeInteger(cursor.messageSequence) ? { messageSequence: asFiniteNumber(cursor.messageSequence) } : {}),
      }
    : undefined;
  const handoffTaskId = asNonEmptyString(rec.handoffTaskId);
  const pauseReason = status === "awaiting_decision" ? asNonEmptyString(rec.pauseReason) : undefined;
  const activePauseKey = status === "awaiting_decision" ? asNonEmptyString(rec.activePauseKey) : undefined;
  const lastPauseNoticeKey =
    status === "awaiting_decision" ? asNonEmptyString(rec.lastPauseNoticeKey) : undefined;
  const summary = asNonEmptyString(rec.summary);
  const error = asNonEmptyString(rec.error);

  return {
    id,
    scopeKey,
    ...(mainThreadId ? { mainThreadId } : {}),
    ...(companionThreadId ? { companionThreadId } : {}),
    route,
    stage,
    reason,
    ...(prompt ? { prompt } : {}),
    ...(planPath ? { planPath } : {}),
    ...(planTitle ? { planTitle } : {}),
    status,
    ...(targetThreadId ? { targetThreadId } : {}),
    ...(queuedMessageId ? { queuedMessageId } : {}),
    ...(dispatchedMessageId ? { dispatchedMessageId } : {}),
    ...(leftTurn ? { leftTurn } : {}),
    ...(handoffTaskId ? { handoffTaskId } : {}),
    ...(pauseReason ? { pauseReason } : {}),
    ...(activePauseKey ? { activePauseKey } : {}),
    ...(lastPauseNoticeKey ? { lastPauseNoticeKey } : {}),
    ...(summary ? { summary } : {}),
    ...(rec.summaryPending === true && summary && route !== "self" && (status === "completed" || status === "failed")
      ? { summaryPending: true }
      : {}),
    ...(error ? { error } : {}),
    createdAt: asFiniteNumber(rec.createdAt, 0),
    updatedAt: asFiniteNumber(rec.updatedAt, 0),
  };
}

const VALID_WATCH_SOURCES = new Set<WatchMessageSource>([
  "owner",
  "agent",
  "system",
  "profi-mandate",
]);

function utf8ByteLength(text: string): number {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(text).length;
  }
  return text.length * 2;
}

function normalizeWatchPendingTurn(raw: unknown): WatchPendingTurn | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const turnKey = asNonEmptyString(rec.turnKey);
  const agentReply = typeof rec.agentReply === "string" ? rec.agentReply.trim() : "";
  const ownerMessage = typeof rec.ownerMessage === "string" ? rec.ownerMessage.trim() : "";
  if (!turnKey || !agentReply) return null;
  const messageSource =
    typeof rec.messageSource === "string" && VALID_WATCH_SOURCES.has(rec.messageSource as WatchMessageSource)
      ? (rec.messageSource as WatchMessageSource)
      : undefined;
  const turnStartedAt = asFiniteNumber(rec.turnStartedAt, 0);
  const turnEndedAt = asFiniteNumber(rec.turnEndedAt ?? rec.replyCreatedAt, 0);
  return {
    turnKey,
    ownerMessage,
    ...(messageSource ? { messageSource } : {}),
    ...(rec.ownerTruncated === true ? { ownerTruncated: true } : {}),
    agentReply,
    ...(rec.replyTruncated === true ? { replyTruncated: true } : {}),
    ...(turnStartedAt > 0 ? { turnStartedAt } : {}),
    ...(turnEndedAt > 0 ? { turnEndedAt } : {}),
    capturedAt: asFiniteNumber(rec.capturedAt, 0),
  };
}

/**
 * Bounds accumulated pending Watch turns by BOTH item count (`MAX_WATCH_PENDING_TURNS`)
 * and UTF-8 byte budget (`MAX_WATCH_PENDING_BYTES`, keeping KV entries safely below BB's 256 KB cap).
 * Drops oldest turns first when the byte budget would be exceeded.
 */
export function boundWatchPendingTurns(
  turns: readonly WatchPendingTurn[],
  maxBytes = MAX_WATCH_PENDING_BYTES,
): WatchPendingTurn[] {
  const capped =
    turns.length > MAX_WATCH_PENDING_TURNS
      ? turns.slice(-MAX_WATCH_PENDING_TURNS)
      : [...turns];
  while (capped.length > 1 && utf8ByteLength(JSON.stringify(capped)) > maxBytes) {
    capped.shift();
  }
  if (capped.length === 1 && utf8ByteLength(JSON.stringify(capped)) > maxBytes) {
    const only = capped[0]!;
    const budgetChars = Math.max(256, Math.floor((maxBytes - 512) / 4));
    const replyBudget = Math.floor(budgetChars * 0.75);
    const ownerBudget = Math.max(128, budgetChars - replyBudget);
    capped[0] = {
      ...only,
      ownerMessage:
        only.ownerMessage.length > ownerBudget
          ? `${only.ownerMessage.slice(0, ownerBudget).trimEnd()}…`
          : only.ownerMessage,
      ...(only.ownerMessage.length > ownerBudget ? { ownerTruncated: true } : {}),
      agentReply:
        only.agentReply.length > replyBudget
          ? `${only.agentReply.slice(0, replyBudget).trimEnd()}…`
          : only.agentReply,
      ...(only.agentReply.length > replyBudget ? { replyTruncated: true } : {}),
    };
  }
  return capped;
}

/**
 * Removes private queued turn texts before returning CopilotState over RPC to the UI,
 * exposing only the safe `watchPendingCount` number when turns are queued.
 */
export function stripPrivateWatchState(state: CopilotState): CopilotState {
  const pendingCount = state.watchPendingTurns?.length ?? 0;
  const { watchPendingTurns: _drop, watchPendingCount: _oldCount, ...rest } = state;
  return {
    ...rest,
    ...(pendingCount > 0 ? { watchPendingCount: pendingCount } : {}),
  };
}

export function normalizeCopilotState(
  scopeKey: string,
  raw: unknown,
  modeOverride?: CopilotMode,
): CopilotState {
  const rec = asRecord(raw) ?? {};
  const mode = modeOverride !== undefined ? normalizeCopilotMode(modeOverride) : normalizeCopilotMode(rec.mode);
  const activeHint = normalizeHint(rec.activeHint);

  const seenFingerprints: string[] = [];
  if (Array.isArray(rec.seenFingerprints)) {
    for (const item of rec.seenFingerprints) {
      const fp = asNonEmptyString(item);
      if (fp && !seenFingerprints.includes(fp)) {
        seenFingerprints.push(fp);
      }
    }
  }
  const cappedFingerprints =
    seenFingerprints.length > MAX_SEEN_HINT_FINGERPRINTS
      ? seenFingerprints.slice(-MAX_SEEN_HINT_FINGERPRINTS)
      : seenFingerprints;

  const watchPendingTurns: WatchPendingTurn[] = [];
  if (Array.isArray(rec.watchPendingTurns)) {
    const seenKeys = new Set<string>();
    for (const rawTurn of rec.watchPendingTurns) {
      const norm = normalizeWatchPendingTurn(rawTurn);
      if (!norm || seenKeys.has(norm.turnKey)) continue;
      seenKeys.add(norm.turnKey);
      watchPendingTurns.push(norm);
    }
  }
  const cappedPendingTurns = boundWatchPendingTurns(watchPendingTurns);

  const watchRelayedTurnKeys: string[] = [];
  if (Array.isArray(rec.watchRelayedTurnKeys)) {
    for (const rawKey of rec.watchRelayedTurnKeys) {
      const key = asNonEmptyString(rawKey);
      if (key && !watchRelayedTurnKeys.includes(key)) {
        watchRelayedTurnKeys.push(key);
      }
    }
  }
  const cappedRelayedKeys =
    watchRelayedTurnKeys.length > MAX_WATCH_RELAYED_TURN_KEYS
      ? watchRelayedTurnKeys.slice(-MAX_WATCH_RELAYED_TURN_KEYS)
      : watchRelayedTurnKeys;

  const watchEnabledAt =
    typeof rec.watchEnabledAt === "number" && Number.isFinite(rec.watchEnabledAt) && rec.watchEnabledAt > 0
      ? rec.watchEnabledAt
      : undefined;

  const lastCheckedTurnKey = asNonEmptyString(rec.lastCheckedTurnKey);
  const checking = typeof rec.checking === "boolean" ? rec.checking : undefined;
  const leadCycle = normalizeLeadCycle(rec.leadCycle);

  let proposals: CopilotProposal[] | undefined;
  if (Array.isArray(rec.proposals)) {
    const normalized: CopilotProposal[] = [];
    for (const item of rec.proposals) {
      const proposal = normalizeProposal(item, scopeKey);
      if (proposal) normalized.push(proposal);
    }
    proposals = normalized;
  }

  const aifChatAvailable = typeof rec.aifChatAvailable === "boolean" ? rec.aifChatAvailable : undefined;
  const watchMandate = normalizeWatchMandateState(rec.watchMandate, scopeKey);

  return {
    scopeKey,
    mode,
    activeHint,
    seenFingerprints: cappedFingerprints,
    ...(lastCheckedTurnKey ? { lastCheckedTurnKey } : {}),
    ...(checking !== undefined ? { checking } : {}),
    ...(checking && (rec.checkingSource === "idle" || rec.checkingSource === "draft-check")
      ? { checkingSource: rec.checkingSource }
      : {}),
    ...(cappedPendingTurns.length > 0 ? { watchPendingTurns: cappedPendingTurns } : {}),
    ...(cappedRelayedKeys.length > 0 ? { watchRelayedTurnKeys: cappedRelayedKeys } : {}),
    ...(watchEnabledAt !== undefined ? { watchEnabledAt } : {}),
    ...(watchMandate ? { watchMandate } : {}),
    ...(leadCycle ? { leadCycle } : {}),
    ...(proposals !== undefined ? { proposals } : {}),
    ...(aifChatAvailable !== undefined ? { aifChatAvailable } : {}),
    updatedAt: asFiniteNumber(rec.updatedAt, 0),
  };
}

function extractJsonCandidate(rawText: string): string | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;

  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced && fenced[1]) {
    const inner = fenced[1].trim();
    if (inner) return inner;
  }

  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    return trimmed;
  }

  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    return trimmed.slice(firstBrace, lastBrace + 1);
  }

  return null;
}

function cleanAndClampPlainSentences(rawMessage: string): string {
  const stripped = rawMessage
    .replace(/```[\s\S]*?```/g, " ")
    .split(/\r?\n/)
    .map((line) =>
      line
        .replace(/^\s{0,3}#{1,6}\s+/, "")
        .replace(/^\s*(?:[-*•–—]|\d+[.)])\s+/, "")
        .replace(/^\s*>\s?/, "")
        .trim(),
    )
    .filter(Boolean)
    .join(" ")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\s+/g, " ")
    .trim();

  if (!stripped) return "";

  const sentences = stripped.match(/[^.!?…]+(?:[.!?…]+|$)/g);
  if (!sentences) return stripped;

  const picked = sentences
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 2);

  return picked.join(" ").trim();
}

export function parseWatchWorkerOutput(rawText: string): WatchWorkerDecision {
  if (typeof rawText !== "string" || !rawText.trim()) {
    return { action: "silent", reason: "empty_output" };
  }

  const candidate = extractJsonCandidate(rawText);
  if (!candidate) {
    return { action: "silent", reason: "malformed_json" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    return { action: "silent", reason: "malformed_json" };
  }

  const rec = asRecord(parsed);
  if (!rec) {
    return { action: "silent", reason: "invalid_payload" };
  }

  if (rec.action === "silent") {
    // A worker can echo private input in reason. Preserve only the known success code.
    return rec.reason === "all_good"
      ? { action: "silent", reason: "all_good" }
      : { action: "silent" };
  }

  if (rec.action !== "hint") {
    return { action: "silent", reason: "unknown_action" };
  }

  const kind =
    typeof rec.kind === "string" && VALID_HINT_KINDS.has(rec.kind as CopilotHintKind)
      ? (rec.kind as CopilotHintKind)
      : null;
  if (!kind) {
    return { action: "silent", reason: "invalid_kind" };
  }

  if (typeof rec.message !== "string") {
    return { action: "silent", reason: "empty_message" };
  }
  const message = cleanAndClampPlainSentences(rec.message);
  if (!message) {
    return { action: "silent", reason: "empty_message" };
  }

  const suggestedPrompt = asNonEmptyString(rec.suggestedPrompt);
  return suggestedPrompt
    ? { action: "hint", kind, message, suggestedPrompt }
    : { action: "hint", kind, message };
}

const WATCH_PARSE_ERROR_REASONS = new Set<WatchSilentReason>([
  "empty_output",
  "malformed_json",
  "invalid_payload",
  "unknown_action",
  "invalid_kind",
  "empty_message",
]);

export function isWatchParseErrorReason(reason?: WatchSilentReason): boolean {
  return reason !== undefined && WATCH_PARSE_ERROR_REASONS.has(reason);
}

export function resolveObserverModelTriple(prefs: {
  copilotProviderId?: string;
  copilotModel?: string;
  copilotReasoningLevel?: string;
  glossaryProviderId?: string;
  glossaryModel?: string;
  glossaryReasoningLevel?: string;
}): ObserverModelTriple | null {
  const copilotProviderId = asNonEmptyString(prefs.copilotProviderId);
  const copilotModel = asNonEmptyString(prefs.copilotModel);
  if (copilotProviderId && copilotModel) {
    return {
      providerId: copilotProviderId,
      model: copilotModel,
      reasoningLevel: asNonEmptyString(prefs.copilotReasoningLevel) ?? "low",
    };
  }

  const glossaryProviderId = asNonEmptyString(prefs.glossaryProviderId);
  const glossaryModel = asNonEmptyString(prefs.glossaryModel);
  if (glossaryProviderId && glossaryModel) {
    return {
      providerId: glossaryProviderId,
      model: glossaryModel,
      reasoningLevel: asNonEmptyString(prefs.glossaryReasoningLevel) ?? "low",
    };
  }

  return null;
}

export interface ComposerInsertableLike {
  insert(text: string, opts?: { at?: "cursor" | "start" | "end"; block?: boolean }): boolean | void;
}

/**
 * Appends a suggestion to the end of the target composer as a new block without
 * replacing existing user text/mentions or submitting the draft.
 */
export function appendSuggestionToComposer(
  composer: ComposerInsertableLike | null | undefined,
  text: string,
): boolean {
  const trimmed = text.trim();
  if (!trimmed || !composer) return false;
  const result = composer.insert(trimmed, { at: "end", block: true });
  return result !== false;
}

export interface DraftBoundValue<T = string> {
  draftText: string;
  value: T;
}

/**
 * Checks whether a draft-check result still matches the current composer text
 * without invoking any model or RPC on edits.
 */
export function matchesCheckedDraft(checkedDraftText: string, currentDraftText: string): boolean {
  return checkedDraftText.trim() === currentDraftText.trim();
}

/**
 * Returns the bound draft-check value only while the composer still contains
 * the exact trimmed text that was checked; otherwise returns null.
 */
export function resolveDraftBoundValue<T>(
  bound: DraftBoundValue<T> | null,
  currentDraftText: string,
): T | null {
  if (!bound) return null;
  return matchesCheckedDraft(bound.draftText, currentDraftText) ? bound.value : null;
}

// Automatic idle banners were replaced by right-chat Watch relay; show only on-click draft-check hints.
export function visibleWatchHint(
  hint: CopilotHint | null,
  binding: DraftBoundValue<string> | null,
  text: string,
  optimisticallyDismissedHintId?: string | null,
): CopilotHint | null {
  if (!hint) return null;
  if (hint.source !== "draft-check") return null;
  if (optimisticallyDismissedHintId && hint.id === optimisticallyDismissedHintId) return null;
  return resolveDraftBoundValue(binding, text) === hint.id ? hint : null;
}

export async function runOptimisticDismiss(opts: {
  hintId: string;
  onOptimisticHide: (hintId: string) => void;
  onRestore: (hintId: string) => void;
  callDismiss: () => Promise<unknown>;
  onRefetch?: () => void;
  onError?: (message: string) => void;
}): Promise<boolean> {
  opts.onOptimisticHide(opts.hintId);
  try {
    await opts.callDismiss();
    opts.onRefetch?.();
    return true;
  } catch (err) {
    opts.onRestore(opts.hintId);
    opts.onError?.(err instanceof Error ? err.message : String(err));
    return false;
  }
}
