import { createHash, randomUUID } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { ExtractedMessage } from "../../../../event-parser.ts";
import type { ProfiPrefs } from "../../../../types.ts";
import type { BackgroundWorkerRunner } from "../../../background-workers/index.ts";
import {
  BRIEF_SCOUT_TITLE_PREFIX,
  GLOSSARY_WORKER_TITLE_PREFIX,
  RUBRIC_SCOUT_TITLE_PREFIX,
  WATCH_WORKER_TITLE_PREFIX,
  isProfiThreadRow,
  type MainThreadReader,
} from "../../../companion/index.ts";
import {
  buildHintFingerprint,
  isRepeatedHint,
  isWatchParseErrorReason,
  normalizeCopilotState,
  parseWatchWorkerOutput,
  resolveObserverModelTriple,
} from "../../models/mode-state.ts";
import type { CopilotHint, CopilotState, WatchDraftCheckOutcome } from "../../models/types.ts";
import { buildWatchDraftCheckPrompt, buildWatchIdlePrompt } from "../../models/watch-prompts.ts";
import type { CopilotRepository } from "../repositories/copilot-repository.ts";

export const WATCH_JOB_KEY_PREFIX = "copilot-watch:";
export { WATCH_WORKER_TITLE_PREFIX };
const WATCH_WORKER_TIMEOUT_MS = 30_000;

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
  workerRunner: BackgroundWorkerRunner;
  mainThreadReader: MainThreadReader;
  getPrefs: () => Promise<ProfiPrefs>;
}

export interface WatchObserverService {
  captureScopeEpoch(threadId: string): number;
  onLeftThreadIdle(
    payload: { thread?: unknown; lastAssistantText?: string | null },
    expectedEpoch?: number,
  ): Promise<void>;
  onLeftThreadActivity(threadId: string): Promise<void>;
  cancelForScope(scopeKey: string, reason?: string): Promise<void>;
  checkDraft(input: WatchDraftCheckInput): Promise<WatchDraftCheckResult>;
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
  if (isProfiThreadRow(thread)) return "profi-thread-row";

  const title = typeof thread.title === "string" ? thread.title : "";
  if (
    title.startsWith(GLOSSARY_WORKER_TITLE_PREFIX) ||
    title.startsWith(BRIEF_SCOUT_TITLE_PREFIX) ||
    title.startsWith(RUBRIC_SCOUT_TITLE_PREFIX) ||
    title.startsWith(WATCH_WORKER_TITLE_PREFIX)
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
  agentReply: string;
  replyEventId?: string;
}

function findLatestTurn(messages: readonly ExtractedMessage[]): WatchTurn | null {
  let assistantIdx = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === "assistant" && messages[i]?.text.trim()) {
      assistantIdx = i;
      break;
    }
  }
  if (assistantIdx < 0) return null;

  let ownerMessage = "";
  for (let i = assistantIdx - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m && (m.role === "user" || m.role === "agent_initiator") && m.text.trim()) {
      ownerMessage = m.text.trim();
      break;
    }
  }

  const reply = messages[assistantIdx]!;
  return { ownerMessage, agentReply: reply.text.trim(), replyEventId: reply.replyEventId };
}

function computeTurnKey(turn: WatchTurn): string {
  // Anchor to the completed reply, not the size or position of the rolling context window.
  // Older events without identifiers can only be distinguished by the full request/reply pair.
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

export function createWatchObserverService(deps: WatchObserverServiceDeps): WatchObserverService {
  const { bb, copilotRepo, workerRunner, mainThreadReader, getPrefs } = deps;
  const pendingDraftResolvers = new Map<string, (error: string, state?: CopilotState) => void>();
  const scopeEpochs = new Map<string, number>();
  const draftEpochs = new Map<string, number>();
  const idleQueues = new Map<string, Promise<void>>();

  const getScopeEpoch = (scopeKey: string): number => scopeEpochs.get(scopeKey) ?? 0;

  const getDraftEpoch = (scopeKey: string): number => draftEpochs.get(scopeKey) ?? 0;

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

  const supersedePendingDraftForIdle = (
    scopeKey: string,
    state: CopilotState,
    turnKey: string,
  ): void => {
    bumpDraftEpoch(scopeKey, "idle-supersede");
    const resolver = pendingDraftResolvers.get(scopeKey);
    if (!resolver) return;
    pendingDraftResolvers.delete(scopeKey);
    bb.log.debug(
      `[FIX:verify-watch-draft-idle-overlap] [copilot.watch] supersede-draft-for-idle scope=${scopeKey} turnKey=${turnKey}`,
    );
    resolver("superseded", state);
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

  const cancelForScope = async (scopeKey: string, reason = "mode-changed"): Promise<void> => {
    bumpScopeEpoch(scopeKey, reason);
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
    expectedEpoch?: number,
  ): Promise<void> => {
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
    const startEpoch = expectedEpoch !== undefined ? expectedEpoch : getScopeEpoch(scopeKey);
    const isStale = (): boolean => getScopeEpoch(scopeKey) !== startEpoch;

    await enqueueIdleForScope(scopeKey, async () => {
      if (isStale()) {
        bb.log.debug(
          `[FIX:verify-watch-invalidation] [copilot.watch] skip-stale-idle scope=${scopeKey} stage=pre-read startEpoch=${startEpoch} currentEpoch=${getScopeEpoch(scopeKey)}`,
        );
        return;
      }

      const state = await copilotRepo.getState(scopeKey);
      if (isStale()) {
        bb.log.debug(
          `[FIX:verify-watch-invalidation] [copilot.watch] skip-stale-idle scope=${scopeKey} stage=after-get-state`,
        );
        return;
      }
      if (state.mode !== "watch") {
        bb.log.debug(`[copilot.watch] skip-off scope=${scopeKey} mode=${state.mode}`);
        return;
      }

      const mainCtx = await mainThreadReader.readMainThreadContext(threadId, 6);
      if (isStale()) {
        bb.log.debug(
          `[FIX:verify-watch-invalidation] [copilot.watch] skip-stale-idle scope=${scopeKey} stage=after-read-context`,
        );
        return;
      }

      const latestTurn = findLatestTurn(mainCtx.messages);
      if (!latestTurn) {
        return;
      }

      const turnKey = computeTurnKey(latestTurn);
      bb.log.debug(
        `[FIX:verify-watch-turn-cursor] [copilot.watch] cursor scope=${scopeKey} source=${latestTurn.replyEventId ? "event" : "text"} turnKey=${turnKey}`,
      );
      if (state.lastCheckedTurnKey === turnKey) {
        bb.log.debug(
          `[FIX:verify-watch-idempotency] [copilot.watch] skip-duplicate-turn scope=${scopeKey} turnKey=${turnKey}`,
        );
        return;
      }

      const prefs = await getPrefs();
      if (isStale()) {
        bb.log.debug(
          `[FIX:verify-watch-invalidation] [copilot.watch] skip-stale-idle scope=${scopeKey} stage=after-get-prefs`,
        );
        return;
      }

      const triple = resolveObserverModelTriple(prefs);
      if (!triple) {
        bb.log.debug(`[copilot.watch] no-fast-model scope=${scopeKey}`);
        return;
      }

      const threadProjectId =
        typeof thread.projectId === "string" && thread.projectId.trim() ? thread.projectId : null;
      const threadEnvId =
        typeof thread.environmentId === "string" && thread.environmentId.trim()
          ? thread.environmentId
          : null;
      const resolvedCtx =
        threadProjectId
          ? { projectId: threadProjectId, environmentId: threadEnvId }
          : await mainThreadReader.resolveMainThreadContext(threadId);
      if (!resolvedCtx.projectId) {
        bb.log.warn(
          `[copilot.watch] skip-unresolved-project scope=${scopeKey} thread=${threadId}`,
        );
        return;
      }
      const projectId = resolvedCtx.projectId;
      const environmentId = resolvedCtx.environmentId ?? threadEnvId;

      if (isStale()) {
        bb.log.debug(
          `[FIX:verify-watch-invalidation] [copilot.watch] skip-stale-idle scope=${scopeKey} stage=after-resolve-context`,
        );
        return;
      }

      let skipReason: string | null = null;
      const claimed = await copilotRepo.updateState(scopeKey, (latest) => {
        if (isStale()) {
          skipReason = "stale-epoch";
          return null;
        }
        if (latest.mode !== "watch") {
          skipReason = `mode-${latest.mode}`;
          return null;
        }
        if (latest.lastCheckedTurnKey === turnKey) {
          skipReason = "duplicate-turn";
          return null;
        }
        return {
          ...latest,
          lastCheckedTurnKey: turnKey,
          checking: true,
          checkingSource: "idle",
        };
      });

      if (!claimed.updated) {
        bb.log.debug(
          `[FIX:verify-watch-invalidation] [copilot.watch] skip-claim scope=${scopeKey} turnKey=${turnKey} reason=${skipReason ?? "unchanged"}`,
        );
        return;
      }

      if (isStale()) {
        bb.log.debug(
          `[FIX:verify-watch-invalidation] [copilot.watch] skip-stale-idle scope=${scopeKey} stage=after-claim`,
        );
        await copilotRepo
          .updateState(scopeKey, (cur) => (cur.checking ? { ...cur, checking: false } : null))
          .catch(() => undefined);
        return;
      }

      const locale = resolveWatchLocale(
        prefs,
        `${latestTurn.ownerMessage}\n${latestTurn.agentReply}`,
      );
      const prompt = buildWatchIdlePrompt({
        ownerMessage: latestTurn.ownerMessage,
        agentReply: latestTurn.agentReply,
        recentHints: claimed.state.seenFingerprints,
        locale,
      });

      const jobKey = `${WATCH_JOB_KEY_PREFIX}${scopeKey}`;
      bb.log.debug(
        `[FIX:verify-watch-turn-cursor] [copilot.watch] spawn-idle scope=${scopeKey} model=${triple.providerId}/${triple.model} turnKey=${turnKey}`,
      );

      supersedePendingDraftForIdle(scopeKey, claimed.state, turnKey);

      try {
        await workerRunner.spawn({
          jobKey,
          replaceExisting: true,
          projectId,
          environmentId,
          lifecycleOwnerThreadId: threadId,
          providerId: triple.providerId,
          model: triple.model,
          reasoningLevel: triple.reasoningLevel,
          title: `${WATCH_WORKER_TITLE_PREFIX}${scopeKey.slice(-16)}`,
          pluginMetadata: {
            role: "profi-copilot-watcher",
            scopeKey,
            mainThreadId: threadId,
          },
          prompt,
          timeoutMs: WATCH_WORKER_TIMEOUT_MS,
          onSuccess: async (lastAssistantText) => {
            try {
              if (isStale()) {
                bb.log.debug(
                  `[FIX:verify-watch-invalidation] [copilot.watch] discard-stale-result scope=${scopeKey} turnKey=${turnKey}`,
                );
                if (!workerRunner.hasJobKey(jobKey)) {
                  await copilotRepo.setChecking(scopeKey, false).catch(() => undefined);
                }
                return;
              }

              const decision = parseWatchWorkerOutput(lastAssistantText ?? "");
              if (decision.action === "silent") {
                bb.log.debug(
                  `[FIX:verify-watch-private-draft-logging] [copilot.watch] hint-silent scope=${scopeKey} reason=${decision.reason ?? "ok"}`,
                );
                await copilotRepo.updateState(scopeKey, (latest) => {
                  const hasStaleHint =
                    !isStale() &&
                    latest.activeHint !== null &&
                    latest.activeHint.turnKey !== turnKey;
                  if (!latest.checking && !hasStaleHint) return null;
                  return {
                    ...latest,
                    ...(hasStaleHint ? { activeHint: null } : {}),
                    checking: false,
                  };
                });
                return;
              }

              const fingerprint = buildHintFingerprint(decision.kind, decision.message);
              let emitted = false;
              let duplicate = false;

              await copilotRepo.updateState(scopeKey, (latest) => {
                if (isStale() || latest.mode !== "watch") {
                  return latest.checking ? { ...latest, checking: false } : null;
                }
                if (isRepeatedHint(latest.seenFingerprints, fingerprint)) {
                  duplicate = true;
                  const hasStaleHint =
                    latest.activeHint !== null && latest.activeHint.turnKey !== turnKey;
                  if (!latest.checking && !hasStaleHint) return null;
                  return {
                    ...latest,
                    ...(hasStaleHint ? { activeHint: null } : {}),
                    checking: false,
                  };
                }
                const hint: CopilotHint = {
                  id: `hint_${randomUUID().replace(/-/g, "").slice(0, 10)}`,
                  kind: decision.kind,
                  message: decision.message,
                  ...(decision.suggestedPrompt ? { suggestedPrompt: decision.suggestedPrompt } : {}),
                  fingerprint,
                  createdAt: Date.now(),
                  source: "idle",
                  turnKey,
                };
                emitted = true;
                return {
                  ...latest,
                  activeHint: hint,
                  seenFingerprints: [...latest.seenFingerprints, fingerprint],
                  checking: false,
                };
              });

              if (duplicate) {
                bb.log.debug(
                  `[copilot.watch] hint-duplicate-suppressed scope=${scopeKey} kind=${decision.kind}`,
                );
              } else if (emitted) {
                bb.log.info(
                  `[copilot.watch] hint-emitted scope=${scopeKey} kind=${decision.kind} source=idle`,
                );
              }
            } catch (err) {
              bb.log.warn(
                `[copilot.watch] finalize-error scope=${scopeKey} code=${toSafeWatchErrorCode(err, "finalize_error")}`,
              );
              if (!workerRunner.hasJobKey(jobKey)) {
                await copilotRepo.setChecking(scopeKey, false).catch(() => undefined);
              }
            }
          },
          onError: async (reason) => {
            const safeCode = toSafeWatchErrorCode(reason, "provider_error");
            bb.log.warn(`[copilot.watch] worker-error scope=${scopeKey} code=${safeCode}`);
            if (!workerRunner.hasJobKey(jobKey)) {
              await copilotRepo.setChecking(scopeKey, false).catch(() => undefined);
            }
          },
        });
      } catch (err) {
        bb.log.warn(
          `[FIX:verify-watch-turn-cursor] [copilot.watch] spawn-error scope=${scopeKey} turnKey=${turnKey} code=${toSafeWatchErrorCode(err, "spawn_error")}`,
        );
        if (!workerRunner.hasJobKey(jobKey)) {
          await copilotRepo.setChecking(scopeKey, false).catch(() => undefined);
        }
      }
    });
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
      // The displaced idle worker cannot release its own flag if draft preparation is cancelled.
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

    // Don't persist a busy draft until all fallible preparation has finished.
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
      // A replacement check owns the draft feedback, even if it ends silently.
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

      // Cancellation owns this request's snapshot even if storage fails or a new draft takes over.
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

  return {
    captureScopeEpoch,
    onLeftThreadIdle,
    onLeftThreadActivity,
    cancelForScope,
    checkDraft,
  };
}
