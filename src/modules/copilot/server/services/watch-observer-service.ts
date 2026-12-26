import { createHash, randomUUID } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { ExtractedMessage } from "../../../../event-parser.ts";
import type { ProfiPrefs } from "../../../../types.ts";
import type { BackgroundWorkerRunner } from "../../../background-workers/index.ts";
import {
  BRIEF_SCOUT_TITLE_PREFIX,
  GLOSSARY_WORKER_TITLE_PREFIX,
  RUBRIC_SCOUT_TITLE_PREFIX,
  isProfiThreadRow,
  type MainThreadReader,
} from "../../../companion/index.ts";
import {
  buildHintFingerprint,
  isRepeatedHint,
  parseWatchWorkerOutput,
  resolveObserverModelTriple,
} from "../../models/mode-state.ts";
import type { CopilotHint, CopilotState } from "../../models/types.ts";
import { buildWatchDraftCheckPrompt, buildWatchIdlePrompt } from "../../models/watch-prompts.ts";
import type { CopilotRepository } from "../repositories/copilot-repository.ts";

export const WATCH_JOB_KEY_PREFIX = "copilot-watch:";
export const WATCH_WORKER_TITLE_PREFIX = "👁️ Watch · ";
const WATCH_WORKER_TIMEOUT_MS = 30_000;

export interface WatchDraftCheckInput {
  scopeKey: string;
  mainThreadId: string;
  draftText: string;
  locale?: "en" | "ru";
}

export interface WatchDraftCheckResult {
  ok: boolean;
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
  onLeftThreadIdle(payload: { thread?: unknown; lastAssistantText?: string | null }): Promise<void>;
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

function findLatestTurn(messages: readonly ExtractedMessage[]): {
  ownerMessage: string;
  agentReply: string;
} | null {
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

  return {
    ownerMessage,
    agentReply: messages[assistantIdx]!.text.trim(),
  };
}

function computeTurnKey(messageCount: number, agentReply: string): string {
  const normalizedReply = agentReply.replace(/\s+/g, " ").trim().slice(0, 512);
  const digest = createHash("sha256")
    .update(`${messageCount}:${normalizedReply}`)
    .digest("hex")
    .slice(0, 16);
  return `m${messageCount}_${digest}`;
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

function formatErrorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  return String(err);
}

export function createWatchObserverService(deps: WatchObserverServiceDeps): WatchObserverService {
  const { bb, copilotRepo, workerRunner, mainThreadReader, getPrefs } = deps;
  const pendingDraftResolvers = new Map<string, (result: WatchDraftCheckResult) => void>();

  const settlePendingDraftCheck = async (
    scopeKey: string,
    errorReason: string,
  ): Promise<void> => {
    const resolver = pendingDraftResolvers.get(scopeKey);
    if (!resolver) return;
    pendingDraftResolvers.delete(scopeKey);
    const state = await copilotRepo.setChecking(scopeKey, false).catch(() =>
      copilotRepo.getState(scopeKey),
    );
    resolver({ ok: false, state, error: errorReason });
  };

  const cancelForScope = async (scopeKey: string, reason = "mode-changed"): Promise<void> => {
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
    const jobKey = `${WATCH_JOB_KEY_PREFIX}${scopeKey}`;
    const cancelled = workerRunner.cancelByKey(jobKey, "stale-activity");
    if (cancelled) {
      bb.log.debug(`[copilot.watch] cancel-stale scope=${scopeKey} reason=stale-activity`);
      if (pendingDraftResolvers.has(scopeKey)) {
        await settlePendingDraftCheck(scopeKey, "stale-activity");
      } else {
        await copilotRepo.setChecking(scopeKey, false).catch(() => undefined);
      }
    }
  };

  const onLeftThreadIdle = async (payload: {
    thread?: unknown;
    lastAssistantText?: string | null;
  }): Promise<void> => {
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
    const state = await copilotRepo.getState(scopeKey);
    if (state.mode !== "watch") {
      bb.log.debug(`[copilot.watch] skip-off scope=${scopeKey} mode=${state.mode}`);
      return;
    }

    const mainCtx = await mainThreadReader.readMainThreadContext(threadId, 6);
    const latestTurn = findLatestTurn(mainCtx.messages);
    if (!latestTurn) {
      return;
    }

    const turnKey = computeTurnKey(mainCtx.messages.length, latestTurn.agentReply);
    if (state.lastCheckedTurnKey === turnKey) {
      bb.log.debug(`[copilot.watch] skip-duplicate-turn scope=${scopeKey} turnKey=${turnKey}`);
      return;
    }

    const prefs = await getPrefs();
    const triple = resolveObserverModelTriple(prefs);
    if (!triple) {
      bb.log.debug(`[copilot.watch] no-fast-model scope=${scopeKey}`);
      return;
    }

    await copilotRepo.saveState({
      ...state,
      lastCheckedTurnKey: turnKey,
      checking: true,
    });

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
    const projectId =
      resolvedCtx.projectId ?? (await mainThreadReader.resolveFallbackProjectId(null));
    const environmentId = resolvedCtx.environmentId ?? threadEnvId;

    const locale = resolveWatchLocale(
      prefs,
      `${latestTurn.ownerMessage}\n${latestTurn.agentReply}`,
    );
    const prompt = buildWatchIdlePrompt({
      ownerMessage: latestTurn.ownerMessage,
      agentReply: latestTurn.agentReply,
      recentHints: state.seenFingerprints,
      locale,
    });

    const jobKey = `${WATCH_JOB_KEY_PREFIX}${scopeKey}`;
    bb.log.debug(
      `[copilot.watch] spawn-idle scope=${scopeKey} model=${triple.providerId}/${triple.model} turnKey=${turnKey}`,
    );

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
            const latest = await copilotRepo.getState(scopeKey);
            if (latest.mode !== "watch") {
              if (latest.checking) {
                await copilotRepo.setChecking(scopeKey, false);
              }
              return;
            }

            const decision = parseWatchWorkerOutput(lastAssistantText ?? "");
            if (decision.action === "silent") {
              bb.log.debug(
                `[copilot.watch] hint-silent scope=${scopeKey} reason=${decision.reason ?? "ok"}`,
              );
              await copilotRepo.setChecking(scopeKey, false);
              return;
            }

            const fingerprint = buildHintFingerprint(decision.kind, decision.message);
            if (isRepeatedHint(latest.seenFingerprints, fingerprint)) {
              bb.log.debug(
                `[copilot.watch] hint-duplicate-suppressed scope=${scopeKey} kind=${decision.kind}`,
              );
              await copilotRepo.setChecking(scopeKey, false);
              return;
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

            await copilotRepo.saveState({
              ...latest,
              activeHint: hint,
              seenFingerprints: [...latest.seenFingerprints, fingerprint],
              checking: false,
            });
            bb.log.info(
              `[copilot.watch] hint-emitted scope=${scopeKey} kind=${decision.kind} source=idle`,
            );
          } catch (err) {
            bb.log.warn(
              `[copilot.watch] finalize-error scope=${scopeKey} error=${formatErrorMessage(err)}`,
            );
            await copilotRepo.setChecking(scopeKey, false).catch(() => undefined);
          }
        },
        onError: async (reason) => {
          bb.log.warn(`[copilot.watch] worker-error scope=${scopeKey} reason=${reason}`);
          await copilotRepo.setChecking(scopeKey, false).catch(() => undefined);
        },
      });
    } catch (err) {
      bb.log.warn(
        `[copilot.watch] spawn-error scope=${scopeKey} error=${formatErrorMessage(err)}`,
      );
      await copilotRepo.setChecking(scopeKey, false).catch(() => undefined);
    }
  };

  const checkDraft = async (input: WatchDraftCheckInput): Promise<WatchDraftCheckResult> => {
    const { scopeKey, mainThreadId, draftText, locale: requestedLocale } = input;
    const [prefs, initialState] = await Promise.all([getPrefs(), copilotRepo.getState(scopeKey)]);

    const triple = resolveObserverModelTriple(prefs);
    if (!triple) {
      bb.log.debug(`[copilot.watch] no-fast-model scope=${scopeKey} source=draft-check`);
      return { ok: false, state: initialState, error: "no-fast-model" };
    }

    const jobKey = `${WATCH_JOB_KEY_PREFIX}${scopeKey}`;
    if (pendingDraftResolvers.has(scopeKey)) {
      await settlePendingDraftCheck(scopeKey, "superseded");
    }
    const cancelledPrev = workerRunner.cancelByKey(jobKey, "draft-check");
    if (cancelledPrev) {
      bb.log.debug(`[copilot.watch] cancel-stale scope=${scopeKey} reason=draft-check`);
    }

    await copilotRepo.setChecking(scopeKey, true);

    const [mainCtx, threadCtx] = await Promise.all([
      mainThreadReader.readMainThreadContext(mainThreadId, 6),
      mainThreadReader.resolveMainThreadContext(mainThreadId),
    ]);
    const projectId =
      threadCtx.projectId ?? (await mainThreadReader.resolveFallbackProjectId(null));
    const locale = resolveWatchLocale(prefs, draftText, requestedLocale);
    const prompt = buildWatchDraftCheckPrompt({
      draftText,
      recentMessages: mainCtx.messages,
      recentHints: initialState.seenFingerprints,
      locale,
    });

    bb.log.debug(
      `[copilot.watch] spawn-draft-check scope=${scopeKey} model=${triple.providerId}/${triple.model}`,
    );

    return new Promise<WatchDraftCheckResult>((resolve) => {
      let settled = false;
      const finish = (result: WatchDraftCheckResult): void => {
        if (settled) return;
        settled = true;
        if (pendingDraftResolvers.get(scopeKey) === finish) {
          pendingDraftResolvers.delete(scopeKey);
        }
        resolve(result);
      };

      pendingDraftResolvers.set(scopeKey, finish);

      void workerRunner
        .spawn({
          jobKey,
          replaceExisting: true,
          projectId,
          environmentId: threadCtx.environmentId,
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
            try {
              const latest = await copilotRepo.getState(scopeKey);
              const decision = parseWatchWorkerOutput(lastAssistantText ?? "");
              if (decision.action === "silent") {
                bb.log.debug(
                  `[copilot.watch] hint-silent scope=${scopeKey} source=draft-check reason=${decision.reason ?? "ok"}`,
                );
                const updated = await copilotRepo.setChecking(scopeKey, false);
                finish({ ok: true, state: updated });
                return;
              }

              const fingerprint = buildHintFingerprint(decision.kind, decision.message);
              if (isRepeatedHint(latest.seenFingerprints, fingerprint)) {
                bb.log.debug(
                  `[copilot.watch] hint-duplicate-suppressed scope=${scopeKey} source=draft-check kind=${decision.kind}`,
                );
                const updated = await copilotRepo.setChecking(scopeKey, false);
                finish({ ok: true, state: updated });
                return;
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

              const updated = await copilotRepo.saveState({
                ...latest,
                activeHint: hint,
                seenFingerprints: [...latest.seenFingerprints, fingerprint],
                checking: false,
              });
              bb.log.info(
                `[copilot.watch] hint-emitted scope=${scopeKey} kind=${decision.kind} source=draft-check`,
              );
              finish({ ok: true, state: updated });
            } catch (err) {
              const msg = formatErrorMessage(err);
              bb.log.warn(
                `[copilot.watch] finalize-error scope=${scopeKey} source=draft-check error=${msg}`,
              );
              const updated = await copilotRepo
                .setChecking(scopeKey, false)
                .catch(() => initialState);
              finish({ ok: false, state: updated, error: msg });
            }
          },
          onError: async (reason) => {
            bb.log.warn(
              `[copilot.watch] worker-error scope=${scopeKey} source=draft-check reason=${reason}`,
            );
            const updated = await copilotRepo
              .setChecking(scopeKey, false)
              .catch(() => initialState);
            finish({ ok: false, state: updated, error: reason });
          },
        })
        .catch(async (err) => {
          const msg = formatErrorMessage(err);
          bb.log.warn(
            `[copilot.watch] spawn-error scope=${scopeKey} source=draft-check error=${msg}`,
          );
          const updated = await copilotRepo
            .setChecking(scopeKey, false)
            .catch(() => initialState);
          finish({ ok: false, state: updated, error: msg });
        });
    });
  };

  return {
    onLeftThreadIdle,
    onLeftThreadActivity,
    cancelForScope,
    checkDraft,
  };
}
