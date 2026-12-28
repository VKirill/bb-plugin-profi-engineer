import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { ProfiPrefs } from "../../../../types.ts";
import type { CompanionRepository } from "../../../companion/index.ts";
import { buildLiveLeadActivationMessage } from "../../models/lead-prompts.ts";
import type { CopilotMode, CopilotState } from "../../models/types.ts";
import type { ActivationReceipt, CopilotRepository } from "../repositories/copilot-repository.ts";
import type { LeadOrchestratorService } from "./lead-orchestrator-service.ts";
import type { WatchObserverService } from "./watch-observer-service.ts";

const MODE_LOG = "[FIX:verify-copilot-mode-service-boundary] [copilot.lead]";

interface CopilotModeServiceDeps {
  bb: Pick<BbPluginApi, "sdk" | "pluginId" | "log">;
  copilotRepo: Pick<CopilotRepository, "getState" | "setMode" | "listActivations" | "saveActivation" | "removeActivation">;
  companionRepo: Pick<CompanionRepository, "getCompanionId">;
  watchObserver: Pick<WatchObserverService, "cancelForScope" | "prepareWatchBaseline">;
  leadOrchestrator: Pick<LeadOrchestratorService, "cancelForScope" | "getStateWithAvailability">;
  onWatchDisabled?: (scopeKey: string) => Promise<void>;
  getPrefs: () => Promise<Pick<ProfiPrefs, "uiLocale">>;
}

export interface CopilotModeService {
  setMode: (input: {
    scopeKey: string;
    mode: CopilotMode;
    mainThreadId?: string;
  }) => Promise<CopilotState>;
  onQueueEntrySettled: (threadId: string, queuedMessageId: string) => void;
  onScopeDetached: (scopeKey: string, companionThreadId?: string) => Promise<void>;
  syncLeadModeToAttachedCompanion: (
    scopeKey: string,
    companionThreadId: string,
  ) => Promise<void>;
}

export function createCopilotModeService(deps: CopilotModeServiceDeps): CopilotModeService {
  const { bb, copilotRepo, companionRepo, watchObserver, leadOrchestrator, onWatchDisabled, getPrefs } = deps;
  const modePushEpochs = new Map<string, number>();
  const pending = new Set<ActivationReceipt>();
  const activating = new Map<string, Promise<void>>();
  let restored: Promise<void> | undefined;
  const restore = () => restored ??= copilotRepo.listActivations().then((rows) => {
    for (const row of rows) pending.add(row);
    bb.log.debug(`${MODE_LOG} activation-queue-restored count=${rows.length}`);
  }).catch((error) => {
    restored = undefined;
    bb.log.warn(`${MODE_LOG} activation-queue-restore-failed`);
    throw error;
  });

  const metadataQueueId = async (threadId: string) => {
    const meta = await bb.sdk.threads.getPluginMetadata({ pluginId: bb.pluginId, threadId }).catch(() => null);
    const data = meta?.metadata;
    if (!data || typeof data !== "object" || Array.isArray(data)) return null;
    const id = data.pendingLeadActivationQueuedId;
    return typeof id === "string" && id.trim() ? id : null;
  };

  const clearPendingLeadActivationMeta = async (threadId: string, scopeKey?: string) => {
    const meta = await bb.sdk.threads
      .getPluginMetadata({ pluginId: bb.pluginId, threadId })
      .catch(() => null);
    const data = meta?.metadata;
    if (!data || typeof data !== "object" || Array.isArray(data)) return;
    const pendingRaw = data.pendingLeadActivation;
    if (pendingRaw === undefined) return;
    if (
      scopeKey &&
      pendingRaw &&
      typeof pendingRaw === "object" &&
      !Array.isArray(pendingRaw) &&
      typeof (pendingRaw as Record<string, unknown>).scopeKey === "string" &&
      (pendingRaw as Record<string, unknown>).scopeKey !== scopeKey
    ) {
      return;
    }
    await bb.sdk.threads
      .updatePluginMetadata({
        pluginId: bb.pluginId,
        threadId,
        remove: ["pendingLeadActivation"],
      })
      .catch(() => undefined);
  };

  const forgetActivation = async (entry: ActivationReceipt) => {
    if (!pending.delete(entry)) return;
    const { threadId, queuedMessageId } = entry;
    await copilotRepo.removeActivation(entry).catch(() => {
      bb.log.warn(`${MODE_LOG} activation-receipt-cleanup-failed thread=${threadId}`);
    });
    if (await metadataQueueId(threadId) === queuedMessageId) {
      await bb.sdk.threads.updatePluginMetadata({
        pluginId: bb.pluginId, threadId, set: { pendingLeadActivationQueuedId: null },
      }).catch(() => undefined);
    }
  };

  const onQueueEntrySettled = (threadId: string, queuedMessageId: string): void => {
    void restore().then(async () => {
      for (const entry of pending) {
        if (entry.threadId === threadId && entry.queuedMessageId === queuedMessageId) {
          await forgetActivation(entry);
        }
      }
    }).catch(() => bb.log.warn(`${MODE_LOG} activation-settlement-failed thread=${threadId}`));
  };

  const cancelActivation = async (entry: ActivationReceipt) => {
    const { scopeKey, threadId, queuedMessageId } = entry;
    const log = `scope=${scopeKey} companionThreadId=${threadId} row=${queuedMessageId}`;
    const queue = bb.sdk.threads.queuedMessages;
    try {
      const result = await queue.delete({ threadId, queuedMessageId });
      if (!result?.ok || result.progress === "in-progress") throw new Error("Unconfirmed removal");
    } catch {
      // A dispatch/cancel event may have won the race, including while BB was offline.
      if (!pending.has(entry)) return;
      const rows = await queue?.list?.({ threadId }).catch(() => null);
      if (rows && !rows.some(row => row.id === queuedMessageId)) {
        await forgetActivation(entry);
        bb.log.debug(`${MODE_LOG} activation-queue-already-settled ${log}`);
        return;
      }
      if (pending.has(entry)) {
        bb.log.warn(`${MODE_LOG} activation-queue-cancel-failed ${log}`);
        const prefs = await getPrefs().catch(() => null);
        throw new Error(prefs?.uiLocale === "ru"
          ? "Не удалось удалить инструкцию «Веду» из очереди. Повторите переключение режима."
          : "Could not remove the queued Lead instruction. Retry switching modes.");
      }
      return;
    }
    await forgetActivation(entry);
    bb.log.info(`${MODE_LOG} activation-queue-cancelled ${log}`);
  };

  const cancelQueuedLeadActivation = async (scopeKey: string) => {
    await restore();
    const entries = [...pending].filter(entry => entry.scopeKey === scopeKey);
    if (!entries.length) {
      // Older versions only recorded the queue ID in the companion metadata.
      const threadId = await companionRepo.getCompanionId(scopeKey);
      if (!threadId) return;
      const queuedMessageId = await metadataQueueId(threadId);
      if (!queuedMessageId) return;
      const legacy = { scopeKey, threadId, queuedMessageId };
      pending.add(legacy);
      await copilotRepo.saveActivation(legacy);
      entries.push(legacy);
    }
    for (const entry of entries) await cancelActivation(entry);
  };

  /**
   * Synchronizes Copilot Lead mode changes with an ALREADY-RUNNING companion thread:
   * - Switching into "lead": sends the live Lead instructions (with prompt-bridge precedence)
   *   so the open session immediately adopts Lead rules without waiting for a session restart.
   *   Throws if delivery to a live companion fails so setCopilotMode can roll back and allow retry.
   * - Leaving "lead": NEVER sends a message (zero model calls in "off"/"watch"); cancels any
   *   still-queued Lead activation instruction and best-effort releases an idle runtime.
   */
  const pushCopilotModeToLiveCompanion = async (
    scopeKey: string,
    prevMode: CopilotMode,
    nextState: CopilotState,
    pushEpoch: number,
  ): Promise<void> => {
    if (prevMode === nextState.mode) return;
    const companionThreadId = await companionRepo.getCompanionId(scopeKey).catch(() => null);
    if (!companionThreadId) return;

    if (nextState.mode === "lead") {
      let threadExists = true;
      try {
        await bb.sdk.threads.get({ threadId: companionThreadId });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/not\s*found|does not exist|deleted/i.test(msg)) {
          threadExists = false;
        } else {
          bb.log.warn(
            `${MODE_LOG} push-mode-failed scope=${scopeKey} companionThreadId=${companionThreadId} phase=lookup`,
          );
          throw err;
        }
      }
      if (!threadExists) return;
      if (modePushEpochs.get(scopeKey) !== pushEpoch) return;

      await restore();
      const prefs = await getPrefs();
      if (modePushEpochs.get(scopeKey) !== pushEpoch) return;
      const currentCompanionBeforeSend = await companionRepo
        .getCompanionId(scopeKey)
        .catch(() => null);
      if (currentCompanionBeforeSend !== companionThreadId) return;
      const locale: "en" | "ru" = prefs.uiLocale === "en" ? "en" : "ru";
      const cycle = nextState.leadCycle;
      const text = buildLiveLeadActivationMessage({
        currentStage: cycle?.currentStage ?? "explore",
        completedStages: cycle?.completedStages ?? [],
        aifChatAvailable: Boolean(nextState.aifChatAvailable),
        locale,
      });

      let sent: Awaited<ReturnType<typeof bb.sdk.threads.send>>;
      try {
        sent = await bb.sdk.threads.send({
          threadId: companionThreadId,
          input: [{ type: "text", text, mentions: [] }],
          mode: "auto",
        });
      } catch {
        bb.log.warn(
          `${MODE_LOG} push-mode-failed scope=${scopeKey} companionThreadId=${companionThreadId} phase=send`,
        );
        throw new Error(
          locale === "ru"
            ? "Не удалось активировать режим «Веду» в открытом чате помощника. Попробуйте ещё раз."
            : "Could not activate Lead mode in the open companion thread. Please retry.",
        );
      }

      if (!sent || !(sent as { ok?: boolean }).ok) {
        bb.log.warn(
          `${MODE_LOG} push-mode-rejected scope=${scopeKey} companionThreadId=${companionThreadId}`,
        );
        throw new Error(
          locale === "ru"
            ? "Не удалось активировать режим «Веду» в открытом чате помощника. Попробуйте ещё раз."
            : "Could not activate Lead mode in the open companion thread. Please retry.",
        );
      }

      const queuedId =
        sent.delivery === "queued" && sent.queuedMessage?.id
          ? sent.queuedMessage.id
          : null;

      if (queuedId) {
        const receipt = { scopeKey, threadId: companionThreadId, queuedMessageId: queuedId };
        pending.add(receipt);
        try {
          await copilotRepo.saveActivation(receipt);
        } catch (error) {
          bb.log.warn(`${MODE_LOG} activation-receipt-save-failed scope=${scopeKey}`);
          await cancelActivation(receipt);
          throw error;
        }
        if (!pending.has(receipt)) {
          await copilotRepo.removeActivation(receipt);
          return;
        }
        const currentCompanionAfterSend = await companionRepo
          .getCompanionId(scopeKey)
          .catch(() => null);
        if (currentCompanionAfterSend !== companionThreadId) {
          await cancelActivation(receipt);
          return;
        }
        // A superseding mode change owns cancellation and reports any failure.
      }
      if (modePushEpochs.get(scopeKey) !== pushEpoch) return;
      await bb.sdk.threads
        .updatePluginMetadata({
          pluginId: bb.pluginId,
          threadId: companionThreadId,
          set: {
            deliveredCopilotMode: "lead",
            pendingLeadActivationQueuedId: queuedId,
          },
        })
        .catch(() => undefined);
      bb.log.info(
        `${MODE_LOG} live-mode-pushed scope=${scopeKey} companionThreadId=${companionThreadId} mode=lead${queuedId ? ` queued=${queuedId}` : ""}`,
      );
      return;
    }

    if (prevMode === "lead") {
      try {
        const threadInfo = (await bb.sdk.threads.get({
          threadId: companionThreadId,
        })) as unknown as Record<string, unknown>;
        await bb.sdk.threads
          .updatePluginMetadata({
            pluginId: bb.pluginId,
            threadId: companionThreadId,
            set: {
              deliveredCopilotMode: nextState.mode,
            },
          })
          .catch(() => undefined);
        // Never send a model turn when leaving Lead (especially in "off"). If the companion
        // runtime is idle, release it so the next turn reconstructs without Lead instructions.
        const threadsApi = bb.sdk.threads as unknown as {
          stop?: (args: { threadId: string }) => Promise<unknown>;
        };
        if (threadInfo?.status === "idle" && typeof threadsApi.stop === "function") {
          await threadsApi.stop({ threadId: companionThreadId }).catch(() => undefined);
          bb.log.debug(
            `${MODE_LOG} live-runtime-released scope=${scopeKey} companionThreadId=${companionThreadId} mode=${nextState.mode}`,
          );
        }
      } catch {
        bb.log.warn(
          `${MODE_LOG} push-mode-failed scope=${scopeKey} companionThreadId=${companionThreadId} phase=release`,
        );
      }
    }
  };

  const setMode = async ({
    scopeKey,
    mode,
    mainThreadId,
  }: {
    scopeKey: string;
    mode: CopilotMode;
    mainThreadId?: string;
  }): Promise<CopilotState> => {
    const myEpoch = (modePushEpochs.get(scopeKey) ?? 0) + 1;
    modePushEpochs.set(scopeKey, myEpoch);
    const log = `[FIX:verify-copilot-mode-write-race] [copilot.lead] scope=${scopeKey} mode=${mode} epoch=${myEpoch}`;
    const isCurrent = () => modePushEpochs.get(scopeKey) === myEpoch;
    const superseded = () => {
      bb.log.debug(`${log} superseded`);
      return leadOrchestrator.getStateWithAvailability(scopeKey);
    };
    bb.log.debug(`${log} requested`);
    const prevState = await copilotRepo.getState(scopeKey);
    if (!isCurrent()) return superseded();
    if (mode !== "watch") {
      await watchObserver.cancelForScope(scopeKey, "mode-changed");
      if (onWatchDisabled) {
        await onWatchDisabled(scopeKey).catch(() => undefined);
      }
    }
    if (mode !== "lead") {
      if (!isCurrent()) return superseded();
      await leadOrchestrator.cancelForScope(scopeKey, "mode-changed");
      if (!isCurrent()) return superseded();
      // send() can still be resolving with a queue ID. Wait for its receipt
      // before checking the queue, not merely for the mode write.
      const activation = activating.get(scopeKey);
      if (activation) {
        bb.log.debug(`${log} awaiting-activation`);
        await activation.catch(() => undefined);
        if (!isCurrent()) return superseded();
      }
      await cancelQueuedLeadActivation(scopeKey);
      const attachedCompanionId = await companionRepo.getCompanionId(scopeKey).catch(() => null);
      if (attachedCompanionId) {
        await clearPendingLeadActivationMeta(attachedCompanionId, scopeKey);
      }
    }
    let watchBaseline: { baselineTurnKey?: string | null; enabledAt: number } | undefined;
    if (mode === "watch" && prevState.mode !== "watch") {
      watchBaseline = await watchObserver.prepareWatchBaseline(scopeKey, mainThreadId);
      if (!isCurrent()) return superseded();
    }
    // The repository orders writes by enqueue time, not by the original request time.
    if (!isCurrent()) return superseded();
    await copilotRepo.setMode(scopeKey, mode, watchBaseline ? { watchBaseline } : undefined).catch((err) => {
      bb.log.warn(`${log} write-failed`);
      throw err;
    });
    const nextState = await leadOrchestrator.getStateWithAvailability(scopeKey);
    if (!isCurrent()) return superseded();
    if (prevState.mode !== mode) {
      const push = pushCopilotModeToLiveCompanion(scopeKey, prevState.mode, nextState, myEpoch);
      if (mode === "lead") activating.set(scopeKey, push);
      try {
        await push;
      } catch (err) {
        if (mode === "lead" && isCurrent()) {
          await copilotRepo.setMode(scopeKey, prevState.mode).catch(() => {
            bb.log.warn(`${log} rollback-failed previous=${prevState.mode}`);
          });
        }
        throw err;
      } finally {
        if (activating.get(scopeKey) === push) activating.delete(scopeKey);
      }
    }
    if (!isCurrent()) return superseded();
    bb.log.debug(`${log} finished previous=${prevState.mode} current=${nextState.mode}`);
    return nextState;
  };

  const onScopeDetached = async (
    scopeKey: string,
    companionThreadId?: string,
  ): Promise<void> => {
    const normalizedScope = scopeKey.trim();
    const normalizedCompanion = companionThreadId?.trim() ?? "";

    const scopesToAwait = new Set<string>();
    if (normalizedScope) scopesToAwait.add(normalizedScope);
    if (normalizedCompanion) {
      for (const entry of pending) {
        if (entry.threadId === normalizedCompanion && entry.scopeKey) {
          scopesToAwait.add(entry.scopeKey);
        }
      }
    }
    for (const s of scopesToAwait) {
      const inflight = activating.get(s);
      if (inflight) {
        await inflight.catch(() => undefined);
      }
    }

    await restore();
    const entries = [...pending].filter((entry) =>
      normalizedCompanion
        ? entry.threadId === normalizedCompanion
        : Boolean(normalizedScope && entry.scopeKey === normalizedScope),
    );

    if (normalizedCompanion) {
      const legacyQueuedId = await metadataQueueId(normalizedCompanion);
      if (
        legacyQueuedId &&
        !entries.some(
          (e) => e.threadId === normalizedCompanion && e.queuedMessageId === legacyQueuedId,
        )
      ) {
        const legacy: ActivationReceipt = {
          scopeKey: normalizedScope || "detached",
          threadId: normalizedCompanion,
          queuedMessageId: legacyQueuedId,
        };
        pending.add(legacy);
        await copilotRepo.saveActivation(legacy);
        entries.push(legacy);
      }
    }

    for (const entry of entries) {
      await cancelActivation(entry);
    }

    if (normalizedCompanion) {
      await clearPendingLeadActivationMeta(normalizedCompanion);
    }
  };

  const syncLeadModeToAttachedCompanion = async (
    scopeKey: string,
    companionThreadId: string,
  ): Promise<void> => {
    if (!scopeKey || !companionThreadId) return;
    const startEpoch = modePushEpochs.get(scopeKey);
    const state = await leadOrchestrator.getStateWithAvailability(scopeKey);
    if (state.mode !== "lead") return;
    if (modePushEpochs.get(scopeKey) !== startEpoch) return;

    try {
      const threadRow = (await bb.sdk.threads.get({
        threadId: companionThreadId,
      })) as unknown as Record<string, unknown> | null;
      if (
        !threadRow ||
        threadRow.archivedAt != null ||
        threadRow.deletedAt != null ||
        threadRow.status === "archived" ||
        threadRow.status === "deleted"
      ) {
        return;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/not\s*found|does not exist|deleted|archived/i.test(msg)) {
        bb.log.warn(
          `[copilot.mode] lead-sync-lookup-failed scope=${scopeKey} companion=${companionThreadId}`,
        );
      }
      return;
    }

    if (modePushEpochs.get(scopeKey) !== startEpoch) return;
    const latestState = await copilotRepo.getState(scopeKey);
    if (latestState.mode !== "lead") return;

    const cycle = latestState.leadCycle ?? state.leadCycle;
    await bb.sdk.threads
      .updatePluginMetadata({
        pluginId: bb.pluginId,
        threadId: companionThreadId,
        set: {
          pendingLeadActivation: {
            scopeKey,
            currentStage: cycle?.currentStage ?? "explore",
            completedStages: cycle?.completedStages ?? [],
            aifChatAvailable: Boolean(state.aifChatAvailable),
            updatedAt: Date.now(),
          },
        },
      })
      .catch(() => undefined);

    bb.log.info(
      `[copilot.mode] lead-queued-for-next-turn scope=${scopeKey} companion=${companionThreadId}`,
    );
  };

  return { setMode, onQueueEntrySettled, onScopeDetached, syncLeadModeToAttachedCompanion };
}
