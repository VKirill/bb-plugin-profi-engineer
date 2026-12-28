import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { COMPANION_CHANGED_EVENT } from "../../../../events.ts";
import { formatCompanionTitle } from "../../../../smart-actions.ts";
import type { PersonaLens, ProfiPrefs, StoredGlossaryItem } from "../../../../types.ts";
import {
  computeDomainMastery,
  formatDynamicContextTail,
} from "../../../session-brief/index.ts";
import {
  groupAndSortCompanions,
  type CompanionCandidate,
} from "../../models/history-grouping.ts";
import { buildAgentRebindNoticeMessage } from "../../models/rebind-notice.ts";
import {
  COMPANION_REBIND_LOG,
  MAX_HISTORY_ENTRIES,
  extractFirstTextFromInput,
  isArchivedThreadRow,
  isProfiWorkerRow,
  unwrapMetadata,
  type CompanionScoutLaunchArgs,
  type CompanionSummary,
  type LeadBlockingRunSummary,
  type LeadConflictAction,
  type RebindNoticeMetadata,
  type ResetCompanionResult,
  type SelectCompanionResult,
  type StartCompanionInput,
} from "../../models/types.ts";
import type { CompanionRepository } from "../repositories/companion-repository.ts";
import type { MainThreadReader } from "./main-thread-reader.ts";

export interface CompanionLifecycleServiceDeps {
  bb: BbPluginApi;
  companionRepo: CompanionRepository;
  mainThreadReader: MainThreadReader;
  readPrefs: () => Promise<ProfiPrefs>;
  readPersona: (scopeKey: string, companionThreadId?: string | null) => Promise<PersonaLens | null>;
  readGlossary: () => Promise<StoredGlossaryItem[]>;
  onAutoLaunchScout?: (args: CompanionScoutLaunchArgs) => void;
  onBeforeDetachScope?: (
    scopeKey: string,
    companionThreadId: string,
    opts?: { keepPendingTurns?: boolean },
  ) => Promise<void> | void;
  onAfterAttachScope?: (scopeKey: string, companionThreadId: string) => Promise<void> | void;
  checkLeadConflicts?: (scopeKeys: readonly string[]) => Promise<LeadBlockingRunSummary[]>;
  stopLeadConflicts?: (scopeKeys: readonly string[]) => Promise<void>;
}

export interface CompanionLifecycleService {
  getCompanion(input: {
    scopeKey: string;
    mainThreadId?: string | null;
  }): Promise<{ companionThreadId: string | null }>;
  listCompanions(input: {
    scopeKey: string;
    mainThreadId?: string | null;
    projectId?: string | null;
    sectionId?: string | null;
  }): Promise<{ items: CompanionSummary[] }>;
  selectCompanion(input: {
    scopeKey: string;
    companionThreadId: string;
    projectId?: string | null;
    sectionId?: string | null;
    leadConflictAction?: LeadConflictAction;
  }): Promise<SelectCompanionResult>;
  startCompanion(input: StartCompanionInput): Promise<{ companionThreadId: string }>;
  resetCompanion(input: {
    scopeKey: string;
    leadConflictAction?: LeadConflictAction;
  }): Promise<ResetCompanionResult>;
  onThreadArchivedOrDeleted(threadId: string): Promise<void>;
}

const DEFAULT_COMPANION_TITLE = "🔥 Профи Инженер";
const HISTORY_VERIFY_BATCH_SIZE = 16;

function stripUndefined<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function parseScopeMainThreadId(scopeKey: string): string | null {
  if (!scopeKey.startsWith("thread:")) return null;
  const id = scopeKey.slice("thread:".length).trim();
  return id || null;
}

function parseScopeProjectId(scopeKey: string): string | null {
  if (!scopeKey.startsWith("new-thread:") || scopeKey === "new-thread:default") return null;
  const id = scopeKey.slice("new-thread:".length).trim();
  return id || null;
}

export function createCompanionLifecycleService(
  deps: CompanionLifecycleServiceDeps,
): CompanionLifecycleService {
  const {
    bb,
    companionRepo,
    mainThreadReader,
    readPrefs,
    readPersona,
    readGlossary,
    onAutoLaunchScout,
    onBeforeDetachScope,
    onAfterAttachScope,
    checkLeadConflicts,
    stopLeadConflicts,
  } = deps;

  const pendingRebindReceipts = new Map<string, string>();

  const safeBeforeDetach = async (
    scopeKey: string,
    companionThreadId: string,
    opts?: { keepPendingTurns?: boolean },
  ): Promise<void> => {
    if (!onBeforeDetachScope) return;
    try {
      await onBeforeDetachScope(scopeKey, companionThreadId, opts);
    } catch (err) {
      bb.log.warn(
        `[companion.lifecycle] onBeforeDetachScope failed scope=${scopeKey} companion=${companionThreadId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  const safeAfterAttach = async (scopeKey: string, companionThreadId: string): Promise<void> => {
    if (!onAfterAttachScope) return;
    try {
      await onAfterAttachScope(scopeKey, companionThreadId);
    } catch (err) {
      bb.log.warn(
        `[companion.lifecycle] onAfterAttachScope failed scope=${scopeKey} companion=${companionThreadId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  const getCompanion: CompanionLifecycleService["getCompanion"] = async ({
    scopeKey,
    mainThreadId,
  }) => {
    if (companionRepo.hasCachedCompanionId(scopeKey)) {
      return { companionThreadId: companionRepo.getCachedCompanionId(scopeKey) ?? null };
    }
    const saved = await companionRepo.getCompanionId(scopeKey);
    if (saved) {
      try {
        const raw = await bb.sdk.threads.get({ threadId: saved });
        const row =
          raw && typeof raw === "object" ? (raw as unknown as Record<string, unknown>) : {};
        if (isArchivedThreadRow(row)) {
          bb.log.debug(
            `[companion.lifecycle] Cleared archived companion binding ${saved} for scope=${scopeKey}`,
          );
          await Promise.all([
            companionRepo.deleteCompanionId(scopeKey),
            companionRepo.deleteCompanionOwner(saved, { cacheNull: true }),
          ]);
        } else {
          companionRepo.cacheCompanionId(scopeKey, saved);
          return { companionThreadId: saved };
        }
      } catch {
        bb.log.debug(
          `[companion.lifecycle] Cleared stale companion binding ${saved} for scope=${scopeKey}`,
        );
        await Promise.all([
          companionRepo.deleteCompanionId(scopeKey),
          companionRepo.deleteCompanionOwner(saved, { cacheNull: true }),
        ]);
      }
    }

    if (mainThreadId) {
      const parentCtx = await mainThreadReader.resolveMainThreadContext(mainThreadId);
      const children = await companionRepo.listSubthreadCompanions({
        mainThreadId,
        projectId: parentCtx.projectId,
      });
      for (const child of children) {
        const owner = await companionRepo.getCompanionOwner(child.id);
        if (owner && owner.scopeKey !== scopeKey) {
          continue;
        }
        await companionRepo.setCompanionId(scopeKey, child.id);
        if (!owner) {
          await companionRepo.setCompanionOwner({
            companionThreadId: child.id,
            scopeKey,
            mainThreadId,
            projectId: parentCtx.projectId,
            sectionId: parentCtx.sectionId,
            bindingEpoch: 1,
            updatedAt: Date.now(),
          });
        }
        bb.log.debug(
          `[companion.lifecycle] Discovered existing companion ${child.id} for scope=${scopeKey}`,
        );
        return { companionThreadId: child.id };
      }
    }

    companionRepo.cacheCompanionId(scopeKey, null);
    return { companionThreadId: null };
  };

  const listCompanions: CompanionLifecycleService["listCompanions"] = async ({
    scopeKey,
    mainThreadId,
    projectId,
    sectionId,
  }) => {
    const resolvedMainId = mainThreadId ?? parseScopeMainThreadId(scopeKey);
    const [activeId, scopeHistory, threadSummary] = await Promise.all([
      companionRepo.getCompanionId(scopeKey),
      companionRepo.readHistoryEntries(scopeKey),
      resolvedMainId ? mainThreadReader.resolveThreadSummary(resolvedMainId) : Promise.resolve(null),
    ]);

    const resolvedProjectId =
      projectId ?? threadSummary?.projectId ?? parseScopeProjectId(scopeKey);
    const resolvedSectionId = sectionId ?? threadSummary?.sectionId ?? null;

    const projectCandidates = resolvedProjectId
      ? await companionRepo.listProjectCompanions({ projectId: resolvedProjectId })
      : [];

    const candidates: CompanionCandidate[] = [...projectCandidates];
    const presentIds = new Set(projectCandidates.map((c) => c.id));
    const missingHistory = scopeHistory.filter((entry) => !presentIds.has(entry.id));

    for (let i = 0; i < missingHistory.length; i += HISTORY_VERIFY_BATCH_SIZE) {
      const chunk = missingHistory.slice(i, i + HISTORY_VERIFY_BATCH_SIZE);
      const verified = await Promise.all(
        chunk.map(async (entry): Promise<CompanionCandidate | null> => {
          try {
            const raw = await bb.sdk.threads.get({ threadId: entry.id });
            if (!raw || typeof raw !== "object") return null;
            const row = raw as unknown as Record<string, unknown>;
            if (isArchivedThreadRow(row) || isProfiWorkerRow(row)) return null;

            const rowProjectId = asNonEmptyString(row.projectId) ?? entry.projectId ?? null;
            if (resolvedProjectId && rowProjectId && rowProjectId !== resolvedProjectId) {
              return null;
            }

            const owner = await companionRepo.getCompanionOwner(entry.id);
            const candidate: CompanionCandidate = {
              id: entry.id,
              title: asNonEmptyString(row.title) ?? entry.title ?? DEFAULT_COMPANION_TITLE,
              createdAt:
                typeof row.createdAt === "number" && Number.isFinite(row.createdAt)
                  ? row.createdAt
                  : entry.createdAt,
              projectId: rowProjectId,
              sectionId:
                owner?.sectionId ?? asNonEmptyString(row.sectionId) ?? entry.sectionId ?? null,
              boundScopeKey: owner?.scopeKey ?? null,
              boundMainThreadId: owner?.mainThreadId ?? null,
              legacyLifecycleOwnerId: asNonEmptyString(row.lifecycleOwnerThreadId),
            };
            const rowUpdatedAt =
              typeof row.updatedAt === "number" && Number.isFinite(row.updatedAt)
                ? row.updatedAt
                : entry.updatedAt;
            if (rowUpdatedAt !== undefined) {
              candidate.updatedAt = rowUpdatedAt;
            }
            return candidate;
          } catch {
            return null;
          }
        }),
      );

      for (const item of verified) {
        if (item) {
          candidates.push(item);
        }
      }
    }

    const grouped = groupAndSortCompanions({
      candidates,
      currentScopeKey: scopeKey,
      currentMainThreadId: resolvedMainId,
      currentProjectId: resolvedProjectId,
      currentSectionId: resolvedSectionId,
      activeCompanionId: activeId,
      scopeHistoryIds: new Set(scopeHistory.map((e) => e.id)),
    });

    return { items: stripUndefined(grouped.slice(0, MAX_HISTORY_ENTRIES)) };
  };

  const selectCompanion: CompanionLifecycleService["selectCompanion"] = async ({
    scopeKey,
    companionThreadId,
    projectId,
    sectionId,
    leadConflictAction,
  }) => {
    const targetMainId = parseScopeMainThreadId(scopeKey);
    const targetSummary = targetMainId
      ? await mainThreadReader.resolveThreadSummary(targetMainId)
      : null;
    const targetProjectId =
      projectId ?? targetSummary?.projectId ?? parseScopeProjectId(scopeKey);
    const targetSectionId = sectionId ?? targetSummary?.sectionId ?? null;

    const initialOwner = await companionRepo.getCompanionOwner(companionThreadId);
    let lockedPrevScope =
      initialOwner?.scopeKey && initialOwner.scopeKey !== scopeKey
        ? initialOwner.scopeKey
        : null;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const lockKeys = [
        `companion:${companionThreadId}`,
        `scope:${scopeKey}`,
        ...(lockedPrevScope ? [`scope:${lockedPrevScope}`] : []),
      ];

      const outcome = await companionRepo.withRebindLock<
        { retry: true; nextPrevScope: string } | { retry: false; result: SelectCompanionResult }
      >(lockKeys, async () => {
        const [threadRaw, metaRaw] = await Promise.all([
          bb.sdk.threads.get({ threadId: companionThreadId }),
          bb.sdk.threads.getPluginMetadata({
            pluginId: bb.pluginId,
            threadId: companionThreadId,
          }),
        ]);

        const threadObj = (
          threadRaw && typeof threadRaw === "object" ? threadRaw : {}
        ) as Record<string, unknown>;
        const metaObj = unwrapMetadata(metaRaw);

        if (isProfiWorkerRow(threadObj, metaObj)) {
          bb.log.warn(
            `${COMPANION_REBIND_LOG} rejected worker thread=${companionThreadId}`,
          );
          throw new Error("A service thread cannot be selected as a companion.");
        }

        if (isArchivedThreadRow(threadObj)) {
          bb.log.warn(
            `${COMPANION_REBIND_LOG} rejected archived thread=${companionThreadId}`,
          );
          throw new Error("An archived companion thread cannot be selected.");
        }

        const companionProjectId =
          asNonEmptyString(threadObj.projectId) ?? asNonEmptyString(metaObj.projectId);
        if (
          targetProjectId &&
          companionProjectId &&
          companionProjectId !== targetProjectId
        ) {
          bb.log.warn(
            `${COMPANION_REBIND_LOG} cross-project rejected companion=${companionThreadId} companionProject=${companionProjectId} targetProject=${targetProjectId}`,
          );
          throw new Error("Companion thread belongs to another project.");
        }

        const prevOwner = await companionRepo.getCompanionOwner(companionThreadId);
        const metaMainId = asNonEmptyString(metaObj.mainThreadId);
        const metaScope =
          asNonEmptyString(metaObj.scopeKey) ?? (metaMainId ? `thread:${metaMainId}` : null);

        let prevScopeKey: string | null = prevOwner?.scopeKey ?? null;
        if (!prevScopeKey && metaScope) {
          const forwardAtMeta = await companionRepo.getCompanionId(metaScope);
          if (forwardAtMeta === companionThreadId) {
            prevScopeKey = metaScope;
          }
        }

        if (
          prevScopeKey &&
          prevScopeKey !== scopeKey &&
          prevScopeKey !== lockedPrevScope &&
          attempt === 0
        ) {
          return { retry: true, nextPrevScope: prevScopeKey };
        }

        const currentTargetCompId = await companionRepo.getCompanionId(scopeKey);
        const conflictScopeSet = new Set<string>();
        if (prevScopeKey && prevScopeKey !== scopeKey) {
          conflictScopeSet.add(prevScopeKey);
        }
        if (currentTargetCompId && currentTargetCompId !== companionThreadId) {
          conflictScopeSet.add(scopeKey);
        }
        const conflictScopes = [...conflictScopeSet];

        if (conflictScopes.length > 0 && checkLeadConflicts) {
          const blockingRuns = await checkLeadConflicts(conflictScopes);
          if (blockingRuns.length > 0) {
            if (leadConflictAction !== "stop-tracking") {
              bb.log.info(
                `${COMPANION_REBIND_LOG} blocked-by-lead companion=${companionThreadId} scopes=${conflictScopes.join(",")} runs=${blockingRuns.length}`,
              );
              return {
                retry: false,
                result: stripUndefined({
                  status: "blocked_by_lead" as const,
                  companionThreadId: null,
                  blockingRuns,
                }),
              };
            }
            await stopLeadConflicts?.(conflictScopes);
            bb.log.info(
              `${COMPANION_REBIND_LOG} stopped-lead-conflicts companion=${companionThreadId} scopes=${conflictScopes.join(",")} runs=${blockingRuns.length}`,
            );
          }
        }

        const now = Date.now();
        const companionTitle = asNonEmptyString(threadObj.title) ?? DEFAULT_COMPANION_TITLE;
        const companionCreatedAt =
          typeof threadObj.createdAt === "number" && Number.isFinite(threadObj.createdAt)
            ? threadObj.createdAt
            : now;
        const effectiveProjectId = companionProjectId ?? targetProjectId;
        const detachedPrevScope =
          prevScopeKey && prevScopeKey !== scopeKey ? prevScopeKey : null;

        if (detachedPrevScope) {
          await companionRepo.recordHistoryEntry(detachedPrevScope, {
            id: companionThreadId,
            title: companionTitle,
            createdAt: companionCreatedAt,
            updatedAt: now,
            projectId: effectiveProjectId,
            sectionId: prevOwner?.sectionId ?? asNonEmptyString(threadObj.sectionId),
          });
          await companionRepo.deleteCompanionId(detachedPrevScope, { cacheNull: true });
          await safeBeforeDetach(detachedPrevScope, companionThreadId, {
            keepPendingTurns: false,
          });
        }

        if (currentTargetCompId && currentTargetCompId !== companionThreadId) {
          await companionRepo.deleteCompanionOwner(currentTargetCompId, { cacheNull: true });
          await safeBeforeDetach(scopeKey, currentTargetCompId, { keepPendingTurns: true });
        }

        const metaEpoch =
          typeof metaObj.bindingEpoch === "number" && Number.isFinite(metaObj.bindingEpoch)
            ? metaObj.bindingEpoch
            : 0;
        const nextEpoch = Math.max(prevOwner?.bindingEpoch ?? 0, metaEpoch) + 1;

        const lastKnownScope = prevScopeKey ?? metaScope;
        const lastKnownMainId = prevOwner?.mainThreadId ?? metaMainId;
        const shouldNotifyRebind =
          (lastKnownScope !== null && lastKnownScope !== scopeKey) ||
          (lastKnownMainId !== null && lastKnownMainId !== targetMainId);
        const rebindNotice: RebindNoticeMetadata | undefined = shouldNotifyRebind
          ? {
              fromScopeKey: prevScopeKey ?? metaScope,
              fromMainThreadId: prevOwner?.mainThreadId ?? metaMainId,
              toScopeKey: scopeKey,
              toMainThreadId: targetMainId,
              toMainTitle: targetSummary?.title ?? null,
              rebindAt: now,
            }
          : undefined;

        await bb.sdk.threads.updatePluginMetadata({
          pluginId: bb.pluginId,
          threadId: companionThreadId,
          set: stripUndefined({
            role: "profi-companion",
            mainThreadId: targetMainId,
            scopeKey,
            projectId: effectiveProjectId,
            sectionId: targetSectionId,
            bindingEpoch: nextEpoch,
            lastMainDraft: "",
            lastMainDraftAt: 0,
            ...(rebindNotice ? { rebindNotice } : {}),
          }) as unknown as Record<string, never>,
        });

        const threadsWithUpdate = bb.sdk.threads as unknown as {
          update?: (args: { threadId: string; sectionId: string | null }) => Promise<unknown>;
        };
        if (typeof threadsWithUpdate.update === "function") {
          try {
            await threadsWithUpdate.update({
              threadId: companionThreadId,
              sectionId: targetSectionId,
            });
          } catch (err) {
            bb.log.warn(
              `${COMPANION_REBIND_LOG} threads.update failed companion=${companionThreadId}: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }

        await Promise.all([
          companionRepo.setCompanionId(scopeKey, companionThreadId),
          companionRepo.setCompanionOwner({
            companionThreadId,
            scopeKey,
            mainThreadId: targetMainId,
            projectId: effectiveProjectId,
            sectionId: targetSectionId,
            bindingEpoch: nextEpoch,
            updatedAt: now,
          }),
          companionRepo.recordHistoryEntry(scopeKey, {
            id: companionThreadId,
            title: companionTitle,
            createdAt: companionCreatedAt,
            updatedAt: now,
            projectId: effectiveProjectId,
            sectionId: targetSectionId,
          }),
        ]);

        if (rebindNotice) {
          const priorQueuedId = pendingRebindReceipts.get(companionThreadId);
          if (priorQueuedId) {
            pendingRebindReceipts.delete(companionThreadId);
            await bb.sdk.threads.queuedMessages
              ?.delete?.({ threadId: companionThreadId, queuedMessageId: priorQueuedId })
              .catch(() => undefined);
          }

          try {
            const prefs = await readPrefs().catch(() => null);
            const locale = prefs?.uiLocale === "en" ? "en" : "ru";
            const sent = (await bb.sdk.threads.send({
              threadId: companionThreadId,
              input: [
                {
                  type: "text",
                  text: buildAgentRebindNoticeMessage({
                    toScopeKey: scopeKey,
                    toMainThreadId: targetMainId,
                    toMainTitle: targetSummary?.title ?? null,
                    locale,
                  }),
                  visibility: "agent-only",
                  mentions: [],
                },
              ],
              mode: "queue-if-active",
              originPluginId: bb.pluginId,
            })) as { delivery?: string; queuedMessage?: { id?: string } } | undefined;

            if (
              sent?.delivery === "queued" &&
              typeof sent.queuedMessage?.id === "string" &&
              sent.queuedMessage.id
            ) {
              pendingRebindReceipts.set(companionThreadId, sent.queuedMessage.id);
            }
          } catch (err) {
            bb.log.warn(
              `${COMPANION_REBIND_LOG} rebind-notice-send-failed companion=${companionThreadId}: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }

        const companionBusy =
          threadObj.status === "working" ||
          threadObj.status === "running" ||
          threadObj.status === "active";
        const legacyOwnerId =
          typeof threadObj.lifecycleOwnerThreadId === "string" &&
          threadObj.lifecycleOwnerThreadId
            ? threadObj.lifecycleOwnerThreadId
            : null;
        const legacyLifecycleWarning = Boolean(
          legacyOwnerId && legacyOwnerId !== targetMainId,
        );

        await safeAfterAttach(scopeKey, companionThreadId);

        bb.rpc.experimental_invalidate([
          "companion",
          `companion:${scopeKey}`,
          `history:${scopeKey}`,
          ...(detachedPrevScope
            ? [`companion:${detachedPrevScope}`, `history:${detachedPrevScope}`]
            : []),
        ]);
        bb.realtime.publish(COMPANION_CHANGED_EVENT, { scopeKey, companionThreadId });
        if (detachedPrevScope) {
          bb.realtime.publish(COMPANION_CHANGED_EVENT, {
            scopeKey: detachedPrevScope,
            companionThreadId: null,
          });
        }

        bb.log.info(
          `${COMPANION_REBIND_LOG} selected companion=${companionThreadId} from=${detachedPrevScope ?? "none"} to=${scopeKey} epoch=${nextEpoch} busy=${companionBusy} legacy=${legacyLifecycleWarning}`,
        );

        return {
          retry: false,
          result: stripUndefined({
            status: "selected" as const,
            companionThreadId,
            transferredFromScopeKey: detachedPrevScope,
            companionBusy,
            legacyLifecycleWarning,
          }),
        };
      });

      if (outcome.retry) {
        lockedPrevScope = outcome.nextPrevScope;
        continue;
      }
      return outcome.result;
    }

    throw new Error(`Failed to acquire consistent rebind locks for companion ${companionThreadId}.`);
  };

  const startCompanion: CompanionLifecycleService["startCompanion"] = async ({
    scopeKey,
    mainThreadId,
    projectId,
    sectionId,
    prompt,
    composerRequest,
    mainDraftText,
    forceFresh,
  }) => {
    const [prefs, parentCtx] = await Promise.all([
      readPrefs(),
      mainThreadReader.resolveMainThreadContext(mainThreadId),
    ]);

    const resolvedProjectId =
      parentCtx.projectId ??
      composerRequest?.projectId ??
      (await mainThreadReader.resolveFallbackProjectId(projectId));
    const resolvedSectionId = parentCtx.sectionId ?? sectionId ?? null;

    const currentActiveId = await companionRepo.getCompanionId(scopeKey);
    const existingId = forceFresh ? null : currentActiveId;
    if (existingId) {
      try {
        const existingRaw = await bb.sdk.threads.get({ threadId: existingId });
        const existingRow =
          existingRaw && typeof existingRaw === "object"
            ? (existingRaw as unknown as Record<string, unknown>)
            : {};
        if (isArchivedThreadRow(existingRow)) {
          throw new Error("archived");
        }
        const existingMeta = unwrapMetadata(
          await bb.sdk.threads
            .getPluginMetadata({ pluginId: bb.pluginId, threadId: existingId })
            .catch(() => ({})),
        );
        const latestPersona = await readPersona(scopeKey, existingId);
        const deliveredAt =
          typeof existingMeta.deliveredPersonaAt === "number"
            ? existingMeta.deliveredPersonaAt
            : 0;
        let personaPrefix = "";
        let nextDeliveredAt: number | undefined;
        if (
          latestPersona?.role &&
          latestPersona.status === "ready" &&
          latestPersona.updatedAt > deliveredAt
        ) {
          const glossary = await readGlossary();
          const mastery = computeDomainMastery(glossary, latestPersona.domain || latestPersona.role);
          const tail = formatDynamicContextTail({
            userProfile: prefs.userProfile,
            mastery,
            persona: latestPersona,
          }).trim();
          if (tail) {
            personaPrefix = `Updated session passport (apply from this turn onward):\n${tail}\n\n`;
            nextDeliveredAt = latestPersona.updatedAt;
          }
        }

        if (typeof mainDraftText === "string" || nextDeliveredAt !== undefined) {
          await bb.sdk.threads
            .updatePluginMetadata({
              pluginId: bb.pluginId,
              threadId: existingId,
              set: {
                ...(typeof mainDraftText === "string"
                  ? { lastMainDraft: mainDraftText, lastMainDraftAt: Date.now() }
                  : {}),
                ...(mainThreadId ? { mainThreadId } : {}),
                ...(nextDeliveredAt !== undefined ? { deliveredPersonaAt: nextDeliveredAt } : {}),
              },
            })
            .catch(() => undefined);
        }

        const nextInput = composerRequest?.input
          ? (composerRequest.input as Parameters<typeof bb.sdk.threads.send>[0]["input"])
          : prompt
            ? [{ type: "text" as const, text: `${personaPrefix}${prompt}`, mentions: [] }]
            : null;
        if (nextInput) {
          await bb.sdk.threads.send({
            threadId: existingId,
            input: nextInput,
            mode: "auto",
          });
        }
        companionRepo.cacheCompanionId(scopeKey, existingId);
        bb.log.debug(
          `[companion.lifecycle] Reused companion ${existingId} for scope=${scopeKey}`,
        );

        const reuseScoutText = (
          prompt ??
          extractFirstTextFromInput(composerRequest?.input) ??
          mainDraftText ??
          ""
        ).trim();
        if (
          onAutoLaunchScout &&
          prefs.glossaryProviderId &&
          prefs.glossaryModel &&
          reuseScoutText &&
          (!latestPersona || (latestPersona.mode !== "manual" && latestPersona.status !== "ready"))
        ) {
          onAutoLaunchScout({
            scopeKey,
            mainThreadId,
            projectId: resolvedProjectId,
            companionThreadId: existingId,
            mode: "auto",
            mainDraftText: reuseScoutText,
            notifyLiveChat: true,
            prefs,
          });
        }
        return { companionThreadId: existingId };
      } catch {
        bb.log.debug(
          `[companion.lifecycle] Existing companion ${existingId} unavailable; recreating for scope=${scopeKey}`,
        );
      }
    }

    const firstText = prompt ?? extractFirstTextFromInput(composerRequest?.input);
    const title = formatCompanionTitle(firstText);
    const now = Date.now();

    const savedScopePersona = await readPersona(scopeKey, null);
    const pluginMetadata = stripUndefined({
      role: "profi-companion",
      mainThreadId: mainThreadId ?? null,
      projectId: resolvedProjectId,
      sectionId: resolvedSectionId,
      scopeKey,
      bindingEpoch: 1,
      lastMainDraft: mainDraftText ?? "",
      lastMainDraftAt: now,
      deliveredPersonaAt: savedScopePersona?.status === "ready" ? savedScopePersona.updatedAt : 0,
      ...(savedScopePersona ? { activePersona: savedScopePersona } : {}),
    }) as unknown as Record<string, never>;

    const defaultEnv = parentCtx.environmentId
      ? ({ type: "reuse", environmentId: parentCtx.environmentId } as const)
      : ({ type: "project-default" } as const);

    const created = composerRequest
      ? await bb.sdk.threads.spawn({
          projectId: resolvedProjectId,
          ...(resolvedSectionId ? { sectionId: resolvedSectionId } : {}),
          providerId: composerRequest.providerId,
          model: composerRequest.model,
          reasoningLevel: composerRequest.reasoningLevel as never,
          permissionMode: composerRequest.permissionMode as never,
          ...(composerRequest.serviceTier
            ? { serviceTier: composerRequest.serviceTier as never }
            : {}),
          ...(composerRequest.sessionOptions
            ? { sessionOptions: composerRequest.sessionOptions as never }
            : {}),
          ...(composerRequest.executionInputSources
            ? { executionInputSources: composerRequest.executionInputSources as never }
            : {}),
          environment: composerRequest.environment as never,
          input: composerRequest.input as never,
          ...(typeof composerRequest.sendAt === "number" ? { sendAt: composerRequest.sendAt } : {}),
          ...(composerRequest.pluginSubmission
            ? { pluginSubmission: composerRequest.pluginSubmission as never }
            : {}),
          title,
          visibility: "hidden",
          pluginMetadata,
        })
      : await bb.sdk.threads.spawn({
          projectId: resolvedProjectId,
          ...(resolvedSectionId ? { sectionId: resolvedSectionId } : {}),
          environment: defaultEnv,
          title,
          visibility: "hidden",
          ...(prefs.providerId ? { providerId: prefs.providerId } : {}),
          ...(prefs.model ? { model: prefs.model } : {}),
          ...(prefs.reasoningLevel ? { reasoningLevel: prefs.reasoningLevel as never } : {}),
          pluginMetadata,
          prompt: prompt?.trim() || "Помоги сформулировать задачу точными терминами.",
        });

    const newId = created.id;

    if (currentActiveId && currentActiveId !== newId) {
      await companionRepo.deleteCompanionOwner(currentActiveId, { cacheNull: true });
      await safeBeforeDetach(scopeKey, currentActiveId, { keepPendingTurns: true });
    }

    await Promise.all([
      companionRepo.setCompanionId(scopeKey, newId),
      companionRepo.setCompanionOwner({
        companionThreadId: newId,
        scopeKey,
        mainThreadId: mainThreadId ?? null,
        projectId: resolvedProjectId,
        sectionId: resolvedSectionId,
        bindingEpoch: 1,
        updatedAt: now,
      }),
      companionRepo.recordHistoryEntry(scopeKey, {
        id: newId,
        title,
        createdAt: now,
        updatedAt: now,
        projectId: resolvedProjectId,
        sectionId: resolvedSectionId,
      }),
    ]);

    await safeAfterAttach(scopeKey, newId);

    bb.rpc.experimental_invalidate(["companion", `companion:${scopeKey}`, `history:${scopeKey}`]);
    bb.realtime.publish(COMPANION_CHANGED_EVENT, { scopeKey, companionThreadId: newId });
    bb.log.info(
      `[companion.lifecycle] Created ownerless companion ${newId} for scope=${scopeKey}`,
    );

    const scoutSeedText = (firstText || mainDraftText || "").trim();
    if (
      onAutoLaunchScout &&
      prefs.glossaryProviderId &&
      prefs.glossaryModel &&
      scoutSeedText &&
      (!savedScopePersona ||
        (savedScopePersona.mode !== "manual" && savedScopePersona.status !== "ready"))
    ) {
      onAutoLaunchScout({
        scopeKey,
        mainThreadId,
        projectId: resolvedProjectId,
        companionThreadId: newId,
        mode: "auto",
        mainDraftText: scoutSeedText,
        notifyLiveChat: true,
        prefs,
      });
    }

    return { companionThreadId: newId };
  };

  const resetCompanion: CompanionLifecycleService["resetCompanion"] = async ({
    scopeKey,
    leadConflictAction,
  }) => {
    return companionRepo.withRebindLock([`scope:${scopeKey}`], async () => {
      if (checkLeadConflicts) {
        const blockingRuns = await checkLeadConflicts([scopeKey]);
        if (blockingRuns.length > 0) {
          if (leadConflictAction !== "stop-tracking") {
            bb.log.info(
              `[companion.lifecycle] reset blocked-by-lead scope=${scopeKey} runs=${blockingRuns.length}`,
            );
            return stripUndefined({
              ok: false,
              status: "blocked_by_lead" as const,
              blockingRuns,
            });
          }
          await stopLeadConflicts?.([scopeKey]);
          bb.log.info(
            `[companion.lifecycle] reset stopped-lead-conflicts scope=${scopeKey} runs=${blockingRuns.length}`,
          );
        }
      }

      const prevCompId = await companionRepo.getCompanionId(scopeKey);
      await companionRepo.deleteCompanionId(scopeKey, { cacheNull: true });
      if (prevCompId) {
        await companionRepo.deleteCompanionOwner(prevCompId, { cacheNull: true });
        await safeBeforeDetach(scopeKey, prevCompId, { keepPendingTurns: false });
      }
      bb.rpc.experimental_invalidate(["companion", `companion:${scopeKey}`, `history:${scopeKey}`]);
      bb.realtime.publish(COMPANION_CHANGED_EVENT, { scopeKey, companionThreadId: null });
      bb.log.info(`[companion.lifecycle] Reset companion for scope=${scopeKey}`);
      return { ok: true, status: "reset" as const };
    });
  };

  const onThreadArchivedOrDeleted: CompanionLifecycleService["onThreadArchivedOrDeleted"] = async (
    threadId,
  ) => {
    const cleanId = threadId.trim();
    if (!cleanId) return;

    const leftScopeKey = `thread:${cleanId}`;
    await companionRepo.withRebindLock([`scope:${leftScopeKey}`], async () => {
      const compId = await companionRepo.getCompanionId(leftScopeKey);
      if (!compId) return;

      await companionRepo.deleteCompanionId(leftScopeKey, { cacheNull: true });
      await companionRepo.deleteCompanionOwner(compId, { cacheNull: true });
      await safeBeforeDetach(leftScopeKey, compId, { keepPendingTurns: false });
      bb.rpc.experimental_invalidate([
        "companion",
        `companion:${leftScopeKey}`,
        `history:${leftScopeKey}`,
      ]);
      bb.realtime.publish(COMPANION_CHANGED_EVENT, {
        scopeKey: leftScopeKey,
        companionThreadId: null,
      });
      bb.log.info(
        `[companion.lifecycle] Detached companion ${compId} after left thread ${cleanId} archived/deleted`,
      );
    });

    const owner = await companionRepo.getCompanionOwner(cleanId);
    if (owner?.scopeKey) {
      await companionRepo.withRebindLock(
        [`companion:${cleanId}`, `scope:${owner.scopeKey}`],
        async () => {
          const currentOwner = await companionRepo.getCompanionOwner(cleanId);
          const ownerScope = currentOwner?.scopeKey ?? owner.scopeKey;
          const currentActive = await companionRepo.getCompanionId(ownerScope);
          if (!currentOwner && currentActive !== cleanId) {
            pendingRebindReceipts.delete(cleanId);
            return;
          }
          if (currentActive === cleanId) {
            await companionRepo.deleteCompanionId(ownerScope, { cacheNull: true });
          }
          await companionRepo.deleteCompanionOwner(cleanId, { cacheNull: true });
          pendingRebindReceipts.delete(cleanId);
          await safeBeforeDetach(ownerScope, cleanId, { keepPendingTurns: false });
          bb.rpc.experimental_invalidate([
            "companion",
            `companion:${ownerScope}`,
            `history:${ownerScope}`,
          ]);
          bb.realtime.publish(COMPANION_CHANGED_EVENT, {
            scopeKey: ownerScope,
            companionThreadId: null,
          });
          bb.log.info(
            `[companion.lifecycle] Detached archived/deleted companion ${cleanId} from scope=${ownerScope}`,
          );
        },
      );
    }
  };

  return {
    getCompanion,
    listCompanions,
    selectCompanion,
    startCompanion,
    resetCompanion,
    onThreadArchivedOrDeleted,
  };
}
