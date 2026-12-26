import { randomUUID } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { ProfiCardPayload, ProfiPrefs } from "../../../../types.ts";
import type { BackgroundWorkerRunner } from "../../../background-workers/index.ts";
import type { CompanionRepository, MainThreadReader } from "../../../companion/index.ts";
import { buildLeadSummaryPrompt } from "../../models/lead-prompts.ts";
import {
  LEAD_STAGES,
  advanceLeadStage,
  canConfirmProposal,
  completeLeadStage,
  createDefaultLeadCycleState,
  formatLeadReturnSummary,
  mapHandoffStatusToLeadStage,
  parseLeadSummaryOutput,
  validateRelativePlanPath,
} from "../../models/lead-state.ts";
import { resolveObserverModelTriple } from "../../models/mode-state.ts";
import type {
  CopilotProposal,
  CopilotRoute,
  CopilotState,
  LeadStage,
} from "../../models/types.ts";
import type { AifChatGateway } from "../repositories/aif-chat-gateway.ts";
import type { CopilotRepository } from "../repositories/copilot-repository.ts";

const VALID_ROUTES = new Set<CopilotRoute>(["self", "left-thread", "new-thread", "handoff"]);
const VALID_STAGES = new Set<LeadStage>(LEAD_STAGES);
const LEAD_SUMMARY_TIMEOUT_MS = 25_000;
export const LEAD_SUMMARY_WORKER_TITLE_PREFIX = "📋 Итог · ";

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
  proposeLaunch(input: ProposeLaunchInput): Promise<ProposeLaunchResult>;
  confirmProposal(input: {
    scopeKey: string;
    proposalId: string;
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
  onTrackedThreadIdle(threadId: string, lastAssistantText: string | null): Promise<boolean>;
  onTrackedThreadFailed(threadId: string, errorMessage?: string | null): Promise<boolean>;
  getStateWithAvailability(scopeKey: string): Promise<CopilotState>;
}

interface TrackedLeadRun {
  scopeKey: string;
  proposalId: string;
  route: CopilotRoute;
  stage: LeadStage;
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
}): string {
  const parsed = parseLeadSummaryOutput("", {
    route: opts.route,
    stage: opts.stage,
    locale: opts.locale,
    error: opts.error ?? undefined,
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

  const confirmingKeys = new Set<string>();
  const trackedRuns = new Map<string, TrackedLeadRun>();

  const enrichState = (state: CopilotState, aifChatAvailable: boolean): CopilotState => ({
    ...state,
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
    const proposalId = `prop_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const cardId = `c_${randomUUID().replace(/-/g, "").slice(0, 12)}`;

    const proposal: CopilotProposal = {
      id: proposalId,
      scopeKey,
      ...(mainThreadId ? { mainThreadId } : {}),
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
      subtitle: reason,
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

  const confirmProposal = async ({
    scopeKey,
    proposalId,
  }: {
    scopeKey: string;
    proposalId: string;
  }): Promise<ConfirmProposalResult> => {
    const mutexKey = `${scopeKey}:${proposalId}`;

    if (confirmingKeys.has(mutexKey)) {
      bb.log.info(
        `[copilot.lead] confirm-dedup-ignored scope=${scopeKey} proposalId=${proposalId} reason=in-flight`,
      );
      const { state, proposal } = await copilotRepo.getProposal(scopeKey, proposalId);
      return {
        ok: true,
        alreadyLaunched: true,
        proposal: proposal ?? undefined,
        state: enrichState(state, aifChatGateway.getCachedAvailability()),
      };
    }

    confirmingKeys.add(mutexKey);
    try {
      const { state, proposal } = await copilotRepo.getProposal(scopeKey, proposalId);
      const check = canConfirmProposal(proposal ?? undefined);

      if (!check.ok) {
        if (
          proposal &&
          (proposal.status === "launching" ||
            proposal.status === "running" ||
            proposal.status === "completed")
        ) {
          bb.log.info(
            `[copilot.lead] confirm-dedup-ignored scope=${scopeKey} proposalId=${proposalId} status=${proposal.status}`,
          );
          return {
            ok: true,
            alreadyLaunched: true,
            proposal,
            state: enrichState(state, aifChatGateway.getCachedAvailability()),
          };
        }

        const errorMsg =
          check.code === "not-found"
            ? "Proposal not found"
            : check.code === "already-rejected"
              ? "Proposal was already rejected"
              : proposal?.error || `Proposal cannot be confirmed (${proposal?.status ?? check.code})`;

        return {
          ok: false,
          proposal: proposal ?? undefined,
          state: enrichState(state, aifChatGateway.getCachedAvailability()),
          error: errorMsg,
        };
      }

      const activeProposal = proposal!;
      const launchingProposal: CopilotProposal = {
        ...activeProposal,
        status: "launching",
        updatedAt: Date.now(),
      };
      await copilotRepo.upsertProposal(scopeKey, launchingProposal);

      const mainThreadId = resolveMainThreadId(scopeKey, activeProposal.mainThreadId);

      try {
        if (activeProposal.route === "self") {
          const completedProposal: CopilotProposal = {
            ...launchingProposal,
            status: "completed",
            updatedAt: Date.now(),
          };
          let updatedState = await copilotRepo.upsertProposal(scopeKey, completedProposal);
          updatedState = await copilotRepo.setLeadCycle(
            scopeKey,
            advanceLeadStage(updatedState.leadCycle, activeProposal.stage),
          );

          const companionThreadId = await companionRepo.getCompanionId(scopeKey);
          if (companionThreadId) {
            const prefs = await getPrefs();
            const locale = resolveLocale(prefs, activeProposal.reason);
            const notice =
              locale === "ru"
                ? `Владелец подтвердил шаг «${activeProposal.stage}» (ответить напрямую в этом чате). Продолжай.`
                : `Owner confirmed the "${activeProposal.stage}" step (answer directly in this chat). Please proceed.`;
            await bb.sdk.threads
              .send({
                threadId: companionThreadId,
                input: [{ type: "text", text: notice, mentions: [] }],
                mode: "auto",
              })
              .catch(() => undefined);
          }

          return {
            ok: true,
            proposal: completedProposal,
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

          await bb.sdk.threads.send({
            threadId: mainThreadId,
            input: [{ type: "text", text: activeProposal.prompt, mentions: [] }],
            mode: "auto",
          });

          const runningProposal: CopilotProposal = {
            ...launchingProposal,
            status: "running",
            targetThreadId: mainThreadId,
            updatedAt: Date.now(),
          };
          let updatedState = await copilotRepo.upsertProposal(scopeKey, runningProposal);
          updatedState = await copilotRepo.setLeadCycle(
            scopeKey,
            advanceLeadStage(updatedState.leadCycle, activeProposal.stage),
          );
          trackedRuns.set(mainThreadId, {
            scopeKey,
            proposalId: activeProposal.id,
            route: "left-thread",
            stage: activeProposal.stage,
          });

          return {
            ok: true,
            proposal: runningProposal,
            state: enrichState(updatedState, aifChatGateway.getCachedAvailability()),
          };
        }

        if (activeProposal.route === "new-thread") {
          if (!activeProposal.prompt?.trim()) {
            throw new Error("Proposal prompt is empty.");
          }
          const parentCtx = mainThreadId
            ? await mainThreadReader.resolveMainThreadContext(mainThreadId)
            : { projectId: null, sectionId: null, environmentId: null };
          const projectId =
            parentCtx.projectId ?? (await mainThreadReader.resolveFallbackProjectId(null));
          const environment = parentCtx.environmentId
            ? ({ type: "reuse", environmentId: parentCtx.environmentId } as const)
            : ({ type: "project-default" } as const);

          const spawned = await bb.sdk.threads.spawn({
            projectId,
            environment,
            prompt: activeProposal.prompt,
            title: `Lead · ${activeProposal.stage}`,
          });

          const runningProposal: CopilotProposal = {
            ...launchingProposal,
            status: "running",
            targetThreadId: spawned.id,
            updatedAt: Date.now(),
          };
          let updatedState = await copilotRepo.upsertProposal(scopeKey, runningProposal);
          updatedState = await copilotRepo.setLeadCycle(
            scopeKey,
            advanceLeadStage(updatedState.leadCycle, activeProposal.stage),
          );
          trackedRuns.set(spawned.id, {
            scopeKey,
            proposalId: activeProposal.id,
            route: "new-thread",
            stage: activeProposal.stage,
          });

          return {
            ok: true,
            proposal: runningProposal,
            state: enrichState(updatedState, aifChatGateway.getCachedAvailability()),
          };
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
            proposal: failedProposal,
            state: enrichState(updatedState, false),
            error: "aif-chat-unavailable",
          };
        }

        const pathCheck = validateRelativePlanPath(activeProposal.planPath ?? "");
        if (!pathCheck.ok) {
          throw new Error(`Invalid planPath (${pathCheck.code}).`);
        }
        if (!mainThreadId) {
          throw new Error("No linked thread available for aif-chat handoff.");
        }

        const launchRes = await aifChatGateway.launchPlan({
          threadId: mainThreadId,
          planPath: pathCheck.planPath,
          planTitle: activeProposal.planTitle,
        });

        const runningProposal: CopilotProposal = {
          ...launchingProposal,
          status: "running",
          targetThreadId: launchRes.threadId,
          handoffTaskId: launchRes.taskId,
          updatedAt: Date.now(),
        };
        let updatedState = await copilotRepo.upsertProposal(scopeKey, runningProposal);
        updatedState = await copilotRepo.setLeadCycle(
          scopeKey,
          advanceLeadStage(updatedState.leadCycle, activeProposal.stage),
        );
        trackedRuns.set(launchRes.threadId, {
          scopeKey,
          proposalId: activeProposal.id,
          route: "handoff",
          stage: activeProposal.stage,
        });

        return {
          ok: true,
          proposal: runningProposal,
          state: enrichState(updatedState, true),
        };
      } catch (err) {
        const errMsg = formatErrorMessage(err);
        bb.log.warn(
          `[copilot.lead] confirm-failed scope=${scopeKey} proposalId=${proposalId} route=${activeProposal.route} error=${errMsg}`,
        );
        const failedProposal: CopilotProposal = {
          ...launchingProposal,
          status: "failed",
          error: errMsg,
          updatedAt: Date.now(),
        };
        const updatedState = await copilotRepo.upsertProposal(scopeKey, failedProposal);
        return {
          ok: false,
          proposal: failedProposal,
          state: enrichState(updatedState, aifChatGateway.getCachedAvailability()),
          error: errMsg,
        };
      }
    } finally {
      confirmingKeys.delete(mutexKey);
    }
  };

  const rejectProposal = async ({
    scopeKey,
    proposalId,
  }: {
    scopeKey: string;
    proposalId: string;
  }): Promise<RejectProposalResult> => {
    const { state, proposal } = await copilotRepo.getProposal(scopeKey, proposalId);
    const available = aifChatGateway.getCachedAvailability();
    if (!proposal) {
      return {
        ok: false,
        state: enrichState(state, available),
        error: "Proposal not found",
      };
    }
    if (proposal.status !== "pending") {
      return {
        ok: false,
        proposal,
        state: enrichState(state, available),
        error: `Proposal is already ${proposal.status}`,
      };
    }

    const rejectedProposal: CopilotProposal = {
      ...proposal,
      status: "rejected",
      updatedAt: Date.now(),
    };
    const updatedState = await copilotRepo.upsertProposal(scopeKey, rejectedProposal);
    return {
      ok: true,
      proposal: rejectedProposal,
      state: enrichState(updatedState, available),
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

  const getProposalStatus = async ({
    scopeKey,
    proposalId,
  }: {
    scopeKey: string;
    proposalId: string;
  }): Promise<ProposalStatusResult> => {
    let { state, proposal } = await copilotRepo.getProposal(scopeKey, proposalId);
    const aifChatAvailable = await aifChatGateway.isAvailable();

    if (
      proposal &&
      proposal.route === "handoff" &&
      proposal.status === "running" &&
      proposal.targetThreadId
    ) {
      const statusRes = await aifChatGateway.getHandoffStatus(proposal.targetThreadId);
      if (statusRes?.status) {
        if (isTerminalDoneStatus(statusRes.status)) {
          trackedRuns.delete(proposal.targetThreadId);
          const completed: CopilotProposal = {
            ...proposal,
            status: "completed",
            ...(statusRes.summary ? { summary: statusRes.summary } : {}),
            updatedAt: Date.now(),
          };
          state = await copilotRepo.upsertProposal(scopeKey, completed);
          state = await copilotRepo.setLeadCycle(
            scopeKey,
            completeLeadStage(state.leadCycle, proposal.stage),
          );
          proposal = completed;
        } else if (isTerminalFailedStatus(statusRes.status)) {
          trackedRuns.delete(proposal.targetThreadId);
          const failed: CopilotProposal = {
            ...proposal,
            status: "failed",
            error: statusRes.summary || statusRes.status,
            updatedAt: Date.now(),
          };
          state = await copilotRepo.upsertProposal(scopeKey, failed);
          proposal = failed;
        } else {
          const mappedStage = mapHandoffStatusToLeadStage(statusRes.status);
          if (mappedStage && state.leadCycle?.currentStage !== mappedStage) {
            state = await copilotRepo.setLeadCycle(
              scopeKey,
              advanceLeadStage(state.leadCycle, mappedStage),
            );
          }
        }
      }
    }

    return {
      proposal,
      state: enrichState(state, aifChatAvailable),
    };
  };

  const finalizeTrackedRun = async (
    tracked: TrackedLeadRun,
    opts: {
      failed: boolean;
      summary: string;
      errorMessage?: string | null;
    },
  ): Promise<void> => {
    const { state, proposal } = await copilotRepo.getProposal(tracked.scopeKey, tracked.proposalId);
    const finalStatus = opts.failed ? "failed" : "completed";

    if (proposal) {
      const updatedProposal: CopilotProposal = {
        ...proposal,
        status: finalStatus,
        summary: opts.summary,
        ...(opts.failed && opts.errorMessage ? { error: opts.errorMessage } : {}),
        updatedAt: Date.now(),
      };
      await copilotRepo.upsertProposal(tracked.scopeKey, updatedProposal);
    }

    if (!opts.failed) {
      await copilotRepo.setLeadCycle(
        tracked.scopeKey,
        completeLeadStage(state.leadCycle, tracked.stage),
      );
    }

    bb.log.info(
      `[copilot.lead] run-completed scope=${tracked.scopeKey} proposalId=${tracked.proposalId} route=${tracked.route} status=${finalStatus}`,
    );

    const companionThreadId = await companionRepo.getCompanionId(tracked.scopeKey);
    if (companionThreadId) {
      try {
        await bb.sdk.threads.send({
          threadId: companionThreadId,
          input: [{ type: "text", text: opts.summary, mentions: [] }],
          mode: "auto",
        });
        bb.log.info(
          `[copilot.lead] summary-delivered scope=${tracked.scopeKey} proposalId=${tracked.proposalId} companionThreadId=${companionThreadId}`,
        );
      } catch (err) {
        bb.log.warn(
          `[copilot.lead] summary-delivery-failed scope=${tracked.scopeKey} proposalId=${tracked.proposalId} error=${formatErrorMessage(err)}`,
        );
      }
    }
  };

  const handleTrackedCompletion = async (
    threadId: string,
    opts: {
      failed: boolean;
      lastAssistantText?: string | null;
      errorMessage?: string | null;
    },
  ): Promise<boolean> => {
    const tracked = trackedRuns.get(threadId);
    if (!tracked) return false;
    trackedRuns.delete(threadId);

    const [prefs, { proposal }] = await Promise.all([
      getPrefs(),
      copilotRepo.getProposal(tracked.scopeKey, tracked.proposalId),
    ]);
    const locale = resolveLocale(
      prefs,
      `${proposal?.reason ?? ""}\n${opts.lastAssistantText ?? ""}\n${opts.errorMessage ?? ""}`,
    );
    const fallbackSummary = buildFallbackReturnSummary({
      route: tracked.route,
      stage: tracked.stage,
      locale,
      lastAssistantText: opts.lastAssistantText,
      error: opts.errorMessage,
    });

    const triple = resolveObserverModelTriple(prefs);
    if (!triple) {
      await finalizeTrackedRun(tracked, {
        failed: opts.failed,
        summary: fallbackSummary,
        errorMessage: opts.errorMessage,
      });
      return true;
    }

    try {
      const threadCtx = await mainThreadReader.resolveMainThreadContext(threadId);
      const projectId =
        threadCtx.projectId ?? (await mainThreadReader.resolveFallbackProjectId(null));
      const prompt = buildLeadSummaryPrompt({
        route: tracked.route,
        stage: tracked.stage,
        rawOutput: opts.lastAssistantText ?? "",
        error: opts.errorMessage ?? undefined,
        locale,
      });

      await workerRunner.spawn({
        jobKey: `lead-summary:${tracked.proposalId}`,
        replaceExisting: true,
        projectId,
        environmentId: threadCtx.environmentId,
        lifecycleOwnerThreadId: threadId,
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
          });
          const formatted = formatLeadReturnSummary({
            route: tracked.route,
            stage: tracked.stage,
            done: parsed.done,
            unverified: parsed.unverified,
            decisionNeeded: parsed.decisionNeeded,
            locale,
          });
          await finalizeTrackedRun(tracked, {
            failed: opts.failed,
            summary: formatted,
            errorMessage: opts.errorMessage,
          });
        },
        onError: async () => {
          await finalizeTrackedRun(tracked, {
            failed: opts.failed,
            summary: fallbackSummary,
            errorMessage: opts.errorMessage,
          });
        },
      });
    } catch {
      await finalizeTrackedRun(tracked, {
        failed: opts.failed,
        summary: fallbackSummary,
        errorMessage: opts.errorMessage,
      });
    }

    return true;
  };

  const onTrackedThreadIdle = async (
    threadId: string,
    lastAssistantText: string | null,
  ): Promise<boolean> => {
    return handleTrackedCompletion(threadId, {
      failed: false,
      lastAssistantText,
    });
  };

  const onTrackedThreadFailed = async (
    threadId: string,
    errorMessage?: string | null,
  ): Promise<boolean> => {
    return handleTrackedCompletion(threadId, {
      failed: true,
      errorMessage: errorMessage ?? "Run failed",
    });
  };

  return {
    proposeLaunch,
    confirmProposal,
    rejectProposal,
    setLeadStage,
    getProposalStatus,
    onTrackedThreadIdle,
    onTrackedThreadFailed,
    getStateWithAvailability,
  };
}
