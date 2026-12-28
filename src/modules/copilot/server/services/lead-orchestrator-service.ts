import { randomUUID } from "node:crypto";
import timers from "node:timers/promises";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { ProfiCardPayload, ProfiPrefs } from "../../../../types.ts";
import type { BackgroundWorkerRunner } from "../../../background-workers/index.ts";
import {
  LEAD_EXECUTOR_ROLE,
  LEAD_SUMMARY_WORKER_TITLE_PREFIX,
  type CompanionRepository,
  type MainThreadReader,
} from "../../../companion/index.ts";
import { t, type I18nKey, type Locale } from "../../../i18n/index.ts";
import { recoverLeadTurn } from "./left-turn-recovery.ts";
import { buildLeadSummaryPrompt, buildSelfNotice } from "../../models/lead-prompts.ts";
import {
  LEAD_STAGES,
  advanceLeadStage,
  canConfirmProposal,
  completeLeadStage,
  createDefaultLeadCycleState,
  formatHandoffManualReviewReason,
  formatLeadPauseNotice,
  formatLeadReturnSummary,
  mapHandoffStatusToLeadStage,
  parseLeadSummaryOutput,
  progressLeadStage,
  validateRelativePlanPath,
} from "../../models/lead-state.ts";
import { resolveObserverModelTriple } from "../../models/mode-state.ts";
import type {
  CopilotProposal,
  CopilotRoute,
  CopilotState,
  LeadBlockingRunSummary,
  LeadStage,
} from "../../models/types.ts";
import type { AifChatGateway, HandoffStatusResult } from "../repositories/aif-chat-gateway.ts";
import type { CopilotRepository } from "../repositories/copilot-repository.ts";

const VALID_ROUTES = new Set<CopilotRoute>(["self", "left-thread", "new-thread", "handoff"]);
const VALID_STAGES = new Set<LeadStage>(LEAD_STAGES);
const LEAD_SUMMARY_TIMEOUT_MS = 25_000;
const HANDOFF_POLL_MS = 2_000;
const HANDOFF_MAX_POLL_MS = 15_000;
const PAUSE_NOTICE_INITIAL_RETRY_MS = 2_000;
const PAUSE_NOTICE_MAX_RETRY_MS = 60_000;
const COMPLETION_LOG = "[FIX:verify-lead-completion-state-read-failure] [copilot.lead]";
const COMPLETION_MAX_RETRY_MS = 15_000;
const RESTORE_LOG = "[FIX:verify-lead-restore-transient-read-loss] [copilot.lead]";
const SUMMARY_LOG = "[FIX:verify-lead-summary-reload-loss] [copilot.lead]";
const HANDOFF_TARGET_LOG = "[FIX:verify-lead-handoff-target-collision] [copilot.lead]";
const HANDOFF_LOG = "[FIX:verify-handoff-terminal-observation] [copilot.lead]";
export { LEAD_SUMMARY_WORKER_TITLE_PREFIX };

export interface LeadOrchestratorServiceDeps {
  bb: BbPluginApi;
  copilotRepo: CopilotRepository;
  aifChatGateway: AifChatGateway;
  workerRunner: BackgroundWorkerRunner;
  mainThreadReader: MainThreadReader;
  companionRepo: CompanionRepository;
  persistCard: (card: ProfiCardPayload) => Promise<void>;
  getPrefs: () => Promise<ProfiPrefs>;
}

export interface ProposeLaunchInput {
  scopeKey: string;
  mainThreadId?: string | null;
  companionThreadId?: string | null;
  route: CopilotRoute;
  stage: LeadStage;
  reason: string;
  prompt?: string;
  planPath?: string;
  planTitle?: string;
  title?: string;
}

export type ProposeLaunchResult =
  | {
      ok: true;
      proposal: CopilotProposal;
      cardId: string;
      directive: string;
    }
  | {
      ok: false;
      error: string;
    };

export interface ConfirmProposalResult {
  ok: boolean;
  alreadyLaunched?: boolean;
  proposal?: CopilotProposal;
  state: CopilotState;
  error?: string;
}

export interface RejectProposalResult {
  ok: boolean;
  proposal?: CopilotProposal;
  state: CopilotState;
  error?: string;
}

export interface ProposalStatusResult {
  proposal: CopilotProposal | null;
  state: CopilotState;
}

export interface LeadOrchestratorService {
  readonly trackingReady: Promise<void>;
  deliverRecoveredSummaries(): Promise<void>;
  proposeLaunch(input: ProposeLaunchInput): Promise<ProposeLaunchResult>;
  confirmProposal(input: {
    scopeKey: string;
    proposalId: string;
    locale?: Locale;
  }): Promise<ConfirmProposalResult>;
  rejectProposal(input: {
    scopeKey: string;
    proposalId: string;
  }): Promise<RejectProposalResult>;
  setLeadStage(input: { scopeKey: string; stage: LeadStage }): Promise<CopilotState>;
  getProposalStatus(input: {
    scopeKey: string;
    proposalId: string;
  }): Promise<ProposalStatusResult>;
  onQueuedMessage(threadId: string, id: string, action: "dispatched" | "cancelled"): Promise<boolean>;
  onTrackedThreadActive(threadId: string): void;
  onTrackedThreadIdle(threadId: string, lastAssistantText: string | null): Promise<boolean>;
  onTrackedThreadFailed(threadId: string, errorMessage?: string | null): Promise<boolean>;
  onTrackedThreadClosed(threadId: string, reason: "archived" | "deleted"): Promise<boolean>;
  cancelForScope(scopeKey: string, reason?: string): Promise<void>;
  listBlockingRuns(scopeKey: string): Promise<LeadBlockingRunSummary[]>;
  stopRunsForScope(scopeKey: string): Promise<number>;
  getStateWithAvailability(scopeKey: string): Promise<CopilotState>;
}

type LeadRunEvent =
  | { action: "dispatched" | "cancelled"; id: string }
  | { closed: "archived" | "deleted" }
  | { failed: boolean; lastAssistantText?: string | null; errorMessage?: string | null };

const QUEUE_LOG = "[FIX:verify-lead-queued-turn-attribution] [copilot.lead]";
const SPAWN_LOG = "[FIX:verify-lead-pre-spawn-completion-loss] [copilot.lead]";
const LAUNCH_PERSIST_RETRY_MS = [50, 100, 200] as const;

interface TrackedLeadRun {
  scopeKey: string;
  proposalId: string;
  companionThreadId?: string;
  route: CopilotRoute;
  stage: LeadStage;
  queuedMessageId?: string;
  dispatchedMessageId?: string;
  queueCancelled?: boolean;
  restoredTurn?: CopilotProposal;
  recoveryTimer?: ReturnType<typeof setTimeout>;
  pendingSend?: { events: LeadRunEvent[]; activeFrom?: number };
  handoffTaskId?: string;
  requiresTaskId?: boolean;
  handoffTimer?: ReturnType<typeof setTimeout>;
  persistRetryTimer?: ReturnType<typeof setTimeout>;
  dispatchRetryTimer?: ReturnType<typeof setTimeout>;
  selfSettleRetryTimer?: ReturnType<typeof setTimeout>;
  completion?: { retryTimer?: ReturnType<typeof setTimeout> };
}

function formatErrorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  return String(err);
}

function resolveLocale(prefs: ProfiPrefs, sampleText: string): "en" | "ru" {
  if (prefs.uiLocale === "en" || prefs.uiLocale === "ru") return prefs.uiLocale;
  return /[а-яёА-ЯЁ]/.test(sampleText) ? "ru" : "en";
}

function resolveMainThreadId(scopeKey: string, explicitMainThreadId?: string | null): string | undefined {
  const trimmed = typeof explicitMainThreadId === "string" ? explicitMainThreadId.trim() : "";
  if (trimmed) return trimmed;
  if (scopeKey.startsWith("thread:")) {
    const fromScope = scopeKey.slice("thread:".length).trim();
    if (fromScope) return fromScope;
  }
  return undefined;
}

function defaultProposalCardTitle(route: CopilotRoute, stage: LeadStage, locale: "en" | "ru"): string {
  if (locale === "ru") {
    const routeLabel: Record<CopilotRoute, string> = {
      self: "Ответить здесь",
      "left-thread": "Отправить в левый чат",
      "new-thread": "Запустить в новом чате",
      handoff: "Запустить план (aif-chat)",
    };
    return `${routeLabel[route]} · ${stage}`;
  }
  const routeLabel: Record<CopilotRoute, string> = {
    self: "Answer directly",
    "left-thread": "Send to left chat",
    "new-thread": "Start in new thread",
    handoff: "Launch plan (aif-chat)",
  };
  return `${routeLabel[route]} · ${stage}`;
}

function buildFallbackReturnSummary(opts: {
  route: CopilotRoute;
  stage: LeadStage;
  locale: "en" | "ru";
  lastAssistantText?: string | null;
  error?: string | null;
  awaitingOwnerApproval?: boolean;
}): string {
  const parsed = parseLeadSummaryOutput("", {
    route: opts.route,
    stage: opts.stage,
    locale: opts.locale,
    error: opts.error ?? undefined,
    awaitingOwnerApproval: opts.awaitingOwnerApproval,
  });

  if (!opts.error && typeof opts.lastAssistantText === "string") {
    const snippet = opts.lastAssistantText.replace(/\s+/g, " ").trim().slice(0, 240);
    if (snippet) {
      parsed.done = snippet;
    }
  }

  return formatLeadReturnSummary({
    route: opts.route,
    stage: opts.stage,
    done: parsed.done,
    unverified: parsed.unverified,
    decisionNeeded: parsed.decisionNeeded,
    locale: opts.locale,
  });
}

function isTerminalDoneStatus(status: string): boolean {
  const normalized = status.trim().toLowerCase();
  return (
    normalized === "done" ||
    normalized === "verified" ||
    normalized === "completed" ||
    normalized === "complete" ||
    normalized === "finished"
  );
}

function isTerminalFailedStatus(status: string): boolean {
  const normalized = status.trim().toLowerCase();
  return (
    normalized === "failed" ||
    normalized === "error" ||
    normalized === "cancelled" ||
    normalized === "canceled"
  );
}

function isHandoffPausedStatus(statusRes: HandoffStatusResult): boolean {
  const normalized = (statusRes.status ?? "").trim().toLowerCase();
  if (!normalized) return false;
  if (normalized === "blocked_external" || normalized === "stopped") return true;
  if (normalized === "review" && statusRes.manualReviewRequired === true) return true;
  return Boolean(statusRes.paused) && !isTerminalDoneStatus(normalized) && !isTerminalFailedStatus(normalized);
}

function isActiveHandoffProposalStatus(status: CopilotProposal["status"] | undefined): boolean {
  return status === "running" || status === "awaiting_decision";
}

function omitProposalFields<K extends keyof CopilotProposal>(
  proposal: CopilotProposal,
  keys: readonly K[],
): Omit<CopilotProposal, K> {
  const excluded = new Set<string>(keys as readonly string[]);
  const next: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(proposal)) {
    if (!excluded.has(k) && v !== undefined) {
      next[k] = v;
    }
  }
  return next as Omit<CopilotProposal, K>;
}

function cleanProposal(proposal: CopilotProposal): CopilotProposal {
  return omitProposalFields(proposal, []) as CopilotProposal;
}

function cleanOptionalProposal(
  proposal: CopilotProposal | null | undefined,
): { proposal?: CopilotProposal } {
  return proposal ? { proposal: cleanProposal(proposal) } : {};
}

export function createLeadOrchestratorService(
  deps: LeadOrchestratorServiceDeps,
): LeadOrchestratorService {
  const {
    bb,
    copilotRepo,
    aifChatGateway,
    workerRunner,
    mainThreadReader,
    companionRepo,
    persistCard,
    getPrefs,
  } = deps;

  const confirmations = new Map<string, Promise<ConfirmProposalResult>>();
  const outcomeTimers = new Set<ReturnType<typeof setTimeout>>();
  const pauseNoticeBackoffs = new Map<string, { attempts: number; nextRetryAt: number }>();
  const pauseNoticeInFlight = new Set<string>();
  const deliveredPauseEpisodes = new Map<string, string>();
  // Once a target has carried multiple tasks, a legacy untagged status is ambiguous
  // even after one proposal has finished or dropped out of the history window.
  const sharedHandoffs = new Set<string>();
  let sharedTargetsKnown = true;
  // Even without overlap, the next launch can see the previous task's last
  // untagged status. Its terminal card also backs up the marker on restart.
  const retireHandoffTarget = async (threadId: string) => {
    for (const run of trackedRuns.get(threadId)?.values() ?? []) {
      if (run.route === "handoff") run.requiresTaskId = true;
    }
    if (sharedHandoffs.has(threadId)) return;
    sharedHandoffs.add(threadId);
    try {
      await copilotRepo.markSharedHandoff(threadId);
      bb.log.debug(`${HANDOFF_TARGET_LOG} require-task-id thread=${threadId}`);
    } catch {
      bb.log.warn(`${HANDOFF_TARGET_LOG} marker-save-failed thread=${threadId}`);
    }
  };
  // A Handoff receipt can name a thread already used by another task.
  const trackedRuns = new Map<string, Map<string, TrackedLeadRun>>();
  const trackRun = (threadId: string, run: TrackedLeadRun) => {
    const runs = trackedRuns.get(threadId) ?? new Map<string, TrackedLeadRun>();
    runs.set(run.proposalId, run);
    trackedRuns.set(threadId, runs);
    if (run.route === "handoff" && (!sharedTargetsKnown || sharedHandoffs.has(threadId))) {
      run.requiresTaskId = true;
    }
    if (runs.size > 1) {
      // Even after one task finishes, an untagged result may still belong to it.
      for (const peer of runs.values()) {
        if (peer.route === "handoff") peer.requiresTaskId = true;
      }
      bb.log.debug(`${HANDOFF_TARGET_LOG} shared-target thread=${threadId} proposalId=${run.proposalId} count=${runs.size}`);
    }
  };
  const isTracked = (threadId: string, run: TrackedLeadRun) =>
    trackedRuns.get(threadId)?.get(run.proposalId) === run;

  const matchesHandoff = (run: TrackedLeadRun, taskId?: string) => {
    // Legacy status replies omit taskId; they are safe only for an unshared target.
    const matches = taskId && run.handoffTaskId
      ? taskId === run.handoffTaskId
      : !run.requiresTaskId;
    if (matches) return true;
    bb.log.debug(`${HANDOFF_TARGET_LOG} ignored-status proposalId=${run.proposalId} reason=${taskId ? "task-mismatch" : "missing-task"}`);
    return false;
  };
  // A spawn receipt is the first reliable link between an executor ID and its proposal.
  const pendingSpawns = new Set<Map<string, LeadRunEvent>>();
  const reservedTargetThreads = new Map<string, string>();
  const suppressedProposals = new Set<string>();
  const scopeModeEpochs = new Map<string, number>();
  const activeSummaryJobsByScope = new Map<string, Set<string>>();
  const recoveredSummaries: Array<{
    scopeKey: string;
    proposalId: string;
    companionThreadId?: string;
    summary: string;
  }> = [];
  let disposed = false;
  const restoreAbort = new AbortController();
  let nextRestore: Promise<void> | undefined;
  // Undefined until the state keys have been enumerated; empty only after full recovery.
  let missingScopes: readonly string[] | undefined;

  const getScopeModeEpoch = (scopeKey: string): number => scopeModeEpochs.get(scopeKey) ?? 0;

  const bumpScopeModeEpoch = (scopeKey: string): number => {
    const next = getScopeModeEpoch(scopeKey) + 1;
    scopeModeEpochs.set(scopeKey, next);
    return next;
  };

  const trackSummaryJob = (scopeKey: string, jobKey: string) => {
    let jobs = activeSummaryJobsByScope.get(scopeKey);
    if (!jobs) {
      jobs = new Set();
      activeSummaryJobsByScope.set(scopeKey, jobs);
    }
    jobs.add(jobKey);
  };

  const untrackSummaryJob = (scopeKey: string, jobKey: string) => {
    const jobs = activeSummaryJobsByScope.get(scopeKey);
    if (!jobs) return;
    jobs.delete(jobKey);
    if (jobs.size === 0) activeSummaryJobsByScope.delete(scopeKey);
  };

  const cancelForScope: LeadOrchestratorService["cancelForScope"] = async (
    scopeKey,
    reason = "mode-changed",
  ) => {
    bumpScopeModeEpoch(scopeKey);
    const jobs = activeSummaryJobsByScope.get(scopeKey);
    if (jobs && jobs.size > 0) {
      for (const jobKey of [...jobs]) {
        workerRunner.cancelByKey(jobKey, reason);
        untrackSummaryJob(scopeKey, jobKey);
      }
      bb.log.debug(`[copilot.lead] cancel-summaries scope=${scopeKey} reason=${reason}`);
    }
    for (let i = recoveredSummaries.length - 1; i >= 0; i -= 1) {
      if (recoveredSummaries[i]?.scopeKey === scopeKey) {
        recoveredSummaries.splice(i, 1);
      }
    }
    // Clear pending summary delivery flags so re-enabling Lead + reload never replays cancelled summaries.
    await copilotRepo
      .updateState(scopeKey, (state) => {
        if (!state.proposals?.some((p) => p.summaryPending)) return null;
        return {
          ...state,
          proposals: state.proposals.map((p) =>
            p.summaryPending
              ? { ...omitProposalFields(p, ["summaryPending"]), updatedAt: Date.now() }
              : p,
          ),
        };
      })
      .catch(() => undefined);
  };

  const stopTracking = (threadId: string, proposalId: string) => {
    pauseNoticeBackoffs.delete(proposalId);
    pauseNoticeInFlight.delete(proposalId);
    deliveredPauseEpisodes.delete(proposalId);
    const runs = trackedRuns.get(threadId);
    const tracked = runs?.get(proposalId);
    if (!runs || !tracked) return;
    clearTimeout(tracked.handoffTimer);
    clearTimeout(tracked.recoveryTimer);
    clearTimeout(tracked.persistRetryTimer);
    clearTimeout(tracked.dispatchRetryTimer);
    clearTimeout(tracked.selfSettleRetryTimer);
    clearTimeout(tracked.completion?.retryTimer);
    runs.delete(proposalId);
    if (!runs.size) trackedRuns.delete(threadId);
  };

  bb.onDispose(() => {
    disposed = true;
    restoreAbort.abort();
    for (const timer of outcomeTimers) clearTimeout(timer);
    outcomeTimers.clear();
    for (const [threadId, runs] of trackedRuns) {
      for (const id of runs.keys()) stopTracking(threadId, id);
    }
    for (const events of pendingSpawns) events.clear();
    pendingSpawns.clear();
    pauseNoticeBackoffs.clear();
    pauseNoticeInFlight.clear();
    deliveredPauseEpisodes.clear();
    suppressedProposals.clear();
  });

  // Handoff may publish its final status after the last idle, with no further thread event.
  // One timer per launch, rearmed only after the previous status request has finished.
  const scheduleHandoffCheck = (threadId: string, tracked: TrackedLeadRun, delay = HANDOFF_POLL_MS) => {
    if (disposed || !isTracked(threadId, tracked)) return;
    const log = `${HANDOFF_LOG} thread=${threadId} proposalId=${tracked.proposalId}`;
    tracked.handoffTimer = setTimeout(async () => {
      if (disposed || !isTracked(threadId, tracked)) return;
      try {
        bb.log.debug(`${log} check`);
        const { proposal } = await getProposalStatus(tracked);
        // The accepted receipt can still be waiting for storage. Polling must
        // never dispose its independent persistence retry.
        if (proposal?.status === "launching") {
          bb.log.debug(`${log} awaiting-receipt`);
        } else if (!isActiveHandoffProposalStatus(proposal?.status) || proposal?.targetThreadId !== threadId) {
          stopTracking(threadId, tracked.proposalId);
          bb.log.debug(`${log} stopped status=${proposal?.status ?? "missing"}`);
          return;
        }
      } catch {
        bb.log.warn(`${log} check-failed`);
      }
      scheduleHandoffCheck(threadId, tracked, Math.min(delay * 2, HANDOFF_MAX_POLL_MS));
    }, delay);
    tracked.handoffTimer.unref?.();
  };

  const restoreRuns = async (proposals: CopilotProposal[]) => {
    const recovering: Promise<void>[] = [];
    for (const proposal of proposals) {
      const { scopeKey, id, companionThreadId, targetThreadId, route, stage, queuedMessageId } = proposal;
      if (proposal.summaryPending && proposal.summary) {
        recoveredSummaries.push({ scopeKey, proposalId: id, companionThreadId, summary: proposal.summary });
        continue;
      }
      if (!targetThreadId || (route === "self" && !queuedMessageId)) continue;
      const peers = trackedRuns.get(targetThreadId);
      if (
        route !== "handoff" &&
        route !== "self" &&
        peers &&
        [...peers.values()].some((run) => run.route !== "handoff" && run.route !== "self")
      ) {
        continue;
      }
      const tracked: TrackedLeadRun = {
        scopeKey,
        proposalId: id,
        ...(companionThreadId ? { companionThreadId } : {}),
        route,
        stage,
        queuedMessageId,
        handoffTaskId: proposal.handoffTaskId,
      };
      trackRun(targetThreadId, tracked);
      if (route === "handoff") scheduleHandoffCheck(targetThreadId, tracked);
      else {
        tracked.restoredTurn = proposal;
        recovering.push(reconcileTurn(targetThreadId, tracked));
      }
      bb.log.debug(
        `[FIX:verify-lead-reload-tracking] [copilot.lead] restored scope=${scopeKey} proposalId=${id} thread=${targetThreadId} route=${route}`,
      );
    }
    await Promise.all(recovering);
  };

  const restoreTracking = async (attempt = 0): Promise<void> => {
    if (disposed) return;
    const startup = attempt < 2;
    const log = `${RESTORE_LOG} scopes=${missingScopes?.length ?? "all"}`;
    bb.log.debug(`${log} restoring`);
    try {
      const { proposals, retiredHandoffTargets, failedScopes } = await copilotRepo.restoreLeadState(missingScopes, startup);
      if (disposed) return;
      for (const id of retiredHandoffTargets) await retireHandoffTarget(id);
      if (disposed) return;
      await restoreRuns(proposals);
      missingScopes = failedScopes;
      if (!startup) void deliverRecoveredSummaries();
      if (!missingScopes.length) {
        nextRestore = undefined;
        bb.log.debug(`${log} restored`);
        return;
      }
    } catch {
      bb.log.warn(`${log} restore-failed`);
    }
    if (disposed) return;
    // Keep a brief outage behind the startup barrier, but don't stall the entire plugin.
    if (attempt === 0) return restoreTracking(1);
    const delay = Math.min(100 * 2 ** (attempt - 1), COMPLETION_MAX_RETRY_MS);
    bb.log.warn(`${RESTORE_LOG} pending=${missingScopes?.length ?? "all"} retryMs=${delay}`);
    nextRestore = timers.setTimeout(delay, undefined, { ref: false, signal: restoreAbort.signal }).then(
      () => restoreTracking(attempt + 1),
      () => undefined, // disposed during backoff
    );
  };

  // Subscribe immediately, but gate the first event/confirmation on the same recovery pass.
  const trackingReady = copilotRepo.listSharedHandoffs().catch(() => {
    sharedTargetsKnown = false;
    bb.log.warn(`${HANDOFF_TARGET_LOG} shared-targets-unavailable`);
    return [];
  }).then(async (shared) => {
    for (const id of shared) sharedHandoffs.add(id);
    await restoreTracking();
  });

  const getActiveTargetProposalId = (targetThreadId: string): string | null => {
    const runs = trackedRuns.get(targetThreadId);
    if (runs) {
      for (const [id, run] of runs) {
        if (run.route !== "self") return id;
      }
    }
    return reservedTargetThreads.get(targetThreadId) ?? null;
  };

  const enrichState = (state: CopilotState, aifChatAvailable: boolean): CopilotState => ({
    ...state,
    ...(state.proposals
      ? { proposals: state.proposals.map((p) => omitProposalFields(p, []) as CopilotProposal) }
      : {}),
    aifChatAvailable,
    ...(state.mode === "lead" && !state.leadCycle
      ? { leadCycle: createDefaultLeadCycleState() }
      : {}),
  });

  const getStateWithAvailability = async (scopeKey: string): Promise<CopilotState> => {
    const [state, aifChatAvailable] = await Promise.all([
      copilotRepo.getState(scopeKey),
      aifChatGateway.isAvailable(),
    ]);
    return enrichState(state, aifChatAvailable);
  };

  const proposeLaunch = async (input: ProposeLaunchInput): Promise<ProposeLaunchResult> => {
    const scopeKey = typeof input.scopeKey === "string" ? input.scopeKey.trim() : "";
    if (!scopeKey) {
      return { ok: false, error: "Missing scopeKey for proposal." };
    }
    if (!VALID_ROUTES.has(input.route)) {
      return { ok: false, error: `Invalid route "${String(input.route)}".` };
    }
    if (!VALID_STAGES.has(input.stage)) {
      return { ok: false, error: `Invalid stage "${String(input.stage)}".` };
    }
    const reason = typeof input.reason === "string" ? input.reason.trim() : "";
    if (!reason) {
      return { ok: false, error: "Proposal reason is required." };
    }

    const currentState = await copilotRepo.getState(scopeKey);
    if (currentState.mode !== "lead") {
      bb.log.warn(
        `[copilot.lead] propose-blocked-mode scope=${scopeKey} mode=${currentState.mode} route=${input.route}`,
      );
      return {
        ok: false,
        error: `Copilot Lead mode is not active (current mode: ${currentState.mode}). Do not call profi_propose_launch while Lead mode is off.`,
      };
    }

    const prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
    const planTitle = typeof input.planTitle === "string" ? input.planTitle.trim() : "";
    let normalizedPlanPath: string | undefined;

    const aifChatAvailable = await aifChatGateway.isAvailable();

    if (input.route === "handoff") {
      if (!aifChatAvailable) {
        return { ok: false, error: "aif-chat plugin is not available" };
      }
      const pathCheck = validateRelativePlanPath(input.planPath ?? "");
      if (!pathCheck.ok) {
        return { ok: false, error: `Invalid planPath (${pathCheck.code}).` };
      }
      normalizedPlanPath = pathCheck.planPath;
    } else if (input.route === "left-thread" || input.route === "new-thread") {
      if (!prompt) {
        return { ok: false, error: `Route "${input.route}" requires a non-empty prompt.` };
      }
    }

    const now = Date.now();
    const mainThreadId = resolveMainThreadId(scopeKey, input.mainThreadId);
    const companionThreadId =
      typeof input.companionThreadId === "string" && input.companionThreadId.trim()
        ? input.companionThreadId.trim()
        : undefined;
    const proposalId = `prop_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const cardId = `c_${randomUUID().replace(/-/g, "").slice(0, 12)}`;

    const proposal: CopilotProposal = {
      id: proposalId,
      scopeKey,
      ...(mainThreadId ? { mainThreadId } : {}),
      ...(companionThreadId ? { companionThreadId } : {}),
      route: input.route,
      stage: input.stage,
      reason,
      ...(prompt ? { prompt } : {}),
      ...(normalizedPlanPath ? { planPath: normalizedPlanPath } : {}),
      ...(planTitle ? { planTitle } : {}),
      status: "pending",
      createdAt: now,
      updatedAt: now,
    };

    await copilotRepo.upsertProposal(scopeKey, proposal);

    const prefs = await getPrefs();
    const locale = resolveLocale(prefs, `${reason}\n${prompt}`);
    const title =
      typeof input.title === "string" && input.title.trim()
        ? input.title.trim()
        : defaultProposalCardTitle(input.route, input.stage, locale);

    const card: ProfiCardPayload = {
      id: cardId,
      kind: "route-proposal",
      title,
      mainThreadId: mainThreadId ?? null,
      ...(prompt ? { prompt } : {}),
      proposal: {
        proposalId,
        scopeKey,
        route: input.route,
        stage: input.stage,
        reason,
        ...(prompt ? { prompt } : {}),
        ...(normalizedPlanPath ? { planPath: normalizedPlanPath } : {}),
        ...(planTitle ? { planTitle } : {}),
        aifChatAvailable,
      },
      createdAt: now,
    };

    await persistCard(card);
    bb.log.info(
      `[copilot.lead] proposal-created scope=${scopeKey} proposalId=${proposalId} route=${input.route} stage=${input.stage}`,
    );

    return {
      ok: true,
      proposal,
      cardId,
      directive: `::profi-card{id="${cardId}"}`,
    };
  };

  const confirmProposal: LeadOrchestratorService["confirmProposal"] = async (input) => {
    const { scopeKey, proposalId } = input;
    const mutexKey = `${scopeKey}:${proposalId}`;
    const inFlight = confirmations.get(mutexKey);
    if (inFlight) {
      bb.log.info(
        `[copilot.lead] confirm-dedup-ignored scope=${scopeKey} proposalId=${proposalId} reason=in-flight`,
      );
      const result = await inFlight;
      return result.ok ? { ...result, alreadyLaunched: true } : result;
    }

    const dispatch = dispatchProposal(input);
    confirmations.set(mutexKey, dispatch);
    try {
      return await dispatch;
    } finally {
      confirmations.delete(mutexKey);
    }
  };

  // Both decisions must claim pending under the same scope lock. Dispatch only after persistence.
  const decideProposal = async (
    scopeKey: string,
    proposalId: string,
    status: "launching" | "rejected",
    reserveTarget?: (proposal: CopilotProposal) => boolean,
  ) => {
    await trackingReady;
    const log = `[FIX:verify-lead-confirm-reject-race] [copilot.lead] scope=${scopeKey} proposalId=${proposalId} decision=${status}`;
    bb.log.debug(`${log} requested`);
    let proposal: CopilotProposal | undefined;
    let decided: CopilotProposal | undefined;
    let blockedByMode: CopilotState["mode"] | null = null;
    let launchEpoch = getScopeModeEpoch(scopeKey);
    try {
      const { state } = await copilotRepo.updateState(scopeKey, (current) => {
        const proposals = [...(current.proposals ?? [])];
        const index = proposals.findIndex((item) => item.id === proposalId);
        proposal = proposals[index];
        if (!proposal) return null;
        const canTransition =
          status === "rejected"
            ? proposal.status === "pending" || proposal.status === "awaiting_decision"
            : canConfirmProposal(proposal).ok;
        if (!canTransition) return null;
        if (status === "launching" && current.mode !== "lead") {
          blockedByMode = current.mode;
          return null;
        }
        // An unread scope can own a target outside its own chat. Leave the card retryable.
        if (status === "launching" && (!missingScopes || missingScopes.includes(scopeKey) ||
            (proposal.route === "left-thread" && missingScopes.length > 0))) {
          bb.log.warn(`${RESTORE_LOG} confirm-blocked scope=${scopeKey} proposalId=${proposalId}`);
          return null;
        }
        // The destination is unknown until dispatch. Claim the source under the
        // same lock as pending → launching, including concurrent confirmations.
        if (status === "launching" && proposal.route === "handoff") {
          const origin = resolveMainThreadId(scopeKey, proposal.mainThreadId);
          const busy = proposals.some((other) =>
            other.route === "handoff" &&
            (other.status === "launching" || isActiveHandoffProposalStatus(other.status)) &&
            resolveMainThreadId(scopeKey, other.mainThreadId) === origin,
          );
          bb.log.debug(`${HANDOFF_TARGET_LOG} check-origin scope=${scopeKey} proposalId=${proposalId} busy=${busy}`);
          if (busy) return null;
        }
        if (reserveTarget && !reserveTarget(proposal)) return null;

        launchEpoch = getScopeModeEpoch(scopeKey);
        decided =
          status === "rejected"
            ? {
                ...omitProposalFields(proposal, [
                  "pauseReason",
                  "activePauseKey",
                  "lastPauseNoticeKey",
                  "summaryPending",
                ]),
                status,
                updatedAt: Date.now(),
              }
            : { ...omitProposalFields(proposal, []), status, updatedAt: Date.now() };
        proposals[index] = decided;
        return { ...current, proposals };
      });
      bb.log.debug(
        `${log} ${decided ? "accepted" : "blocked"} previous=${proposal?.status ?? "missing"}${blockedByMode ? ` mode=${blockedByMode}` : ""}`,
      );
      return { state, proposal, decided, blockedByMode, launchEpoch };
    } catch (error) {
      bb.log.warn(`${log} state-update-failed`);
      throw error;
    }
  };

  // A launch outcome is final even when storage is temporarily unavailable.
  // Retry only the guarded write, never the external call.
  const persistLaunchOutcome = async (
    log: string,
    save: () => Promise<CopilotState | null>,
    retryMs = 0,
  ): Promise<CopilotState | null> => {
    try {
      return await save();
    } catch {
      bb.log.warn(`${log} save-failed retryMs=${retryMs}`);
      if (disposed) return null;
      if (!retryMs) return persistLaunchOutcome(log, save, 100);
      const timer = setTimeout(() => {
        outcomeTimers.delete(timer);
        if (!disposed) void persistLaunchOutcome(log, save, Math.min(retryMs * 2, COMPLETION_MAX_RETRY_MS));
      }, retryMs);
      outcomeTimers.add(timer);
      timer.unref?.();
      return null;
    }
  };

  const dispatchProposal: LeadOrchestratorService["confirmProposal"] = async ({ scopeKey, proposalId, locale }) => {
    // The card resolves Auto in the browser. Older callers only have the stored preference.
    const confirmationError = async (key: I18nKey, proposal?: CopilotProposal): Promise<string> => {
      const log = `[FIX:verify-lead-confirmation-errors-i18n] [copilot.lead] proposalId=${proposalId} key=${key}`;
      const language = locale ?? await getPrefs()
        .then(prefs => resolveLocale(prefs, proposal?.reason ?? ""))
        .catch(() => {
          bb.log.warn(`${log} prefs-unavailable fallback=en`);
          return "en" as const;
        });
      bb.log.debug(`${log} localized locale=${language}`);
      return t(key, {}, language);
    };

    const selfCompletionPending = async (proposal: CopilotProposal, state: CopilotState): Promise<ConfirmProposalResult> => ({
      ok: false,
      proposal: cleanProposal(proposal),
      state: enrichState(state, aifChatGateway.getCachedAvailability()),
      error: await confirmationError("copilot.lead.confirmError.selfPending", proposal),
    });

    let reservedTargetThreadId: string | null = null;
    try {
      const { state, proposal, decided: launchingProposal, blockedByMode, launchEpoch } = await decideProposal(
        scopeKey,
        proposalId,
        "launching",
        (pending) => {
          const target = resolveMainThreadId(scopeKey, pending.mainThreadId);
          if (pending.route !== "left-thread" || !target) return true;
          const activeTargetProposalId = getActiveTargetProposalId(target);
          if (activeTargetProposalId && activeTargetProposalId !== proposalId) {
            bb.log.warn(
              `[FIX:verify-lead-overlapping-target-runs] [copilot.lead] confirm-blocked-target-busy scope=${scopeKey} proposalId=${proposalId} targetThread=${target} activeProposalId=${activeTargetProposalId}`,
            );
            return false;
          }
          reservedTargetThreads.set(target, proposalId);
          reservedTargetThreadId = target;
          return true;
        },
      );

      if (!launchingProposal || !proposal) {
        if (proposal?.route === "self" && proposal.status === "launching") {
          return selfCompletionPending(proposal, state);
        }
        if (
          proposal &&
          (proposal.status === "running" ||
            proposal.status === "awaiting_decision" ||
            proposal.status === "completed")
        ) {
          bb.log.info(
            `[copilot.lead] confirm-dedup-ignored scope=${scopeKey} proposalId=${proposalId} status=${proposal.status}`,
          );
          return {
            ok: true,
            alreadyLaunched: true,
            proposal: cleanProposal(proposal),
            state: enrichState(state, aifChatGateway.getCachedAvailability()),
          };
        }

        const blocked = async (key: I18nKey): Promise<ConfirmProposalResult> => ({
          ok: false,
          ...cleanOptionalProposal(proposal),
          state: enrichState(state, aifChatGateway.getCachedAvailability()),
          error: await confirmationError(key, proposal),
        });
        if (blockedByMode) {
          bb.log.info(
            `[copilot.lead] confirm-blocked-mode scope=${scopeKey} proposalId=${proposalId} mode=${blockedByMode}`,
          );
          return blocked("copilot.lead.modeInactive");
        }
        if (!proposal) return blocked("copilot.lead.confirmError.notFound");
        if (proposal.status === "pending") {
          return blocked(proposal.route === "handoff"
            ? "copilot.lead.confirmError.handoffBusy"
            : "copilot.lead.confirmError.targetBusy");
        }
        if (proposal.status === "rejected") return blocked("copilot.lead.confirmError.rejected");
        if (proposal.status === "launching") return blocked("copilot.lead.confirmError.launching");
        return blocked("copilot.lead.confirmError.failed");
      }

      const activeProposal = proposal;
      const mainThreadId = resolveMainThreadId(scopeKey, activeProposal.mainThreadId);
      bb.log.info(
        `[copilot.lead] confirm-start scope=${scopeKey} proposalId=${proposalId} route=${activeProposal.route} stage=${activeProposal.stage}`,
      );

      let registeredTargetThreadId: string | null = null;
      let dispatched = false;
      let leftTurn: CopilotProposal["leftTurn"];

      const abortIfModeLeftLead = async (): Promise<ConfirmProposalResult | null> => {
        const epochChanged = getScopeModeEpoch(scopeKey) !== launchEpoch;
        const latest = await copilotRepo.getState(scopeKey).catch(() => state);
        if (!disposed && !epochChanged && latest.mode === "lead" && getScopeModeEpoch(scopeKey) === launchEpoch) {
          return null;
        }
        bb.log.info(
          `[copilot.lead] launch-aborted-mode-changed scope=${scopeKey} proposalId=${proposalId} route=${activeProposal.route} mode=${latest.mode} epochChanged=${epochChanged}`,
        );
        const restored = await persistLaunchOutcome(
          `[copilot.lead] launch-abort scope=${scopeKey} proposalId=${proposalId}`,
          async () => (await copilotRepo.updateState(scopeKey, (cur) => {
            const match = cur.proposals?.find((p) => p.id === proposalId);
            if (!match || match.status !== "launching") return null;
            return {
              ...cur,
              proposals: cur.proposals?.map((p) => (p === match ? activeProposal : p)),
            };
          })).state,
        ) ?? latest;
        const restoredProposal =
          restored.proposals?.find((p) => p.id === proposalId) ?? activeProposal;
        return {
          ok: false,
          proposal: cleanProposal(restoredProposal),
          state: enrichState(restored, aifChatGateway.getCachedAvailability()),
          error: await confirmationError("copilot.lead.confirmError.modeChanged", restoredProposal),
        };
      };

      const registerTrackedRun = (
        targetThreadId: string,
        route: CopilotRoute,
        handoffTaskId?: string,
      ): TrackedLeadRun => {
        const existingId =
          route === "handoff" || route === "self" ? null : getActiveTargetProposalId(targetThreadId);
        if (existingId && existingId !== activeProposal.id) {
          bb.log.warn(
            `[FIX:verify-lead-overlapping-target-runs] [copilot.lead] track-conflict scope=${scopeKey} proposalId=${activeProposal.id} targetThread=${targetThreadId} activeProposalId=${existingId}`,
          );
          throw new Error(
            `Target thread already has an active run in progress (${existingId}).`,
          );
        }
        registeredTargetThreadId = targetThreadId;
        const tracked: TrackedLeadRun = {
          scopeKey,
          proposalId: activeProposal.id,
          ...(activeProposal.companionThreadId
            ? { companionThreadId: activeProposal.companionThreadId }
            : {}),
          route,
          stage: activeProposal.stage,
          handoffTaskId,
        };
        trackRun(targetThreadId, tracked);
        if (reservedTargetThreads.get(targetThreadId) === activeProposal.id) {
          reservedTargetThreads.delete(targetThreadId);
        }
        bb.log.debug(
          `[FIX:verify-lead-early-completion-loss] [copilot.lead] track-registered scope=${scopeKey} proposalId=${activeProposal.id} route=${route} thread=${targetThreadId}`,
        );
        return tracked;
      };

      let receiptSaved = false;
      const recordLaunchedRun = async (opts: {
        targetThreadId: string;
        queuedMessageId?: string;
        dispatchedMessageId?: string;
        handoffTaskId?: string;
      }): Promise<{ state: CopilotState; proposal: CopilotProposal }> => {
        if (opts.handoffTaskId) {
          if (!receiptSaved) {
            try {
              await copilotRepo.saveHandoffReceipt(scopeKey, proposalId, {
                targetThreadId: opts.targetThreadId, handoffTaskId: opts.handoffTaskId,
              });
              receiptSaved = true;
            } catch {
              // A journal outage must not prevent a successful primary write.
              bb.log.warn(`${HANDOFF_LOG} receipt-save-failed proposalId=${proposalId}`);
            }
          }
          if (trackedRuns.get(opts.targetThreadId)?.get(proposalId)?.requiresTaskId && !sharedHandoffs.has(opts.targetThreadId)) {
            await copilotRepo.markSharedHandoff(opts.targetThreadId);
            sharedHandoffs.add(opts.targetThreadId);
          }
        }
        let savedProposal: CopilotProposal = {
          ...launchingProposal,
          status: "running",
          targetThreadId: opts.targetThreadId,
          ...(opts.queuedMessageId ? { queuedMessageId: opts.queuedMessageId } : {}),
          ...(opts.handoffTaskId ? { handoffTaskId: opts.handoffTaskId } : {}),
          updatedAt: Date.now(),
        };
        let preservedTerminal = false;

        const res = await copilotRepo.updateState(scopeKey, (latest) => {
          const existing = [...(latest.proposals ?? [])];
          const idx = existing.findIndex((item) => item.id === activeProposal.id);
          const current = idx >= 0 ? existing[idx]! : launchingProposal;
          const alreadyTerminal =
            current.status === "completed" || current.status === "failed";
          preservedTerminal = alreadyTerminal;

          const nextProposal: CopilotProposal = alreadyTerminal
            ? {
                ...current,
                targetThreadId: current.targetThreadId ?? opts.targetThreadId,
                ...(opts.handoffTaskId && !current.handoffTaskId
                  ? { handoffTaskId: opts.handoffTaskId }
                  : {}),
              }
            : {
                ...current,
                status: "running",
                targetThreadId: opts.targetThreadId,
                ...(leftTurn ? { leftTurn } : {}),
                ...(opts.dispatchedMessageId ? { dispatchedMessageId: opts.dispatchedMessageId } : {}),
                ...(opts.queuedMessageId ? { queuedMessageId: opts.queuedMessageId } : {}),
                ...(opts.handoffTaskId ? { handoffTaskId: opts.handoffTaskId } : {}),
                updatedAt: Date.now(),
              };
          savedProposal = nextProposal;

          if (idx >= 0) {
            existing[idx] = nextProposal;
          } else {
            existing.push(nextProposal);
          }

          const nextLeadCycle = alreadyTerminal || opts.queuedMessageId
            ? latest.leadCycle
            : progressLeadStage(latest.leadCycle, activeProposal.stage);

          return {
            ...latest,
            proposals: existing,
            ...(nextLeadCycle ? { leadCycle: nextLeadCycle } : {}),
          };
        });

        if (receiptSaved) await copilotRepo.removeHandoffReceipt(scopeKey, proposalId);
        if (preservedTerminal) {
          bb.log.info(
            `[FIX:verify-lead-early-completion-loss] [copilot.lead] preserved-early-terminal scope=${scopeKey} proposalId=${activeProposal.id} status=${savedProposal.status}`,
          );
        }

        return { state: res.state, proposal: savedProposal };
      };

      const recordLaunchedRunWithRetry = async (
        tracked: TrackedLeadRun,
        opts: {
          targetThreadId: string;
          queuedMessageId?: string;
          handoffTaskId?: string;
        },
      ): Promise<{ state: CopilotState; proposal: CopilotProposal }> => {
        for (let attempt = 0; attempt <= LAUNCH_PERSIST_RETRY_MS.length; attempt += 1) {
          try {
            return await recordLaunchedRun(opts);
          } catch (err) {
            const delayMs = LAUNCH_PERSIST_RETRY_MS[attempt];
            bb.log.warn(
              `[copilot.lead] launch-persist-retry scope=${scopeKey} proposalId=${activeProposal.id} attempt=${attempt + 1}`,
            );
            if (delayMs === undefined || disposed) {
              // The task is already running; never lose tracking or mark it failed.
              // Keep retrying persistence in the background without re-launching.
              const optimisticProposal: CopilotProposal = {
                ...launchingProposal,
                status: "running",
                targetThreadId: opts.targetThreadId,
                ...(opts.queuedMessageId ? { queuedMessageId: opts.queuedMessageId } : {}),
                ...(opts.handoffTaskId ? { handoffTaskId: opts.handoffTaskId } : {}),
                updatedAt: Date.now(),
              };
              const schedulePersistRetry = (nextDelayMs: number) => {
                if (disposed || !isTracked(opts.targetThreadId, tracked)) return;
                tracked.persistRetryTimer = setTimeout(async () => {
                  if (disposed || !isTracked(opts.targetThreadId, tracked)) return;
                  try {
                    await recordLaunchedRun({
                      ...opts,
                      queuedMessageId: tracked.queuedMessageId,
                      dispatchedMessageId: tracked.dispatchedMessageId,
                    });
                    bb.log.info(
                      `[copilot.lead] launch-persist-recovered scope=${scopeKey} proposalId=${activeProposal.id}`,
                    );
                  } catch {
                    schedulePersistRetry(Math.min(nextDelayMs * 2, COMPLETION_MAX_RETRY_MS));
                  }
                }, nextDelayMs);
                tracked.persistRetryTimer.unref?.();
              };
              schedulePersistRetry(500);
              const fallbackState: CopilotState = {
                ...state,
                proposals: state.proposals?.map((p) =>
                  p.id === activeProposal.id ? optimisticProposal : p,
                ),
              };
              void err;
              return { state: fallbackState, proposal: optimisticProposal };
            }
            await new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, delayMs);
              timer.unref?.();
            });
          }
        }
        throw new Error("Unreachable launch persist loop");
      };

      const finishThreadLaunch = async (
        threadId: string,
        tracked: TrackedLeadRun,
        events: LeadRunEvent[],
      ): Promise<ConfirmProposalResult> => {
        // Keep later events behind any early completion until the target is durable.
        tracked.pendingSend = { events };
        let launched: { state: CopilotState; proposal: CopilotProposal };
        try {
          launched = await recordLaunchedRunWithRetry(tracked, {
            targetThreadId: threadId,
            queuedMessageId: tracked.queuedMessageId,
          });
          let idx = 0;
          while (idx < events.length) {
            const event = events[idx++]!;
            if (!isTracked(threadId, tracked)) break;
            try {
              await applyRunEvent(threadId, tracked, event);
            } catch {
              const prefix = "action" in event ? QUEUE_LOG : COMPLETION_LOG;
              const action =
                "action" in event
                  ? event.action
                  : "closed" in event
                    ? event.closed
                    : event.failed
                      ? "failed"
                      : "idle";
              bb.log.warn(
                `${prefix} replay-event-failed thread=${threadId} proposalId=${tracked.proposalId} action=${action}`,
              );
            }
          }
        } finally {
          delete tracked.pendingSend;
        }
        const current =
          events.length &&
          !tracked.completion?.retryTimer &&
          !tracked.dispatchRetryTimer &&
          !tracked.selfSettleRetryTimer
            ? await copilotRepo.getProposal(scopeKey, proposalId).catch(() => launched)
            : launched;
        return {
          ok: true,
          proposal: cleanProposal(current.proposal ?? launched.proposal),
          state: enrichState(current.state, aifChatGateway.getCachedAvailability()),
        };
      };

      try {
        if (activeProposal.route === "self") {
          const dispatchLog = `[FIX:verify-self-dispatch-failure] [copilot.lead] scope=${scopeKey} proposalId=${proposalId}`;
          bb.log.debug(`${dispatchLog} dispatch`);
          let locale: "ru" | "en" = "en";
          let companionThreadId: string | null = null;
          let sentReceipt: Awaited<ReturnType<typeof bb.sdk.threads.send>> | null = null;
          let trackedSelf: TrackedLeadRun | null = null;
          let selfPendingEvents: LeadRunEvent[] = [];
          try {
            locale = resolveLocale(await getPrefs(), activeProposal.reason);
            companionThreadId =
              activeProposal.companionThreadId ?? (await companionRepo.getCompanionId(scopeKey));
            if (!companionThreadId) throw new Error("Missing companion");
          } catch {
            bb.log.warn(`${dispatchLog} dispatch-failed reason=preflight`);
            const restored = await copilotRepo.upsertProposal(scopeKey, activeProposal);
            return {
              ok: false,
              error: locale === "ru"
                ? "Не удалось отправить сообщение в правый чат. Подтвердите шаг ещё раз."
                : "Could not notify the companion. Retry confirmation.",
              proposal: cleanProposal(activeProposal),
              state: enrichState(restored, aifChatGateway.getCachedAvailability()),
            };
          }

          const abortedSelf = await abortIfModeLeftLead();
          if (abortedSelf) return abortedSelf;

          try {
            const notice = buildSelfNotice(activeProposal, locale);
            trackedSelf = registerTrackedRun(companionThreadId, "self");
            trackedSelf.pendingSend = { events: [] };
            selfPendingEvents = trackedSelf.pendingSend.events;
            sentReceipt = await bb.sdk.threads.send({
              threadId: companionThreadId,
              input: [{ type: "text", text: notice, mentions: [] }],
              mode: "auto",
            });
            if (!sentReceipt.ok) throw new Error("Dispatch rejected");
            dispatched = true;
          } catch {
            if (trackedSelf && companionThreadId) {
              delete trackedSelf.pendingSend;
              stopTracking(companionThreadId, activeProposal.id);
            }
            // Only a failed dispatch is retryable. Never resend after an accepted notice.
            bb.log.warn(`${dispatchLog} dispatch-failed reason=send`);
            const restored = await copilotRepo.upsertProposal(scopeKey, activeProposal);
            return {
              ok: false,
              error: locale === "ru"
                ? "Не удалось отправить сообщение в правый чат. Подтвердите шаг ещё раз."
                : "Could not notify the companion. Retry confirmation.",
              proposal: cleanProposal(activeProposal),
              state: enrichState(restored, aifChatGateway.getCachedAvailability()),
            };
          }

          if (sentReceipt.delivery === "queued") {
            const queuedId = sentReceipt.queuedMessage?.id;
            if (!queuedId) {
              delete trackedSelf.pendingSend;
              stopTracking(companionThreadId, activeProposal.id);
              throw new Error("Queued Lead self message has no ID.");
            }
            trackedSelf.queuedMessageId = queuedId;
            bb.log.info(
              `[copilot.lead] route-dispatched scope=${scopeKey} proposalId=${proposalId} route=self thread=${companionThreadId} delivery=queued row=${queuedId}`,
            );
            return await finishThreadLaunch(companionThreadId, trackedSelf, selfPendingEvents);
          }

          delete trackedSelf.pendingSend;
          stopTracking(companionThreadId, activeProposal.id);

          const completedProposal: CopilotProposal = {
            ...launchingProposal,
            status: "completed",
            targetThreadId: companionThreadId,
            updatedAt: Date.now(),
          };
          // The notice was accepted. Retry only the locked state transition, never dispatch.
          const log = `[FIX:verify-self-post-dispatch-persistence] [copilot.lead] scope=${scopeKey} proposalId=${proposalId}`;
          const updatedState = await persistLaunchOutcome(log, async () => {
            const saved = await copilotRepo.updateState(scopeKey, (latest) => {
              const match = latest.proposals?.find((item) => item.id === proposalId);
              if (match?.status !== "launching") return null;
              // A delayed retry must not rewind a stage selected during the outage.
              const sameCycle = latest.leadCycle?.currentStage === state.leadCycle?.currentStage &&
                latest.leadCycle?.updatedAt === state.leadCycle?.updatedAt;
              return {
                ...latest,
                proposals: latest.proposals?.map((item) => item === match ? completedProposal : item),
                ...(sameCycle ? { leadCycle: progressLeadStage(latest.leadCycle, activeProposal.stage) } : {}),
              };
            });
            // A partial write may have committed the completion before reporting failure.
            if (!saved.updated && !saved.state.proposals?.some((p) => p.id === proposalId && p.status === "completed")) {
              bb.log.warn(`${log} launch-claim-missing`);
              return null;
            }
            bb.log.debug(`${log} saved updated=${saved.updated}`);
            return saved.state;
          });
          if (!updatedState) return selfCompletionPending(launchingProposal, state);
          bb.log.info(
            `[copilot.lead] route-dispatched scope=${scopeKey} proposalId=${proposalId} route=self thread=${companionThreadId}`,
          );
          return {
            ok: true,
            proposal: cleanProposal(completedProposal),
            state: enrichState(updatedState, aifChatGateway.getCachedAvailability()),
          };
        }

        if (activeProposal.route === "left-thread") {
          if (!mainThreadId) {
            throw new Error("No linked left thread available for left-thread dispatch.");
          }
          if (!activeProposal.prompt?.trim()) {
            throw new Error("Proposal prompt is empty.");
          }

          // A queued receipt has no message sequence. Exclude every request
          // already present, including previous launches of the same prompt.
          const [lastEvent] = await bb.sdk.threads.events.list({ threadId: mainThreadId, order: "desc", limit: 1 });
          const abortedLeft = await abortIfModeLeftLead();
          if (abortedLeft) return abortedLeft;

          const tracked = registerTrackedRun(mainThreadId, "left-thread");
          // Keep queue notifications in order until the receipt identifies the dispatch.
          tracked.pendingSend = { events: [] };
          const { events } = tracked.pendingSend;
          const receipt = await bb.sdk.threads.send({
            threadId: mainThreadId,
            input: [{ type: "text", text: activeProposal.prompt, mentions: [] }],
            originPluginId: bb.pluginId,
            mode: "queue-if-active",
          });
          dispatched = true;
          if (receipt.delivery || lastEvent) {
            leftTurn = {
              afterSeq: lastEvent?.seq ?? 0,
              ...(receipt.delivery === "sent" && receipt.messageSequence != null
                ? { messageSequence: receipt.messageSequence } : {}),
            };
          }
          if (receipt.delivery === "queued") {
            const id = receipt.queuedMessage?.id;
            if (!id) throw new Error("Queued Lead message has no ID.");
            tracked.queuedMessageId = id;
            bb.log.debug(`${QUEUE_LOG} waiting thread=${mainThreadId} proposalId=${proposalId} row=${id}`);
          } else {
            // A direct receipt arms completion. Only a fresh active transition can
            // establish an earlier boundary for a fast turn that already finished.
            const ignored = tracked.pendingSend.activeFrom ?? events.length;
            events.splice(0, ignored);
            bb.log.debug(
              `[FIX:verify-lead-sent-turn-attribution] [copilot.lead] armed thread=${mainThreadId} proposalId=${proposalId} ignored=${ignored} retained=${events.length}`,
            );
          }

          bb.log.info(
            `[copilot.lead] route-dispatched scope=${scopeKey} proposalId=${proposalId} route=left-thread thread=${mainThreadId}`,
          );
          return await finishThreadLaunch(mainThreadId, tracked, events);
        }

        if (activeProposal.route === "new-thread") {
          if (!activeProposal.prompt?.trim()) {
            throw new Error("Proposal prompt is empty.");
          }
          if (!mainThreadId) {
            throw new Error(
              "Could not determine the source project for the linked left thread; cancelled new-thread launch.",
            );
          }
          const parentCtx = await mainThreadReader.resolveMainThreadContext(mainThreadId);
          if (!parentCtx.projectId) {
            bb.log.warn(
              `[copilot.lead] new-thread-project-unresolved scope=${scopeKey} proposalId=${proposalId} mainThreadId=${mainThreadId}`,
            );
            throw new Error(
              "Could not determine the source project for the linked left thread; cancelled new-thread launch.",
            );
          }
          const projectId = parentCtx.projectId;
          const environment = parentCtx.environmentId
            ? ({ type: "reuse", environmentId: parentCtx.environmentId } as const)
            : ({ type: "project-default" } as const);

          const abortedNew = await abortIfModeLeftLead();
          if (abortedNew) return abortedNew;

          const early = new Map<string, LeadRunEvent>();
          pendingSpawns.add(early);
          let threadId: string;
          let completion: LeadRunEvent | undefined;
          try {
            const spawned = await bb.sdk.threads.spawn({
              projectId,
              environment,
              prompt: activeProposal.prompt,
              title: `Lead · ${activeProposal.stage}`,
              pluginMetadata: {
                role: LEAD_EXECUTOR_ROLE,
                leadScopeKey: scopeKey,
                proposalId: activeProposal.id,
                stage: activeProposal.stage,
              },
            });
            dispatched = true;
            threadId = spawned.id;
            completion = early.get(threadId);
          } catch (error) {
            bb.log.warn(`${SPAWN_LOG} spawn-failed proposalId=${proposalId}`);
            throw error;
          } finally {
            pendingSpawns.delete(early);
            early.clear();
          }
          const tracked = registerTrackedRun(threadId, "new-thread");
          bb.log.info(
            `[copilot.lead] route-dispatched scope=${scopeKey} proposalId=${activeProposal.id} route=new-thread thread=${threadId} projectId=${projectId} role=${LEAD_EXECUTOR_ROLE}`,
          );
          if (completion) bb.log.debug(`${SPAWN_LOG} replay thread=${threadId} proposalId=${proposalId}`);
          const result = await finishThreadLaunch(threadId, tracked, completion ? [completion] : []);
          if (completion) bb.log.debug(`${SPAWN_LOG} replayed proposalId=${proposalId} status=${result.proposal?.status}`);
          return result;
        }

        // route === "handoff"
        const available = await aifChatGateway.isAvailable({ bypassCache: true });
        if (!available) {
          const failedProposal: CopilotProposal = {
            ...launchingProposal,
            status: "failed",
            error: "aif-chat-unavailable",
            updatedAt: Date.now(),
          };
          const updatedState = await copilotRepo.upsertProposal(scopeKey, failedProposal);
          bb.log.warn(
            `[copilot.lead] confirm-failed scope=${scopeKey} proposalId=${proposalId} route=handoff error=aif-chat-unavailable`,
          );
          return {
            ok: false,
            proposal: cleanProposal(failedProposal),
            state: enrichState(updatedState, false),
            error: await confirmationError("copilot.lead.handoffUnavailable", failedProposal),
          };
        }

        const pathCheck = validateRelativePlanPath(activeProposal.planPath ?? "");
        if (!pathCheck.ok) {
          throw new Error(`Invalid planPath (${pathCheck.code}).`);
        }
        if (!mainThreadId) {
          throw new Error("No linked thread available for aif-chat handoff.");
        }

        const abortedHandoff = await abortIfModeLeftLead();
        if (abortedHandoff) return abortedHandoff;

        const launchRes = await aifChatGateway.launchPlan({
          threadId: mainThreadId,
          planPath: pathCheck.planPath,
          planTitle: activeProposal.planTitle,
        });
        dispatched = true;
        const tracked = registerTrackedRun(launchRes.threadId, "handoff", launchRes.taskId);

        const { state: updatedState, proposal: runningProposal } = await recordLaunchedRunWithRetry(
          tracked,
          {
            targetThreadId: launchRes.threadId,
            handoffTaskId: launchRes.taskId,
          },
        );
        scheduleHandoffCheck(launchRes.threadId, tracked);
        bb.log.info(
          `${HANDOFF_TARGET_LOG} handoff-launched scope=${scopeKey} proposalId=${proposalId} thread=${launchRes.threadId}${launchRes.taskId ? ` taskId=${launchRes.taskId}` : ""}`,
        );

        return {
          ok: true,
          proposal: cleanProposal(runningProposal),
          state: enrichState(updatedState, true),
        };
      } catch (err) {
        if (!dispatched && registeredTargetThreadId) {
          stopTracking(registeredTargetThreadId, activeProposal.id);
        }
        // Launch errors can echo the entire private prompt. Log only the failure phase.
        const code = dispatched ? "post_dispatch_failed" : "launch_failed";
        bb.log.warn(
          `[FIX:verify-lead-private-prompt-logging] [copilot.lead] confirm-failed scope=${scopeKey} proposalId=${proposalId} route=${activeProposal.route} code=${code}`,
        );
        if (dispatched && activeProposal.route === "self") {
          return selfCompletionPending(launchingProposal, state);
        }
        if (dispatched) {
          const fallbackState = await copilotRepo.getState(scopeKey).catch(() => state);
          return {
            ok: true,
            proposal: cleanProposal({
              ...launchingProposal,
              status: "running",
              ...(registeredTargetThreadId ? { targetThreadId: registeredTargetThreadId } : {}),
              updatedAt: Date.now(),
            }),
            state: enrichState(fallbackState, aifChatGateway.getCachedAvailability()),
          };
        }
        const errMsg = formatErrorMessage(err);
        const failedProposal: CopilotProposal = {
          ...launchingProposal,
          status: "failed",
          error: errMsg,
          updatedAt: Date.now(),
        };
        const updatedState = await persistLaunchOutcome(
          `[copilot.lead] launch-failure scope=${scopeKey} proposalId=${proposalId}`,
          async () => (await copilotRepo.updateState(scopeKey, (latest) => {
            const match = latest.proposals?.find(p => p.id === proposalId);
            if (match?.status !== "launching") return null;
            return { ...latest, proposals: latest.proposals?.map(p => p === match ? failedProposal : p) };
          })).state,
        );
        return {
          ok: false,
          proposal: cleanProposal(failedProposal),
          state: enrichState(updatedState ?? state, aifChatGateway.getCachedAvailability()),
          error: errMsg,
        };
      }
    } finally {
      if (reservedTargetThreadId && reservedTargetThreads.get(reservedTargetThreadId) === proposalId) {
        reservedTargetThreads.delete(reservedTargetThreadId);
      }
    }
  };

  const rejectProposal = async ({
    scopeKey,
    proposalId,
  }: {
    scopeKey: string;
    proposalId: string;
  }): Promise<RejectProposalResult> => {
    const { state, proposal, decided } = await decideProposal(scopeKey, proposalId, "rejected");
    if (decided && decided.targetThreadId) {
      stopTracking(decided.targetThreadId, proposalId);
      if (decided.route === "handoff") {
        await retireHandoffTarget(decided.targetThreadId);
      }
      bb.log.info(
        `${HANDOFF_LOG} stop-tracking scope=${scopeKey} proposalId=${proposalId} thread=${decided.targetThreadId}`,
      );
    }
    return {
      ok: Boolean(decided),
      ...cleanOptionalProposal(decided ?? proposal),
      state: enrichState(state, aifChatGateway.getCachedAvailability()),
      ...(decided ? {} : { error: proposal ? `Proposal is already ${proposal.status}` : "Proposal not found" }),
    };
  };

  const setLeadStage = async ({
    scopeKey,
    stage,
  }: {
    scopeKey: string;
    stage: LeadStage;
  }): Promise<CopilotState> => {
    const [current, aifChatAvailable] = await Promise.all([
      copilotRepo.getState(scopeKey),
      aifChatGateway.isAvailable(),
    ]);
    const nextCycle = advanceLeadStage(current.leadCycle, stage);
    const updated = await copilotRepo.setLeadCycle(scopeKey, nextCycle);
    return enrichState(updated, aifChatAvailable);
  };

  const readLatestAssistantTextBestEffort = async (threadId: string): Promise<string | null> => {
    try {
      const ctx = await mainThreadReader.readMainThreadContext(threadId, 4);
      for (let i = ctx.messages.length - 1; i >= 0; i -= 1) {
        const msg = ctx.messages[i];
        if (msg?.role === "assistant" && msg.text.trim()) {
          return msg.text.trim();
        }
      }
    } catch {
      // best-effort fallback only
    }
    return null;
  };

  // Both polling and thread events can return after another observer advanced or paused the cycle.
  const applyHandoffActiveState = async (
    run: TrackedLeadRun,
    threadId: string,
    stage: LeadStage | null,
  ) => {
    const { state, updated } = await copilotRepo.updateState(run.scopeKey, (latest) => {
      const current = latest.proposals?.find((p) => p.id === run.proposalId);
      if (
        disposed ||
        latest.mode !== "lead" ||
        !isActiveHandoffProposalStatus(current?.status) ||
        current?.route !== "handoff" ||
        current.targetThreadId !== threadId ||
        current.handoffTaskId !== run.handoffTaskId
      ) {
        return null;
      }
      const resumed = current.status === "awaiting_decision";
      const cycle = latest.leadCycle;
      const shouldAdvance =
        stage !== null &&
        (!cycle || LEAD_STAGES.indexOf(stage) > LEAD_STAGES.indexOf(cycle.currentStage));
      if (!resumed && !shouldAdvance) return null;
      return {
        ...latest,
        ...(resumed
          ? {
              proposals: latest.proposals?.map((p) =>
                p === current
                  ? {
                      ...omitProposalFields(p, [
                        "pauseReason",
                        "activePauseKey",
                        "lastPauseNoticeKey",
                      ]),
                      status: "running" as const,
                      updatedAt: Date.now(),
                    }
                  : p,
              ),
            }
          : {}),
        ...(shouldAdvance && stage ? { leadCycle: progressLeadStage(cycle, stage) } : {}),
      };
    });
    if (updated) {
      pauseNoticeBackoffs.delete(run.proposalId);
      pauseNoticeInFlight.delete(run.proposalId);
      deliveredPauseEpisodes.delete(run.proposalId);
      bb.log.debug(`${HANDOFF_LOG} active proposalId=${run.proposalId} stage=${stage ?? "unchanged"}`);
    }
    return state;
  };

  const applyHandoffPausedState = async (
    run: TrackedLeadRun,
    threadId: string,
    statusRes: HandoffStatusResult,
  ): Promise<CopilotState> => {
    if (suppressedProposals.has(run.proposalId)) {
      return copilotRepo.getState(run.scopeKey);
    }
    const handoffStatus = statusRes.status ?? "blocked_external";
    const prefsForReason =
      !statusRes.pauseReason && statusRes.manualReviewReason ? await getPrefs() : null;
    let pauseReason = statusRes.pauseReason;
    let episodeKey = "";
    let needsNotice = false;
    let needsNoticeKeyBackfill = false;
    let companionThreadId: string | undefined = run.companionThreadId;
    let noticeStage: LeadStage = run.stage;
    let proposalReason = "";

    const { state, updated } = await copilotRepo.updateState(run.scopeKey, (latest) => {
      const current = latest.proposals?.find((p) => p.id === run.proposalId);
      if (
        disposed ||
        latest.mode !== "lead" ||
        !isActiveHandoffProposalStatus(current?.status) ||
        current?.route !== "handoff" ||
        current.targetThreadId !== threadId ||
        current.handoffTaskId !== run.handoffTaskId
      ) {
        return null;
      }
      companionThreadId = companionThreadId ?? current.companionThreadId;
      noticeStage = latest.leadCycle?.currentStage ?? current.stage;
      proposalReason = current.reason;
      if (!pauseReason && statusRes.manualReviewReason && prefsForReason) {
        const reasonLocale = resolveLocale(prefsForReason, current.reason);
        pauseReason = formatHandoffManualReviewReason(statusRes.manualReviewReason, reasonLocale);
      }
      // Keep one continuous pause episode key even if pauseReason appears or changes between polls.
      episodeKey =
        current.status === "awaiting_decision" && current.activePauseKey
          ? current.activePauseKey
          : `pause_${Date.now()}_${randomUUID().slice(0, 6)}`;
      const alreadyDeliveredInMemory = deliveredPauseEpisodes.get(run.proposalId) === episodeKey;
      needsNotice = current.lastPauseNoticeKey !== episodeKey && !alreadyDeliveredInMemory;
      needsNoticeKeyBackfill =
        alreadyDeliveredInMemory && current.lastPauseNoticeKey !== episodeKey;
      const needsStateChange =
        current.status !== "awaiting_decision" ||
        current.pauseReason !== pauseReason ||
        current.activePauseKey !== episodeKey;
      if (!needsStateChange) return null;
      return {
        ...latest,
        proposals: latest.proposals?.map((p) =>
          p === current
            ? {
                ...omitProposalFields(p, ["pauseReason"]),
                status: "awaiting_decision" as const,
                ...(pauseReason ? { pauseReason } : {}),
                activePauseKey: episodeKey,
                updatedAt: Date.now(),
              }
            : p,
        ),
      };
    });

    if (updated) {
      bb.log.info(
        `${HANDOFF_LOG} paused proposalId=${run.proposalId} thread=${threadId} status=${handoffStatus} needsNotice=${needsNotice}`,
      );
    }

    const persistDeliveredPauseKey = async (): Promise<CopilotState | null> => {
      try {
        const res = await copilotRepo.updateState(run.scopeKey, (latest) => {
          const current = latest.proposals?.find((p) => p.id === run.proposalId);
          if (
            !current ||
            current.status !== "awaiting_decision" ||
            current.activePauseKey !== episodeKey ||
            current.lastPauseNoticeKey === episodeKey
          ) {
            return null;
          }
          return {
            ...latest,
            proposals: latest.proposals?.map((p) =>
              p === current ? { ...p, lastPauseNoticeKey: episodeKey, updatedAt: Date.now() } : p,
            ),
          };
        });
        return res.state;
      } catch {
        return null;
      }
    };

    if (needsNoticeKeyBackfill && episodeKey && !disposed) {
      const backfilled = await persistDeliveredPauseKey();
      return backfilled ?? state;
    }

    if (needsNotice && episodeKey && !disposed) {
      const now = Date.now();
      const existingBackoff = pauseNoticeBackoffs.get(run.proposalId);
      if (
        pauseNoticeInFlight.has(run.proposalId) ||
        (existingBackoff && now < existingBackoff.nextRetryAt)
      ) {
        return state;
      }

      pauseNoticeInFlight.add(run.proposalId);
      try {
        const prefs = prefsForReason ?? (await getPrefs());
        const locale = resolveLocale(prefs, `${proposalReason}\n${pauseReason ?? ""}`);
        const noticeText = formatLeadPauseNotice({
          handoffStatus,
          stage: noticeStage,
          pauseReason,
          retryAfter: statusRes.retryAfter,
          manualReviewRequired: statusRes.manualReviewRequired,
          manualReviewReason: statusRes.manualReviewReason,
          locale,
        });
        const targetCompanion =
          companionThreadId || (await companionRepo.getCompanionId(run.scopeKey));
        if (!targetCompanion || disposed) {
          throw new Error("missing-companion");
        }
        const sent = await bb.sdk.threads.send({
          threadId: targetCompanion,
          input: [{ type: "text", text: noticeText, mentions: [] }],
          mode: "auto",
        });
        if (!sent.ok) {
          throw new Error("send-rejected");
        }
        // Remember delivery in memory before persisting so a KV write failure cannot trigger duplicate notices.
        deliveredPauseEpisodes.set(run.proposalId, episodeKey);
        pauseNoticeBackoffs.delete(run.proposalId);
        // Record delivery only if still in the same continuous pause episode.
        await persistDeliveredPauseKey();
      } catch {
        const attempts = (pauseNoticeBackoffs.get(run.proposalId)?.attempts ?? 0) + 1;
        const retryMs = Math.min(
          PAUSE_NOTICE_INITIAL_RETRY_MS * 2 ** (attempts - 1),
          PAUSE_NOTICE_MAX_RETRY_MS,
        );
        pauseNoticeBackoffs.set(run.proposalId, {
          attempts,
          nextRetryAt: Date.now() + retryMs,
        });
        bb.log.warn(
          `${HANDOFF_LOG} pause-notice-failed proposalId=${run.proposalId} attempts=${attempts} retryMs=${retryMs}`,
        );
      } finally {
        pauseNoticeInFlight.delete(run.proposalId);
      }
    }

    return state;
  };

  const applyHandoffStatus = async (
    tracked: TrackedLeadRun,
    threadId: string,
    statusRes: HandoffStatusResult | null,
    opts: {
      source: string;
      fallbackAssistantText?: string | null;
    },
  ): Promise<{ state: CopilotState | null; settled: boolean }> => {
    if (!statusRes?.status || !matchesHandoff(tracked, statusRes.taskId)) {
      bb.log.debug(`${HANDOFF_LOG} status-unavailable thread=${threadId} proposalId=${tracked.proposalId}`);
      return { state: null, settled: false };
    }

    const rawStatus = statusRes.status;
    if (isTerminalDoneStatus(rawStatus) || isTerminalFailedStatus(rawStatus)) {
      const failed = isTerminalFailedStatus(rawStatus);
      const awaitingOwnerApproval = !failed && rawStatus.trim().toLowerCase() === "done";
      const rawSummary =
        statusRes.summary ||
        (tracked.requiresTaskId
          ? null
          : opts.fallbackAssistantText ?? (await readLatestAssistantTextBestEffort(threadId)));
      bb.log.info(
        `[FIX:verify-handoff-completion] [copilot.lead] handoff-terminal source=${opts.source} scope=${tracked.scopeKey} proposalId=${tracked.proposalId} thread=${threadId} status=${rawStatus}`,
      );
      await settleAndDeliverSummary(tracked, {
        threadId,
        failed,
        lastAssistantText: rawSummary,
        errorMessage: failed ? statusRes.summary || statusRes.pauseReason || rawStatus : null,
        awaitingOwnerApproval,
      });
      return { state: null, settled: true };
    }

    if (isHandoffPausedStatus(statusRes)) {
      const nextState = await applyHandoffPausedState(tracked, threadId, statusRes);
      return { state: nextState, settled: false };
    }

    const mappedStage = mapHandoffStatusToLeadStage(rawStatus);
    const nextState = await applyHandoffActiveState(tracked, threadId, mappedStage);
    return { state: nextState, settled: false };
  };

  const getProposalStatus = async ({
    scopeKey,
    proposalId,
  }: {
    scopeKey: string;
    proposalId: string;
  }): Promise<ProposalStatusResult> => {
    await trackingReady;
    let { state, proposal } = await copilotRepo.getProposal(scopeKey, proposalId);
    const aifChatAvailable = await aifChatGateway.isAvailable();

    if (
      proposal &&
      proposal.route === "handoff" &&
      isActiveHandoffProposalStatus(proposal.status) &&
      proposal.targetThreadId
    ) {
      const targetThreadId = proposal.targetThreadId;
      const observed = trackedRuns.get(targetThreadId)?.get(proposalId);
      const statusRes = await aifChatGateway.getHandoffStatus(targetThreadId);
      // A concurrent idle, failure or plugin shutdown can retire this run during the RPC.
      if (disposed || (observed && !isTracked(targetThreadId, observed))) {
        const latest = await copilotRepo.getProposal(scopeKey, proposalId);
        return {
          proposal: latest.proposal ? cleanProposal(latest.proposal) : null,
          state: enrichState(latest.state, aifChatAvailable),
        };
      }
      const tracked: TrackedLeadRun = observed ?? {
        scopeKey,
        proposalId,
        companionThreadId: proposal.companionThreadId,
        route: proposal.route,
        stage: proposal.stage,
        handoffTaskId: proposal.handoffTaskId,
        requiresTaskId: !sharedTargetsKnown || sharedHandoffs.has(targetThreadId) || trackedRuns.has(targetThreadId),
      };
      const applied = await applyHandoffStatus(tracked, targetThreadId, statusRes, {
        source: "poll",
      });
      if (applied.settled || applied.state) {
        const refreshed = await copilotRepo.getProposal(scopeKey, proposalId);
        state = refreshed.state;
        proposal = refreshed.proposal;
      }
    }

    return {
      proposal: proposal ? cleanProposal(proposal) : null,
      state: enrichState(state, aifChatAvailable),
    };
  };

  const clearPendingSummaryFlag = async (scopeKey: string, proposalId: string): Promise<void> => {
    await copilotRepo
      .updateState(scopeKey, (state) => {
        const match = state.proposals?.find((p) => p.id === proposalId);
        if (!match?.summaryPending) return null;
        return {
          ...state,
          proposals: state.proposals?.map((p) =>
            p === match
              ? { ...omitProposalFields(p, ["summaryPending"]), updatedAt: Date.now() }
              : p,
          ),
        };
      })
      .catch(() => undefined);
  };

  const deliverSummary = async (
    scopeKey: string,
    proposalId: string,
    summary: string,
    originalCompanionThreadId?: string,
  ): Promise<void> => {
    if (disposed) return;
    if (suppressedProposals.has(proposalId)) {
      await clearPendingSummaryFlag(scopeKey, proposalId);
      return;
    }
    const log = `${SUMMARY_LOG} scope=${scopeKey} proposalId=${proposalId}`;
    try {
      const currentState = await copilotRepo.getState(scopeKey);
      if (disposed) return;
      if (currentState.mode !== "lead") {
        bb.log.info(`${log} skip-summary-delivery-mode mode=${currentState.mode}`);
        await clearPendingSummaryFlag(scopeKey, proposalId);
        return;
      }
      const persistedCompanion = currentState.proposals?.find(
        (p) => p.id === proposalId,
      )?.companionThreadId;
      const companionThreadId =
        originalCompanionThreadId ||
        persistedCompanion ||
        (await companionRepo.getCompanionId(scopeKey));
      if (disposed) return;
      if (!companionThreadId) {
        bb.log.warn(`${log} missing-companion`);
        return;
      }
      const sent = await bb.sdk.threads.send({
        threadId: companionThreadId,
        input: [{ type: "text", text: summary, mentions: [] }],
        mode: "auto",
      });
      if (!sent.ok) {
        bb.log.warn(`${log} summary-delivery-rejected`);
        return;
      }
      // Acknowledge only this delivery. The user may have moved on to another stage.
      await copilotRepo.updateState(scopeKey, (state) => {
        const match = state.proposals?.find((p) => p.id === proposalId);
        if (!match?.summaryPending) return null;
        return {
          ...state,
          proposals: state.proposals?.map((p) =>
            p === match
              ? { ...omitProposalFields(p, ["summaryPending"]), summary, updatedAt: Date.now() }
              : p,
          ),
        };
      });
      bb.log.info(`${log} summary-delivered companionThreadId=${companionThreadId}`);
    } catch {
      bb.log.warn(`${log} summary-delivery-failed`);
    }
  };

  const deliverRecoveredSummaries = async () => {
    for (const { scopeKey, proposalId, companionThreadId, summary } of recoveredSummaries.splice(0)) {
      if (disposed) return;
      bb.log.debug(`${SUMMARY_LOG} recovering scope=${scopeKey} proposalId=${proposalId}`);
      await deliverSummary(scopeKey, proposalId, summary, companionThreadId);
    }
  };

  const settleAndDeliverSummary = async (
    tracked: TrackedLeadRun,
    opts: {
      threadId: string;
      failed: boolean;
      lastAssistantText?: string | null;
      errorMessage?: string | null;
      awaitingOwnerApproval?: boolean;
    },
    retryMs = 100,
  ): Promise<void> => {
    // Claim the first terminal event before yielding. Later turns cannot replace it during an outage.
    if (disposed || tracked.completion) return;
    if (suppressedProposals.has(tracked.proposalId)) {
      stopTracking(opts.threadId, tracked.proposalId);
      return;
    }
    tracked.completion = {};
    const { scopeKey, proposalId, route, stage } = tracked;
    const status = opts.failed ? "failed" : "completed";
    const log = `${COMPLETION_LOG} scope=${scopeKey} proposalId=${proposalId} route=${route} status=${status}`;
    bb.log.debug(`${log} saving-result`);
    let prefs: ProfiPrefs;
    let locale: "en" | "ru" = "en";
    let fallbackSummary = "";
    let modeAtCompletion: CopilotState["mode"] = "off";
    let proposalCompanionId: string | undefined = tracked.companionThreadId;
    try {
      prefs = await getPrefs();
      // Read the reason and commit the fallback in the same locked state update.
      const { updated, state: settledState } = await copilotRepo.updateState(scopeKey, (state) => {
        if (disposed) return null;
        const match = state.proposals?.find((p) => p.id === proposalId);
        if (
          !match ||
          (match.status !== "running" &&
            match.status !== "awaiting_decision" &&
            match.status !== "launching")
        ) {
          return null;
        }
        proposalCompanionId = proposalCompanionId ?? match.companionThreadId;
        locale = resolveLocale(prefs, `${match.reason}\n${opts.lastAssistantText ?? ""}\n${opts.errorMessage ?? ""}`);
        fallbackSummary = buildFallbackReturnSummary({
          route, stage, locale,
          lastAssistantText: opts.lastAssistantText,
          error: opts.errorMessage,
          awaitingOwnerApproval: opts.awaitingOwnerApproval,
        });
        const shouldDeliver = state.mode === "lead";
        const terminal: CopilotProposal = {
          ...omitProposalFields(match, [
            "queuedMessageId",
            "pauseReason",
            "activePauseKey",
            "lastPauseNoticeKey",
            "summaryPending",
          ]),
          status,
          targetThreadId: opts.threadId,
          ...(tracked.handoffTaskId ? { handoffTaskId: tracked.handoffTaskId } : {}),
          summary: fallbackSummary,
          ...(shouldDeliver ? { summaryPending: true } : {}),
          ...(opts.failed && opts.errorMessage ? { error: opts.errorMessage } : {}),
          updatedAt: Date.now(),
        };
        return {
          ...state,
          proposals: state.proposals?.map((p) => p === match ? terminal : p),
          ...(!opts.failed && shouldDeliver ? { leadCycle: completeLeadStage(state.leadCycle, stage) } : {}),
        };
      });
      modeAtCompletion = settledState.mode;
      if (updated && route === "handoff") await retireHandoffTarget(opts.threadId);
      stopTracking(opts.threadId, proposalId);
      if (!updated || disposed) return;
      bb.log.info(`${log} run-completed mode=${modeAtCompletion}`);
    } catch {
      if (disposed || !isTracked(opts.threadId, tracked)) return;
      bb.log.warn(`${log} save-result-failed retryMs=${retryMs}`);
      tracked.completion.retryTimer = setTimeout(() => {
        if (disposed || !isTracked(opts.threadId, tracked)) return;
        delete tracked.completion;
        void settleAndDeliverSummary(tracked, opts, Math.min(retryMs * 2, COMPLETION_MAX_RETRY_MS));
      }, retryMs);
      tracked.completion.retryTimer.unref?.();
      return;
    }

    if (modeAtCompletion !== "lead") {
      bb.log.info(`${log} skip-auto-summary mode=${modeAtCompletion}`);
      return;
    }

    const triple = resolveObserverModelTriple(prefs);
    if (!triple) return deliverSummary(scopeKey, proposalId, fallbackSummary, proposalCompanionId);

    const summaryJobKey = `lead-summary:${tracked.proposalId}`;
    try {
      const threadCtx = await mainThreadReader.resolveMainThreadContext(opts.threadId);
      if (!threadCtx.projectId) {
        bb.log.warn(`${log} summary-project-unresolved`);
        await deliverSummary(scopeKey, proposalId, fallbackSummary, proposalCompanionId);
        return;
      }
      const projectId = threadCtx.projectId;
      const latestBeforeSpawn = await copilotRepo.getState(scopeKey);
      if (disposed || latestBeforeSpawn.mode !== "lead") {
        bb.log.info(`${log} skip-summary-worker-mode mode=${latestBeforeSpawn.mode}`);
        await clearPendingSummaryFlag(scopeKey, proposalId);
        return;
      }
      const prompt = buildLeadSummaryPrompt({
        route: tracked.route,
        stage: tracked.stage,
        rawOutput: opts.lastAssistantText ?? "",
        error: opts.errorMessage ?? undefined,
        awaitingOwnerApproval: opts.awaitingOwnerApproval,
        locale,
      });

      trackSummaryJob(scopeKey, summaryJobKey);
      await workerRunner.spawn({
        jobKey: summaryJobKey,
        replaceExisting: true,
        projectId,
        environmentId: threadCtx.environmentId,
        lifecycleOwnerThreadId: opts.threadId,
        providerId: triple.providerId,
        model: triple.model,
        reasoningLevel: triple.reasoningLevel,
        title: `${LEAD_SUMMARY_WORKER_TITLE_PREFIX}${tracked.stage}`,
        pluginMetadata: {
          role: "profi-lead-summarizer",
          scopeKey: tracked.scopeKey,
          proposalId: tracked.proposalId,
        },
        prompt,
        timeoutMs: LEAD_SUMMARY_TIMEOUT_MS,
        onSuccess: async (rawSummary) => {
          const parsed = parseLeadSummaryOutput(rawSummary ?? "", {
            route: tracked.route,
            stage: tracked.stage,
            locale,
            error: opts.errorMessage ?? undefined,
            awaitingOwnerApproval: opts.awaitingOwnerApproval,
          });
          const formatted = formatLeadReturnSummary({
            route: tracked.route,
            stage: tracked.stage,
            done: parsed.done,
            unverified: parsed.unverified,
            decisionNeeded: parsed.decisionNeeded,
            locale,
          });
          await deliverSummary(scopeKey, proposalId, formatted, proposalCompanionId);
        },
        onError: () => deliverSummary(scopeKey, proposalId, fallbackSummary, proposalCompanionId),
        onFinally: () => untrackSummaryJob(scopeKey, summaryJobKey),
      });
    } catch {
      untrackSummaryJob(scopeKey, summaryJobKey);
      bb.log.warn(`${log} summary-worker-unavailable`);
      await deliverSummary(scopeKey, proposalId, fallbackSummary, proposalCompanionId);
    }
  };

  const onTrackedThreadActive = (threadId: string) => {
    for (const { pendingSend } of trackedRuns.get(threadId)?.values() ?? []) {
      if (pendingSend) pendingSend.activeFrom = pendingSend.events.length;
    }
  };

  const handleRunEvent = async (threadId: string, event: LeadRunEvent): Promise<boolean> => {
    // Capture buffered events synchronously, before a back-to-back active event or receipt.
    if (!trackedRuns.has(threadId)) {
      if (pendingSpawns.size && !("action" in event)) {
        // Capture before yielding. Unmatched threads must still reach Watch.
        for (const early of pendingSpawns) {
          if (!early.has(threadId)) early.set(threadId, event);
        }
        return false;
      }
      await trackingReady;
      // A completion can arrive during backoff, even on hosts without turn history.
      if (nextRestore && !trackedRuns.has(threadId)) await nextRestore;
    }
    const runs = trackedRuns.get(threadId);
    if (!runs) return false;
    // All Handoff observers of this event must see the same status snapshot.
    const sharedStatus = runs.size > 1 && "failed" in event
      ? aifChatGateway.getHandoffStatus(threadId)
      : undefined;
    const handled = await Promise.all([...runs.values()].map((run) =>
      handleTrackedEvent(threadId, run, event, sharedStatus),
    ));
    return handled.some(Boolean);
  };

  const handleTrackedEvent = async (
    threadId: string,
    tracked: TrackedLeadRun,
    event: LeadRunEvent,
    sharedStatus?: ReturnType<AifChatGateway["getHandoffStatus"]>,
  ) => {
    if (tracked.pendingSend) {
      tracked.pendingSend.events.push(event);
      return true;
    }
    try {
      return await applyRunEvent(threadId, tracked, event, sharedStatus);
    } catch {
      const prefix = "action" in event ? QUEUE_LOG : COMPLETION_LOG;
      const action =
        "action" in event
          ? event.action
          : "closed" in event
            ? event.closed
            : event.failed
              ? "failed"
              : "idle";
      bb.log.warn(`${prefix} event-failed thread=${threadId} proposalId=${tracked.proposalId} action=${action}`);
      return true;
    }
  };

  const persistQueuedDispatchWithRetry = async (
    threadId: string,
    tracked: TrackedLeadRun,
    queuedMessageId: string,
    retryMs = 100,
  ): Promise<void> => {
    if (disposed || !isTracked(threadId, tracked)) return;
    const log = `${QUEUE_LOG} thread=${threadId} proposalId=${tracked.proposalId} row=${queuedMessageId}`;
    try {
      let needsRetry = false;
      await copilotRepo.updateState(tracked.scopeKey, (state) => {
        const match = state.proposals?.find((p) => p.id === tracked.proposalId);
        if (!match) return null;
        if (
          match.status === "completed" ||
          match.status === "failed" ||
          match.status === "rejected"
        ) {
          return null;
        }
        if (match.status === "launching") {
          needsRetry = true;
          return null;
        }
        if (match.queuedMessageId !== queuedMessageId) return null;
        return {
          ...state,
          proposals: state.proposals?.map((p) =>
            p === match
              ? {
                  ...omitProposalFields(p, ["queuedMessageId"]),
                  dispatchedMessageId: queuedMessageId,
                  updatedAt: Date.now(),
                  ...(tracked.restoredTurn?.leftTurn ? { leftTurn: tracked.restoredTurn.leftTurn } : {}),
                }
              : p,
          ),
          ...(state.mode === "lead"
            ? { leadCycle: progressLeadStage(state.leadCycle, tracked.stage) }
            : {}),
        };
      });
      if (needsRetry && !disposed && isTracked(threadId, tracked)) {
        clearTimeout(tracked.dispatchRetryTimer);
        tracked.dispatchRetryTimer = setTimeout(() => {
          void persistQueuedDispatchWithRetry(
            threadId,
            tracked,
            queuedMessageId,
            Math.min(retryMs * 2, COMPLETION_MAX_RETRY_MS),
          );
        }, retryMs);
        tracked.dispatchRetryTimer.unref?.();
        return;
      }
      clearTimeout(tracked.dispatchRetryTimer);
      delete tracked.dispatchRetryTimer;
      bb.log.debug(`${log} dispatched`);
    } catch {
      if (disposed || !isTracked(threadId, tracked)) return;
      bb.log.warn(`${log} dispatch-persist-retry retryMs=${retryMs}`);
      clearTimeout(tracked.dispatchRetryTimer);
      tracked.dispatchRetryTimer = setTimeout(() => {
        void persistQueuedDispatchWithRetry(
          threadId,
          tracked,
          queuedMessageId,
          Math.min(retryMs * 2, COMPLETION_MAX_RETRY_MS),
        );
      }, retryMs);
      tracked.dispatchRetryTimer.unref?.();
    }
  };

  const settleSelfProposalWithRetry = async (
    threadId: string,
    tracked: TrackedLeadRun,
    opts: { failed: boolean; errorMessage?: string },
    retryMs = 100,
  ): Promise<void> => {
    if (disposed || !isTracked(threadId, tracked)) return;
    const status = opts.failed ? "failed" : "completed";
    const log = `${QUEUE_LOG} self-settle scope=${tracked.scopeKey} proposalId=${tracked.proposalId} status=${status}`;
    try {
      await copilotRepo.updateState(tracked.scopeKey, (state) => {
        if (disposed) return null;
        const match = state.proposals?.find((p) => p.id === tracked.proposalId);
        if (!match || (match.status !== "running" && match.status !== "launching")) return null;
        const terminal: CopilotProposal = {
          ...omitProposalFields(match, ["queuedMessageId"]),
          status,
          ...(opts.failed && opts.errorMessage ? { error: opts.errorMessage } : {}),
          updatedAt: Date.now(),
        };
        return {
          ...state,
          proposals: state.proposals?.map((p) => (p === match ? terminal : p)),
          ...(!opts.failed && state.mode === "lead"
            ? { leadCycle: progressLeadStage(state.leadCycle, tracked.stage) }
            : {}),
        };
      });
      stopTracking(threadId, tracked.proposalId);
      bb.log.info(`${log} settled`);
    } catch {
      if (disposed || !isTracked(threadId, tracked)) return;
      bb.log.warn(`${log} save-failed retryMs=${retryMs}`);
      clearTimeout(tracked.selfSettleRetryTimer);
      tracked.selfSettleRetryTimer = setTimeout(() => {
        void settleSelfProposalWithRetry(
          threadId,
          tracked,
          opts,
          Math.min(retryMs * 2, COMPLETION_MAX_RETRY_MS),
        );
      }, retryMs);
      tracked.selfSettleRetryTimer.unref?.();
    }
  };

  // Resolve missed dispatch, cancellation or completion before trusting a later idle.
  const reconcileTurn = async (
    threadId: string,
    tracked: TrackedLeadRun,
    event?: Extract<LeadRunEvent, { failed: boolean }>,
    retryMs = 100,
  ): Promise<void> => {
    const proposal = tracked.restoredTurn;
    if (!proposal || !isTracked(threadId, tracked) || tracked.completion || tracked.queueCancelled) return;
    const queued = tracked.queuedMessageId;
    const prefix = proposal.route === "new-thread"
      ? "[FIX:verify-new-thread-missed-completion-recovery] [copilot.lead]"
      : QUEUE_LOG;
    const log = `${prefix} restore thread=${threadId} proposalId=${tracked.proposalId} route=${proposal.route}`;
    try {
      const result = await recoverLeadTurn(bb, threadId, proposal, event?.failed === false);
      if (!isTracked(threadId, tracked) || tracked.queueCancelled || tracked.queuedMessageId !== queued) return;
      bb.log.debug(`${log} result=${result.kind}`);
      if (result.kind === "queued") return;
      if ((result.kind === "cancelled" || result.kind === "dispatched") && queued) {
        await applyRunEvent(threadId, tracked, { action: result.kind, id: queued });
      } else if (result.kind === "terminal") {
        await settleAndDeliverSummary(tracked, { threadId, ...result });
      } else if (result.kind === "active") {
        proposal.leftTurn = { afterSeq: proposal.leftTurn?.afterSeq ?? 0, messageSequence: result.sequence };
        if (queued) {
          delete proposal.queuedMessageId;
          await applyRunEvent(threadId, tracked, { action: "dispatched", id: queued });
        }
      } else if (result.kind === "empty" && !proposal.leftTurn && event) {
        // Legacy installations with neither a receipt nor event history can
        // only observe live transitions. Never substitute one for a known turn.
        await settleAndDeliverSummary(tracked, { threadId, ...event });
      }
    } catch {
      if (!isTracked(threadId, tracked)) return;
      bb.log.warn(`${log} history-unavailable retryMs=${retryMs}`);
      clearTimeout(tracked.recoveryTimer);
      tracked.recoveryTimer = setTimeout(() => {
        void reconcileTurn(threadId, tracked, event, Math.min(retryMs * 2, COMPLETION_MAX_RETRY_MS));
      }, retryMs);
      tracked.recoveryTimer.unref?.();
    }
  };

  const applyRunEvent = async (
    threadId: string,
    tracked: TrackedLeadRun,
    opts: LeadRunEvent,
    sharedStatus?: ReturnType<AifChatGateway["getHandoffStatus"]>,
  ): Promise<boolean> => {
    if (tracked.queueCancelled) return true;
    if ("closed" in opts) {
      delete tracked.queuedMessageId;
      if (reservedTargetThreads.get(threadId) === tracked.proposalId) {
        reservedTargetThreads.delete(threadId);
      }
      bb.log.warn(
        `[copilot.lead] target-thread-${opts.closed} thread=${threadId} proposalId=${tracked.proposalId}`,
      );
      const prefs = await getPrefs().catch(() => null);
      const locale = prefs ? resolveLocale(prefs, "") : "en";
      const errorMessage =
        opts.closed === "archived"
          ? locale === "ru"
            ? "Целевой чат был архивирован до завершения задачи."
            : "Target thread was archived before the task finished."
          : locale === "ru"
            ? "Целевой чат был удалён до завершения задачи."
            : "Target thread was deleted before the task finished.";
      if (tracked.route === "self") {
        await settleSelfProposalWithRetry(threadId, tracked, { failed: true, errorMessage });
        return true;
      }
      await settleAndDeliverSummary(tracked, {
        threadId,
        failed: true,
        errorMessage,
      });
      return true;
    }
    if ("action" in opts) {
      if (!tracked.queuedMessageId || opts.id !== tracked.queuedMessageId) return false;
      const log = `${QUEUE_LOG} thread=${threadId} proposalId=${tracked.proposalId} row=${opts.id}`;
      if (opts.action === "cancelled") {
        // Never arm this turn: an idle for the previous message can race the locale read.
        tracked.queueCancelled = true;
        bb.log.warn(`${log} cancelled`);
        const prefs = await getPrefs().catch(() => null);
        const locale = prefs ? resolveLocale(prefs, "") : "en";
        const cancelMsg =
          locale === "ru"
            ? "Отправку сообщения из очереди отменили."
            : "Queued message was cancelled.";
        if (tracked.route === "self") {
          await settleSelfProposalWithRetry(threadId, tracked, {
            failed: true,
            errorMessage: cancelMsg,
          });
          return true;
        }
        await settleAndDeliverSummary(tracked, {
          threadId,
          failed: true,
          errorMessage: cancelMsg,
        });
        return true;
      }

      // A live dispatch for this exact row also establishes a fresh boundary.
      if (tracked.restoredTurn?.queuedMessageId === opts.id) delete tracked.restoredTurn;
      // Arm synchronously: the new turn can finish while the persistence write is in flight.
      delete tracked.queuedMessageId;
      if (tracked.route === "self") {
        await settleSelfProposalWithRetry(threadId, tracked, { failed: false });
        return true;
      }
      // A dispatch can also precede a delayed retry of the initial launch write.
      tracked.dispatchedMessageId = opts.id;
      await persistQueuedDispatchWithRetry(threadId, tracked, opts.id);
      return true;
    }
    if (tracked.restoredTurn) {
      await reconcileTurn(threadId, tracked, opts);
      return true;
    }
    if (tracked.route === "self") {
      return false;
    }
    if (tracked.queuedMessageId) {
      bb.log.debug(`${QUEUE_LOG} ignored-before-dispatch thread=${threadId} proposalId=${tracked.proposalId}`);
      return true;
    }

    // A failed thread turn can be retried by Handoff. Only the task status settles the launch.
    if (tracked.route === "handoff") {
      const event = opts.failed ? "failed" : "idle";
      const statusRes = await (sharedStatus ?? aifChatGateway.getHandoffStatus(threadId));
      if (!isTracked(threadId, tracked)) return true;
      await applyHandoffStatus(tracked, threadId, statusRes, {
        source: `thread.${event}`,
        fallbackAssistantText: opts.lastAssistantText,
      });
      return true;
    }

    await settleAndDeliverSummary(tracked, {
      threadId,
      failed: opts.failed,
      lastAssistantText: opts.lastAssistantText,
      errorMessage: opts.errorMessage,
    });
    return true;
  };

  const onTrackedThreadIdle = async (
    threadId: string,
    lastAssistantText: string | null,
  ): Promise<boolean> => {
    return handleRunEvent(threadId, {
      failed: false,
      lastAssistantText,
    });
  };

  const onTrackedThreadFailed = async (
    threadId: string,
    errorMessage?: string | null,
  ): Promise<boolean> => {
    return handleRunEvent(threadId, {
      failed: true,
      errorMessage: errorMessage ?? "Run failed",
    });
  };

  const onTrackedThreadClosed = async (
    threadId: string,
    reason: "archived" | "deleted",
  ): Promise<boolean> => {
    return handleRunEvent(threadId, { closed: reason });
  };

  const isBlockingProposal = (proposal: CopilotProposal): boolean =>
    proposal.status === "launching" ||
    proposal.status === "running" ||
    proposal.status === "awaiting_decision" ||
    Boolean(proposal.summaryPending);

  const toBlockingRunSummary = (
    proposal: CopilotProposal,
    fallbackStatus?: string,
  ): LeadBlockingRunSummary => {
    const title = proposal.planTitle?.trim() || proposal.reason?.trim() || undefined;
    return {
      proposalId: proposal.id,
      scopeKey: proposal.scopeKey,
      ...(proposal.mainThreadId ? { mainThreadId: proposal.mainThreadId } : {}),
      stage: proposal.stage,
      route: proposal.route,
      status: fallbackStatus ?? proposal.status,
      ...(title ? { title } : {}),
      ...(proposal.handoffTaskId ? { handoffTaskId: proposal.handoffTaskId } : {}),
    };
  };

  const listBlockingRuns: LeadOrchestratorService["listBlockingRuns"] = async (scopeKey) => {
    await trackingReady;
    const state = await copilotRepo.getState(scopeKey);
    const byProposalId = new Map<string, LeadBlockingRunSummary>();

    for (const proposal of state.proposals ?? []) {
      if (isBlockingProposal(proposal)) {
        byProposalId.set(proposal.id, toBlockingRunSummary(proposal));
      }
    }

    for (const runs of trackedRuns.values()) {
      for (const run of runs.values()) {
        if (run.scopeKey !== scopeKey || byProposalId.has(run.proposalId)) continue;
        const matched = state.proposals?.find((p) => p.id === run.proposalId);
        if (matched) {
          byProposalId.set(run.proposalId, toBlockingRunSummary(matched));
        } else {
          const mainThreadId = resolveMainThreadId(scopeKey);
          byProposalId.set(run.proposalId, {
            proposalId: run.proposalId,
            scopeKey,
            ...(mainThreadId ? { mainThreadId } : {}),
            stage: run.stage,
            route: run.route,
            status: "running",
            ...(run.handoffTaskId ? { handoffTaskId: run.handoffTaskId } : {}),
          });
        }
      }
    }

    for (const item of recoveredSummaries) {
      if (item.scopeKey !== scopeKey || byProposalId.has(item.proposalId)) continue;
      const matched = state.proposals?.find((p) => p.id === item.proposalId);
      if (matched) {
        byProposalId.set(item.proposalId, toBlockingRunSummary(matched));
      }
    }

    return [...byProposalId.values()];
  };

  const stopRunsForScope: LeadOrchestratorService["stopRunsForScope"] = async (scopeKey) => {
    await trackingReady;
    bumpScopeModeEpoch(scopeKey);

    const jobs = activeSummaryJobsByScope.get(scopeKey);
    if (jobs && jobs.size > 0) {
      for (const jobKey of [...jobs]) {
        workerRunner.cancelByKey(jobKey, "companion-rebind");
        untrackSummaryJob(scopeKey, jobKey);
      }
    }
    for (let i = recoveredSummaries.length - 1; i >= 0; i -= 1) {
      if (recoveredSummaries[i]?.scopeKey === scopeKey) {
        suppressedProposals.add(recoveredSummaries[i]!.proposalId);
        recoveredSummaries.splice(i, 1);
      }
    }

    const stoppedIds = new Set<string>();
    const handoffTargetsToRetire = new Set<string>();

    for (const [threadId, runs] of [...trackedRuns.entries()]) {
      for (const [proposalId, run] of [...runs.entries()]) {
        if (run.scopeKey !== scopeKey) continue;
        suppressedProposals.add(proposalId);
        stoppedIds.add(proposalId);
        stopTracking(threadId, proposalId);
        if (run.route === "handoff") {
          handoffTargetsToRetire.add(threadId);
        }
      }
    }

    for (const [targetThreadId, propId] of [...reservedTargetThreads.entries()]) {
      if (stoppedIds.has(propId)) {
        reservedTargetThreads.delete(targetThreadId);
      }
    }

    await copilotRepo
      .updateState(scopeKey, (latest) => {
        if (!latest.proposals?.length) return null;
        let changed = false;
        const nextProposals = latest.proposals.map((p) => {
          if (!isBlockingProposal(p) && !stoppedIds.has(p.id)) return p;
          changed = true;
          suppressedProposals.add(p.id);
          stoppedIds.add(p.id);
          if (p.route === "handoff" && p.targetThreadId) {
            handoffTargetsToRetire.add(p.targetThreadId);
          }
          return {
            ...omitProposalFields(p, [
              "pauseReason",
              "activePauseKey",
              "lastPauseNoticeKey",
              "summaryPending",
              "error",
              "leftTurn",
              "queuedMessageId",
            ]),
            status: "rejected" as const,
            updatedAt: Date.now(),
          };
        });
        if (!changed) return null;
        return { ...latest, proposals: nextProposals };
      })
      .catch(() => undefined);

    for (const [targetThreadId, propId] of [...reservedTargetThreads.entries()]) {
      if (stoppedIds.has(propId)) {
        reservedTargetThreads.delete(targetThreadId);
      }
    }

    for (const targetThreadId of handoffTargetsToRetire) {
      await retireHandoffTarget(targetThreadId);
    }

    const stoppedCount = stoppedIds.size;
    bb.log.info(
      `[copilot.lead] stopped-runs-for-rebind scope=${scopeKey} count=${stoppedCount}`,
    );
    return stoppedCount;
  };

  return {
    trackingReady,
    deliverRecoveredSummaries,
    proposeLaunch,
    confirmProposal,
    rejectProposal,
    setLeadStage,
    getProposalStatus,
    onQueuedMessage: (threadId, id, action) => handleRunEvent(threadId, { id, action }),
    onTrackedThreadActive,
    onTrackedThreadIdle,
    onTrackedThreadFailed,
    onTrackedThreadClosed,
    cancelForScope,
    listBlockingRuns,
    stopRunsForScope,
    getStateWithAvailability,
  };
}
