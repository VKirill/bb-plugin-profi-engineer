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
import { formatRebindPromptBlock } from "../../models/rebind-notice.ts";
import {
  COMPANION_REBIND_LOG,
  extractFirstTextFromInput,
  hasCompanionMarker,
  isArchivedThreadRow,
  isProfiWorkerRow,
  unwrapMetadata,
  type ArchiveCompanionResult,
  type CompanionScoutLaunchArgs,
  type CompanionSummary,
  type LeadBlockingRunSummary,
  type LeadConflictAction,
  type RebindNoticeMetadata,
  type ResetCompanionResult,
  type SelectCompanionResult,
  type StartCompanionInput,
  type StartCompanionResult,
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
  formatPendingLeadActivation?: (
    raw: unknown,
    scopeKey: string,
    locale: "en" | "ru",
  ) => Promise<string | null> | string | null;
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
  startCompanion(input: StartCompanionInput): Promise<StartCompanionResult>;
  resetCompanion(input: {
    scopeKey: string;
    leadConflictAction?: LeadConflictAction;
  }): Promise<ResetCompanionResult>;
  archiveCompanion(input: {
    companionThreadId: string;
    leadConflictAction?: LeadConflictAction;
  }): Promise<ArchiveCompanionResult>;
  deliverPendingNoticesOnActiveTurn(
    threadId: string,
    opts?: { thread?: Record<string, unknown> | null },
  ): Promise<{ delivered: boolean; steered: boolean }>;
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
    formatPendingLeadActivation,
  } = deps;

  const isConfirmedProfiCompanion = (
    threadObj: Record<string, unknown>,
    metaObj: Record<string, unknown>,
  ): boolean => {
    if (isProfiWorkerRow(threadObj, metaObj)) return false;
    return (
      metaObj.role === "profi-companion" ||
      metaObj.profiCompanion === true ||
      threadObj.originPluginId === bb.pluginId ||
      hasCompanionMarker(threadObj)
    );
  };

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

function isThreadMissingOrClosedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return /not\s*found|does not exist|deleted|archived|404|missing/i.test(msg);
}

  const getCompanion: CompanionLifecycleService["getCompanion"] = async ({
    scopeKey,
    mainThreadId,
  }) => {
    if (companionRepo.hasCachedCompanionId(scopeKey)) {
      const cached = companionRepo.getCachedCompanionId(scopeKey) ?? null;
      if (!cached) return { companionThreadId: null };
      const cachedOwner = await companionRepo.getCompanionOwner(cached).catch(() => null);
      if (!cachedOwner || cachedOwner.scopeKey === scopeKey) {
        return { companionThreadId: cached };
      }
      // Cached pointer belongs to another scope — fall through to locked verification.
    }

    let lockedSaved = await companionRepo.getCompanionId(scopeKey);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const lockKeys = [
        `scope:${scopeKey}`,
        ...(lockedSaved ? [`companion:${lockedSaved}`] : []),
      ];
      const outcome = await companionRepo.withRebindLock<
        { retry: true; nextSaved: string | null } | { retry: false; companionThreadId: string | null }
      >(lockKeys, async () => {
        const saved = await companionRepo.getCompanionId(scopeKey);
        if (saved !== lockedSaved && attempt === 0) {
          return { retry: true, nextSaved: saved };
        }
        if (saved) {
          const owner = await companionRepo.getCompanionOwner(saved);
          if (owner && owner.scopeKey !== scopeKey) {
            bb.log.debug(
              `[companion.lifecycle] Cleared rebound companion binding ${saved} for scope=${scopeKey} (owned by ${owner.scopeKey})`,
            );
            await companionRepo.deleteCompanionId(scopeKey, { cacheNull: true });
            return { retry: false, companionThreadId: null };
          }
          try {
            const raw = await bb.sdk.threads.get({ threadId: saved });
            const row =
              raw && typeof raw === "object" ? (raw as unknown as Record<string, unknown>) : {};
            if (isArchivedThreadRow(row)) {
              bb.log.debug(
                `[companion.lifecycle] Cleared archived companion binding ${saved} for scope=${scopeKey}`,
              );
              await companionRepo.deleteCompanionId(scopeKey, { cacheNull: true });
              if (!owner || owner.scopeKey === scopeKey) {
                await companionRepo.deleteCompanionOwner(saved, { cacheNull: true });
              }
              companionRepo.invalidateProjectCache();
            } else {
              companionRepo.cacheCompanionId(scopeKey, saved);
              return { retry: false, companionThreadId: saved };
            }
          } catch (err) {
            if (!isThreadMissingOrClosedError(err)) {
              throw err;
            }
            bb.log.debug(
              `[companion.lifecycle] Cleared stale companion binding ${saved} for scope=${scopeKey}`,
            );
            await companionRepo.deleteCompanionId(scopeKey, { cacheNull: true });
            if (!owner || owner.scopeKey === scopeKey) {
              await companionRepo.deleteCompanionOwner(saved, { cacheNull: true });
            }
            companionRepo.invalidateProjectCache();
          }
        }
        return { retry: false, companionThreadId: null };
      });

      if (outcome.retry) {
        lockedSaved = outcome.nextSaved;
        continue;
      }
      if (outcome.companionThreadId) {
        return { companionThreadId: outcome.companionThreadId };
      }
      break;
    }

    if (mainThreadId) {
      const parentCtx = await mainThreadReader.resolveMainThreadContext(mainThreadId);
      const children = await companionRepo.listSubthreadCompanions({
        mainThreadId,
        projectId: parentCtx.projectId,
      });
      for (const child of children) {
        const claimed = await companionRepo.withRebindLock(
          [`scope:${scopeKey}`, `companion:${child.id}`],
          async () => {
            const existingForScope = await companionRepo.getCompanionId(scopeKey);
            if (existingForScope) return existingForScope;
            const owner = await companionRepo.getCompanionOwner(child.id);
            if (owner && owner.scopeKey !== scopeKey) {
              return null;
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
            return child.id;
          },
        );
        if (claimed) {
          return { companionThreadId: claimed };
        }
      }
    }

    return companionRepo.withRebindLock([`scope:${scopeKey}`], async () => {
      const latest = await companionRepo.getCompanionId(scopeKey);
      if (latest) {
        return { companionThreadId: latest };
      }
      companionRepo.cacheCompanionId(scopeKey, null);
      return { companionThreadId: null };
    });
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

    return { items: stripUndefined(grouped) };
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
    const targetProjectId = targetMainId
      ? (targetSummary?.projectId ?? null)
      : (parseScopeProjectId(scopeKey) ?? projectId ?? null);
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

        if (!isConfirmedProfiCompanion(threadObj, metaObj)) {
          bb.log.warn(
            `${COMPANION_REBIND_LOG} rejected non-profi thread=${companionThreadId}`,
          );
          throw new Error("Only a Profi companion thread can be selected.");
        }

        if (isArchivedThreadRow(threadObj)) {
          bb.log.warn(
            `${COMPANION_REBIND_LOG} rejected archived thread=${companionThreadId}`,
          );
          throw new Error("An archived companion thread cannot be selected.");
        }

        const companionProjectId =
          asNonEmptyString(threadObj.projectId) ?? asNonEmptyString(metaObj.projectId);
        if (targetMainId && !targetProjectId && companionProjectId) {
          bb.log.warn(
            `${COMPANION_REBIND_LOG} target-project-unverified companion=${companionThreadId} targetMainId=${targetMainId}`,
          );
          throw new Error("Target main thread project could not be verified.");
        }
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

        // Snapshot full pre-mutation state for transactional rollback on mid-transfer failure.
        const prevMetaKeys = [
          "role",
          "mainThreadId",
          "scopeKey",
          "projectId",
          "sectionId",
          "bindingEpoch",
          "lastMainDraft",
          "lastMainDraftAt",
          "rebindNotice",
          "pendingLeadActivation",
        ] as const;
        const prevMetaSet: Record<string, unknown> = {};
        const prevMetaRemove: string[] = [];
        for (const key of prevMetaKeys) {
          if (metaObj[key] !== undefined) {
            prevMetaSet[key] = metaObj[key];
          } else {
            prevMetaRemove.push(key);
          }
        }
        const prevTargetCompId = currentTargetCompId;
        const prevTargetCompOwner =
          prevTargetCompId && prevTargetCompId !== companionThreadId
            ? await companionRepo.getCompanionOwner(prevTargetCompId)
            : null;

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

        const nextOwner = {
          companionThreadId,
          scopeKey,
          mainThreadId: targetMainId,
          projectId: effectiveProjectId,
          sectionId: targetSectionId,
          bindingEpoch: nextEpoch,
          updatedAt: now,
        };

        const detachScopeForMovedCompanion =
          detachedPrevScope ?? (metaScope && metaScope !== scopeKey ? metaScope : "");
        if (companionThreadId !== prevTargetCompId && onBeforeDetachScope) {
          await onBeforeDetachScope(detachScopeForMovedCompanion, companionThreadId, {
            keepPendingTurns: false,
          });
        }
        if (prevTargetCompId && prevTargetCompId !== companionThreadId && onBeforeDetachScope) {
          await onBeforeDetachScope(scopeKey, prevTargetCompId, { keepPendingTurns: true });
        }

        let metaUpdated = false;
        let targetBindingUpdated = false;
        let ownerUpdated = false;
        let prevScopeDeleted = false;
        let prevTargetOwnerDeleted = false;

        try {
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
            ...(metaObj.pendingLeadActivation !== undefined
              ? { remove: ["pendingLeadActivation"] }
              : {}),
          });
          metaUpdated = true;

          await companionRepo.setCompanionId(scopeKey, companionThreadId);
          targetBindingUpdated = true;

          await companionRepo.setCompanionOwner(nextOwner);
          ownerUpdated = true;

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
            prevScopeDeleted = true;
          }

          if (prevTargetCompId && prevTargetCompId !== companionThreadId) {
            await companionRepo.deleteCompanionOwner(prevTargetCompId, { cacheNull: true });
            prevTargetOwnerDeleted = true;
          }

          await companionRepo.recordHistoryEntry(scopeKey, {
            id: companionThreadId,
            title: companionTitle,
            createdAt: companionCreatedAt,
            updatedAt: now,
            projectId: effectiveProjectId,
            sectionId: targetSectionId,
          });
        } catch (err) {
          if (prevTargetOwnerDeleted && prevTargetCompOwner) {
            await companionRepo.setCompanionOwner(prevTargetCompOwner).catch(() => undefined);
          }
          if (prevScopeDeleted && detachedPrevScope) {
            await companionRepo
              .setCompanionId(detachedPrevScope, companionThreadId)
              .catch(() => undefined);
          }
          if (ownerUpdated) {
            if (prevOwner) {
              await companionRepo.setCompanionOwner(prevOwner).catch(() => undefined);
            } else {
              await companionRepo
                .deleteCompanionOwner(companionThreadId, { cacheNull: true })
                .catch(() => undefined);
            }
          }
          if (targetBindingUpdated) {
            if (prevTargetCompId) {
              await companionRepo
                .setCompanionId(scopeKey, prevTargetCompId)
                .catch(() => undefined);
            } else {
              await companionRepo
                .deleteCompanionId(scopeKey, { cacheNull: true })
                .catch(() => undefined);
            }
          }
          if (metaUpdated) {
            await bb.sdk.threads
              .updatePluginMetadata({
                pluginId: bb.pluginId,
                threadId: companionThreadId,
                ...(Object.keys(prevMetaSet).length > 0
                  ? { set: stripUndefined(prevMetaSet) as unknown as Record<string, never> }
                  : {}),
                ...(prevMetaRemove.length > 0 ? { remove: prevMetaRemove } : {}),
              })
              .catch(() => undefined);
          }
          companionRepo.invalidateProjectCache(effectiveProjectId);
          bb.rpc.experimental_invalidate([
            "companion",
            `companion:${scopeKey}`,
            `history:${scopeKey}`,
            ...(detachedPrevScope
              ? [`companion:${detachedPrevScope}`, `history:${detachedPrevScope}`]
              : []),
          ]);
          bb.log.warn(
            `${COMPANION_REBIND_LOG} rollback-restored companion=${companionThreadId} from=${detachedPrevScope ?? "none"} to=${scopeKey} error=${err instanceof Error ? err.message : String(err)}`,
          );
          throw err;
        }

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
        companionRepo.invalidateProjectCache(effectiveProjectId);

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
    leadConflictAction,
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
    const locale: "en" | "ru" = prefs.uiLocale === "en" ? "en" : "ru";

    let lockedExistingId = await companionRepo.getCompanionId(scopeKey);
    let scoutArgs: CompanionScoutLaunchArgs | null = null;
    let resolvedResult: StartCompanionResult | null = null;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const lockKeys = [
        `scope:${scopeKey}`,
        ...(lockedExistingId ? [`companion:${lockedExistingId}`] : []),
      ];

      const outcome = await companionRepo.withRebindLock<
        | { retry: true; nextExistingId: string | null }
        | { retry: false; result: StartCompanionResult; scout: CompanionScoutLaunchArgs | null }
      >(lockKeys, async () => {
        const currentActiveId = await companionRepo.getCompanionId(scopeKey);
        if (currentActiveId !== lockedExistingId && attempt === 0) {
          return { retry: true, nextExistingId: currentActiveId };
        }

        const existingId = forceFresh ? null : currentActiveId;
        let currentOwnedByThisScope = Boolean(currentActiveId);
        if (currentActiveId) {
          const currentOwner = await companionRepo.getCompanionOwner(currentActiveId);
          if (currentOwner && currentOwner.scopeKey !== scopeKey) {
            currentOwnedByThisScope = false;
          }
        }

        if (existingId) {
          if (!currentOwnedByThisScope) {
            bb.log.debug(
              `[companion.lifecycle] Existing companion ${existingId} moved to another scope; spawning fresh for scope=${scopeKey}`,
            );
          } else {
            let existingAlive = false;
            try {
              const existingRaw = await bb.sdk.threads.get({ threadId: existingId });
              const existingRow =
                existingRaw && typeof existingRaw === "object"
                  ? (existingRaw as unknown as Record<string, unknown>)
                  : {};
              if (!isArchivedThreadRow(existingRow)) {
                existingAlive = true;
              } else {
                bb.log.debug(
                  `[companion.lifecycle] Existing companion ${existingId} is archived; replacing for scope=${scopeKey}`,
                );
              }
            } catch (err) {
              if (!isThreadMissingOrClosedError(err)) {
                throw err;
              }
              bb.log.debug(
                `[companion.lifecycle] Existing companion ${existingId} unavailable; replacing for scope=${scopeKey}`,
              );
            }

            if (existingAlive) {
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
                const mastery = computeDomainMastery(
                  glossary,
                  latestPersona.domain || latestPersona.role,
                );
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
                      ...(nextDeliveredAt !== undefined
                        ? { deliveredPersonaAt: nextDeliveredAt }
                        : {}),
                    },
                  })
                  .catch(() => undefined);
              }

              const baseInput = composerRequest?.input
                ? (composerRequest.input as Parameters<typeof bb.sdk.threads.send>[0]["input"])
                : prompt
                  ? [{ type: "text" as const, text: `${personaPrefix}${prompt}`, mentions: [] }]
                  : null;
              const rebindNotice = existingMeta.rebindNotice as RebindNoticeMetadata | undefined;
              const rebindNoticeBlock =
                rebindNotice && typeof rebindNotice === "object" && !rebindNotice.deliveredAt
                  ? formatRebindPromptBlock(rebindNotice)
                  : "";
              const leadActivationText =
                existingMeta.pendingLeadActivation && formatPendingLeadActivation
                  ? await formatPendingLeadActivation(
                      existingMeta.pendingLeadActivation,
                      scopeKey,
                      locale,
                    )
                  : null;
              const hiddenPrefixParts: Array<{
                type: "text";
                text: string;
                visibility: "agent-only";
                mentions: [];
              }> = [];
              if (rebindNoticeBlock) {
                hiddenPrefixParts.push({
                  type: "text",
                  text: rebindNoticeBlock,
                  visibility: "agent-only",
                  mentions: [],
                });
              }
              if (leadActivationText) {
                hiddenPrefixParts.push({
                  type: "text",
                  text: leadActivationText,
                  visibility: "agent-only",
                  mentions: [],
                });
              }
              const nextInput =
                baseInput && hiddenPrefixParts.length > 0
                  ? ([...hiddenPrefixParts, ...baseInput] as Parameters<
                      typeof bb.sdk.threads.send
                    >[0]["input"])
                  : baseInput;
              if (nextInput) {
                await bb.sdk.threads.send({
                  threadId: existingId,
                  input: nextInput,
                  mode: "auto",
                });
                const metaSet: Record<string, unknown> = {};
                const metaRemove: string[] = [];
                if (rebindNoticeBlock && rebindNotice) {
                  metaSet.rebindNotice = stripUndefined({
                    ...rebindNotice,
                    deliveredAt: Date.now(),
                  });
                }
                if (leadActivationText) {
                  metaSet.deliveredCopilotMode = "lead";
                  metaRemove.push("pendingLeadActivation");
                } else if (existingMeta.pendingLeadActivation !== undefined) {
                  metaRemove.push("pendingLeadActivation");
                }
                if (Object.keys(metaSet).length > 0 || metaRemove.length > 0) {
                  await bb.sdk.threads
                    .updatePluginMetadata({
                      pluginId: bb.pluginId,
                      threadId: existingId,
                      ...(Object.keys(metaSet).length > 0
                        ? { set: metaSet as unknown as Record<string, never> }
                        : {}),
                      ...(metaRemove.length > 0 ? { remove: metaRemove } : {}),
                    })
                    .catch(() => undefined);
                }
                if (rebindNoticeBlock && rebindNotice) {
                  bb.log.debug(
                    `${COMPANION_REBIND_LOG} attached-notice-to-next-turn companion=${existingId} scope=${scopeKey}`,
                  );
                }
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
              const nextScout: CompanionScoutLaunchArgs | null =
                onAutoLaunchScout &&
                prefs.glossaryProviderId &&
                prefs.glossaryModel &&
                reuseScoutText &&
                (!latestPersona ||
                  (latestPersona.mode !== "manual" && latestPersona.status !== "ready"))
                  ? {
                      scopeKey,
                      mainThreadId,
                      projectId: resolvedProjectId,
                      companionThreadId: existingId,
                      mode: "auto",
                      mainDraftText: reuseScoutText,
                      notifyLiveChat: true,
                      prefs,
                    }
                  : null;
              return {
                retry: false,
                result: { companionThreadId: existingId },
                scout: nextScout,
              };
            }
          }
        }

        if (checkLeadConflicts) {
          const blockingRuns = await checkLeadConflicts([scopeKey]);
          if (blockingRuns.length > 0) {
            if (leadConflictAction !== "stop-tracking") {
              bb.log.info(
                `[companion.lifecycle] replacement start blocked-by-lead scope=${scopeKey} runs=${blockingRuns.length}`,
              );
              return {
                retry: false,
                result: stripUndefined({
                  companionThreadId: null,
                  status: "blocked_by_lead" as const,
                  blockingRuns,
                }),
                scout: null,
              };
            }
            await stopLeadConflicts?.([scopeKey]);
            bb.log.info(
              `[companion.lifecycle] replacement start stopped-lead-conflicts scope=${scopeKey} runs=${blockingRuns.length}`,
            );
          }
        }
        if (currentActiveId && currentOwnedByThisScope && onBeforeDetachScope) {
          await onBeforeDetachScope(scopeKey, currentActiveId, { keepPendingTurns: true });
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
          deliveredPersonaAt:
            savedScopePersona?.status === "ready" ? savedScopePersona.updatedAt : 0,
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
              ...(typeof composerRequest.sendAt === "number"
                ? { sendAt: composerRequest.sendAt }
                : {}),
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

        if (currentActiveId && currentActiveId !== newId && currentOwnedByThisScope) {
          const prevOwner = await companionRepo.getCompanionOwner(currentActiveId);
          if (!prevOwner || prevOwner.scopeKey === scopeKey) {
            await companionRepo.deleteCompanionOwner(currentActiveId, { cacheNull: true });
          }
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
        companionRepo.invalidateProjectCache(resolvedProjectId);

        bb.rpc.experimental_invalidate([
          "companion",
          `companion:${scopeKey}`,
          `history:${scopeKey}`,
        ]);
        bb.realtime.publish(COMPANION_CHANGED_EVENT, { scopeKey, companionThreadId: newId });
        bb.log.info(
          `[companion.lifecycle] Created ownerless companion ${newId} for scope=${scopeKey}`,
        );

        const scoutSeedText = (firstText || mainDraftText || "").trim();
        const nextScout: CompanionScoutLaunchArgs | null =
          onAutoLaunchScout &&
          prefs.glossaryProviderId &&
          prefs.glossaryModel &&
          scoutSeedText &&
          (!savedScopePersona ||
            (savedScopePersona.mode !== "manual" && savedScopePersona.status !== "ready"))
            ? {
                scopeKey,
                mainThreadId,
                projectId: resolvedProjectId,
                companionThreadId: newId,
                mode: "auto",
                mainDraftText: scoutSeedText,
                notifyLiveChat: true,
                prefs,
              }
            : null;

        return { retry: false, result: { companionThreadId: newId }, scout: nextScout };
      });

      if (outcome.retry) {
        lockedExistingId = outcome.nextExistingId;
        continue;
      }
      resolvedResult = outcome.result;
      scoutArgs = outcome.scout;
      break;
    }

    if (!resolvedResult) {
      throw new Error(`Failed to acquire consistent start locks for scope ${scopeKey}.`);
    }
    if (scoutArgs && onAutoLaunchScout) {
      onAutoLaunchScout(scoutArgs);
    }
    return resolvedResult;
  };

  const resetCompanion: CompanionLifecycleService["resetCompanion"] = async ({
    scopeKey,
    leadConflictAction,
  }) => {
    let lockedCompId = await companionRepo.getCompanionId(scopeKey);

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const lockKeys = [
        `scope:${scopeKey}`,
        ...(lockedCompId ? [`companion:${lockedCompId}`] : []),
      ];

      const outcome = await companionRepo.withRebindLock<
        { retry: true; nextCompId: string | null } | { retry: false; result: ResetCompanionResult }
      >(lockKeys, async () => {
        const prevCompId = await companionRepo.getCompanionId(scopeKey);
        if (prevCompId !== lockedCompId && attempt === 0) {
          return { retry: true, nextCompId: prevCompId };
        }

        if (checkLeadConflicts) {
          const blockingRuns = await checkLeadConflicts([scopeKey]);
          if (blockingRuns.length > 0) {
            if (leadConflictAction !== "stop-tracking") {
              bb.log.info(
                `[companion.lifecycle] reset blocked-by-lead scope=${scopeKey} runs=${blockingRuns.length}`,
              );
              return {
                retry: false,
                result: stripUndefined({
                  ok: false,
                  status: "blocked_by_lead" as const,
                  blockingRuns,
                }),
              };
            }
            await stopLeadConflicts?.([scopeKey]);
            bb.log.info(
              `[companion.lifecycle] reset stopped-lead-conflicts scope=${scopeKey} runs=${blockingRuns.length}`,
            );
          }
        }

        const prevOwner = prevCompId
          ? await companionRepo.getCompanionOwner(prevCompId)
          : null;

        if (prevCompId && onBeforeDetachScope) {
          await onBeforeDetachScope(scopeKey, prevCompId, { keepPendingTurns: false });
        }

        await companionRepo.deleteCompanionId(scopeKey, { cacheNull: true });
        if (prevCompId) {
          await companionRepo.deleteCompanionOwner(prevCompId, { cacheNull: true });
        }
        companionRepo.invalidateProjectCache(
          prevOwner?.projectId ?? parseScopeProjectId(scopeKey),
        );
        bb.rpc.experimental_invalidate([
          "companion",
          `companion:${scopeKey}`,
          `history:${scopeKey}`,
        ]);
        bb.realtime.publish(COMPANION_CHANGED_EVENT, { scopeKey, companionThreadId: null });
        bb.log.info(`[companion.lifecycle] Reset companion for scope=${scopeKey}`);
        return { retry: false, result: { ok: true, status: "reset" as const } };
      });

      if (!outcome.retry) {
        return outcome.result;
      }
      lockedCompId = outcome.nextCompId;
    }

    throw new Error("Could not acquire consistent companion lock during reset; please retry.");
  };

  const archiveCompanion: CompanionLifecycleService["archiveCompanion"] = async ({
    companionThreadId,
    leadConflictAction,
  }) => {
    const initialOwner = await companionRepo.getCompanionOwner(companionThreadId);
    let lockedScope = initialOwner?.scopeKey ?? null;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const lockKeys = [
        `companion:${companionThreadId}`,
        ...(lockedScope ? [`scope:${lockedScope}`] : []),
      ];

      const outcome = await companionRepo.withRebindLock<
        { retry: true; nextScope: string } | { retry: false; result: ArchiveCompanionResult }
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
            `[companion.lifecycle] archive rejected worker thread=${companionThreadId}`,
          );
          throw new Error("A service thread cannot be archived as a companion.");
        }

        if (!isConfirmedProfiCompanion(threadObj, metaObj)) {
          bb.log.warn(
            `[companion.lifecycle] archive rejected non-profi thread=${companionThreadId}`,
          );
          throw new Error("Only a Profi companion thread can be archived.");
        }

        const owner = await companionRepo.getCompanionOwner(companionThreadId);
        if (owner?.scopeKey && owner.scopeKey !== lockedScope && attempt === 0) {
          return { retry: true, nextScope: owner.scopeKey };
        }

        if (owner?.scopeKey && checkLeadConflicts) {
          const blockingRuns = await checkLeadConflicts([owner.scopeKey]);
          if (blockingRuns.length > 0) {
            if (leadConflictAction !== "stop-tracking") {
              bb.log.info(
                `[companion.lifecycle] archive blocked-by-lead companion=${companionThreadId} scope=${owner.scopeKey} runs=${blockingRuns.length}`,
              );
              return {
                retry: false,
                result: stripUndefined({
                  ok: false,
                  status: "blocked_by_lead" as const,
                  companionThreadId,
                  blockingRuns,
                }),
              };
            }
            await stopLeadConflicts?.([owner.scopeKey]);
            bb.log.info(
              `[companion.lifecycle] archive stopped-lead-conflicts companion=${companionThreadId} scope=${owner.scopeKey} runs=${blockingRuns.length}`,
            );
          }
        }

        if (onBeforeDetachScope) {
          await onBeforeDetachScope(owner?.scopeKey ?? "", companionThreadId, {
            keepPendingTurns: false,
          });
        }

        await bb.sdk.threads.archive({ threadId: companionThreadId });

        let detachedScope: string | null = null;
        if (owner?.scopeKey) {
          const currentActive = await companionRepo.getCompanionId(owner.scopeKey);
          if (currentActive === companionThreadId) {
            await companionRepo.deleteCompanionId(owner.scopeKey, { cacheNull: true });
            detachedScope = owner.scopeKey;
          }
        }
        await companionRepo.deleteCompanionOwner(companionThreadId, { cacheNull: true });

        const projectId =
          owner?.projectId ??
          asNonEmptyString(threadObj.projectId) ??
          asNonEmptyString(metaObj.projectId);
        companionRepo.invalidateProjectCache(projectId);

        bb.rpc.experimental_invalidate([
          "companion",
          ...(owner?.scopeKey
            ? [`companion:${owner.scopeKey}`, `history:${owner.scopeKey}`]
            : []),
        ]);
        if (detachedScope) {
          bb.realtime.publish(COMPANION_CHANGED_EVENT, {
            scopeKey: detachedScope,
            companionThreadId: null,
          });
        }

        bb.log.info(
          `[companion.lifecycle] archived companion=${companionThreadId} detachedScope=${detachedScope ?? owner?.scopeKey ?? "none"}`,
        );

        return {
          retry: false,
          result: {
            ok: true,
            status: "archived" as const,
            companionThreadId,
          },
        };
      });

      if (outcome.retry) {
        lockedScope = outcome.nextScope;
        continue;
      }
      return outcome.result;
    }

    throw new Error(
      `Failed to acquire consistent archive locks for companion ${companionThreadId}.`,
    );
  };

  const deliverPendingNoticesOnActiveTurn: CompanionLifecycleService["deliverPendingNoticesOnActiveTurn"] =
    async (threadId, opts) => {
      if (!threadId) return { delivered: false, steered: false };
      if (opts?.thread && isProfiWorkerRow(opts.thread)) {
        return { delivered: false, steered: false };
      }

      const cachedOwner = companionRepo.getCachedCompanionOwner(threadId);
      const quickOwner =
        cachedOwner !== undefined
          ? cachedOwner
          : await companionRepo.getCompanionOwner(threadId).catch(() => null);
      if (!quickOwner && opts?.thread?.originPluginId !== bb.pluginId) {
        return { delivered: false, steered: false };
      }

      return companionRepo.withRebindLock([`companion:${threadId}`], async () => {
        const [threadRaw, metaRaw] = await Promise.all([
          bb.sdk.threads.get({ threadId }).catch(() => null),
          bb.sdk.threads
            .getPluginMetadata({ pluginId: bb.pluginId, threadId })
            .catch(() => null),
        ]);
        if (!threadRaw || typeof threadRaw !== "object" || !metaRaw) {
          return { delivered: false, steered: false };
        }
        const threadObj = threadRaw as unknown as Record<string, unknown>;
        const metaObj = unwrapMetadata(metaRaw);
        if (
          isProfiWorkerRow(threadObj, metaObj) ||
          !isConfirmedProfiCompanion(threadObj, metaObj)
        ) {
          return { delivered: false, steered: false };
        }

        // Only steer an actively running turn; steering an idle thread would start an unwanted new turn.
        if (threadObj.status !== "active") {
          return { delivered: false, steered: false };
        }

        const liveOwner = await companionRepo.getCompanionOwner(threadId).catch(() => null);
        const scopeKey = liveOwner?.scopeKey ?? asNonEmptyString(metaObj.scopeKey);
        if (!scopeKey) return { delivered: false, steered: false };

        const rebindNotice = metaObj.rebindNotice as RebindNoticeMetadata | undefined;
        const rebindBlock =
          rebindNotice && typeof rebindNotice === "object" && !rebindNotice.deliveredAt
            ? formatRebindPromptBlock(rebindNotice)
            : "";

        const prefs = await readPrefs();
        const locale: "en" | "ru" = prefs.uiLocale === "en" ? "en" : "ru";
        const leadBlock =
          metaObj.pendingLeadActivation && formatPendingLeadActivation
            ? await formatPendingLeadActivation(metaObj.pendingLeadActivation, scopeKey, locale)
            : null;

        if (!rebindBlock && !leadBlock) {
          if (metaObj.pendingLeadActivation !== undefined) {
            await bb.sdk.threads
              .updatePluginMetadata({
                pluginId: bb.pluginId,
                threadId,
                remove: ["pendingLeadActivation"],
              })
              .catch(() => undefined);
          }
          return { delivered: false, steered: false };
        }

        const input: Array<{
          type: "text";
          text: string;
          visibility: "agent-only";
          mentions: [];
        }> = [];
        if (rebindBlock) {
          input.push({
            type: "text",
            text: rebindBlock,
            visibility: "agent-only",
            mentions: [],
          });
        }
        if (leadBlock) {
          input.push({
            type: "text",
            text: leadBlock,
            visibility: "agent-only",
            mentions: [],
          });
        }

        let sent: Awaited<ReturnType<typeof bb.sdk.threads.send>>;
        try {
          sent = await bb.sdk.threads.send({
            threadId,
            input: input as Parameters<typeof bb.sdk.threads.send>[0]["input"],
            mode: "steer",
          });
        } catch (err) {
          bb.log.warn(
            `${COMPANION_REBIND_LOG} steer-active-turn-failed companion=${threadId} scope=${scopeKey}: ${err instanceof Error ? err.message : String(err)}`,
          );
          return { delivered: false, steered: false };
        }

        if (!sent || !(sent as { ok?: boolean }).ok) {
          bb.log.warn(
            `${COMPANION_REBIND_LOG} steer-active-turn-rejected companion=${threadId} scope=${scopeKey}`,
          );
          return { delivered: false, steered: false };
        }

        if (sent.delivery === "queued") {
          const queuedId = sent.queuedMessage?.id;
          if (queuedId && typeof bb.sdk.threads.queuedMessages?.delete === "function") {
            await bb.sdk.threads.queuedMessages
              .delete({ threadId, queuedMessageId: queuedId })
              .catch(() => undefined);
          }
          bb.log.warn(
            `${COMPANION_REBIND_LOG} steer-returned-queued-cancelled companion=${threadId} scope=${scopeKey}`,
          );
          return { delivered: false, steered: false };
        }

        const metaSet: Record<string, unknown> = {};
        const metaRemove: string[] = [];
        if (rebindBlock && rebindNotice) {
          metaSet.rebindNotice = stripUndefined({
            ...rebindNotice,
            deliveredAt: Date.now(),
          });
        }
        if (leadBlock) {
          metaSet.deliveredCopilotMode = "lead";
          metaRemove.push("pendingLeadActivation");
        } else if (metaObj.pendingLeadActivation !== undefined) {
          metaRemove.push("pendingLeadActivation");
        }
        if (Object.keys(metaSet).length > 0 || metaRemove.length > 0) {
          await bb.sdk.threads
            .updatePluginMetadata({
              pluginId: bb.pluginId,
              threadId,
              ...(Object.keys(metaSet).length > 0
                ? { set: metaSet as unknown as Record<string, never> }
                : {}),
              ...(metaRemove.length > 0 ? { remove: metaRemove } : {}),
            })
            .catch((err) => {
              bb.log.warn(
                `${COMPANION_REBIND_LOG} steer-mark-delivered-failed companion=${threadId}: ${err instanceof Error ? err.message : String(err)}`,
              );
            });
        }

        bb.log.info(
          `${COMPANION_REBIND_LOG} steered-active-turn companion=${threadId} scope=${scopeKey} rebind=${Boolean(rebindBlock)} lead=${Boolean(leadBlock)}`,
        );
        return { delivered: true, steered: true };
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
      const compOwner = await companionRepo.getCompanionOwner(compId);

      await companionRepo.deleteCompanionId(leftScopeKey, { cacheNull: true });
      await companionRepo.deleteCompanionOwner(compId, { cacheNull: true });
      await safeBeforeDetach(leftScopeKey, compId, { keepPendingTurns: false });
      companionRepo.invalidateProjectCache(compOwner?.projectId);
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
            return;
          }
          if (currentActive === cleanId) {
            await companionRepo.deleteCompanionId(ownerScope, { cacheNull: true });
          }
          await companionRepo.deleteCompanionOwner(cleanId, { cacheNull: true });
          await safeBeforeDetach(ownerScope, cleanId, { keepPendingTurns: false });
          companionRepo.invalidateProjectCache(currentOwner?.projectId ?? owner.projectId);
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
    } else {
      companionRepo.invalidateProjectCache();
    }
  };

  return {
    getCompanion,
    listCompanions,
    selectCompanion,
    startCompanion,
    resetCompanion,
    archiveCompanion,
    deliverPendingNoticesOnActiveTurn,
    onThreadArchivedOrDeleted,
  };
}
