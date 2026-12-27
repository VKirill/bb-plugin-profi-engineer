import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { COMPANION_CHANGED_EVENT } from "../../../../events.ts";
import { formatCompanionTitle } from "../../../../smart-actions.ts";
import type { PersonaLens, ProfiPrefs, StoredGlossaryItem } from "../../../../types.ts";
import {
  computeDomainMastery,
  formatDynamicContextTail,
} from "../../../session-brief/index.ts";
import {
  MAX_HISTORY_ENTRIES,
  extractFirstTextFromInput,
  isProfiWorkerRow,
  unwrapMetadata,
  type CompanionScoutLaunchArgs,
  type CompanionSummary,
  type StartCompanionInput,
  type StoredHistoryEntry,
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
  }): Promise<{ items: CompanionSummary[] }>;
  selectCompanion(input: {
    scopeKey: string;
    companionThreadId: string;
  }): Promise<{ companionThreadId: string }>;
  startCompanion(input: StartCompanionInput): Promise<{ companionThreadId: string }>;
  resetCompanion(input: { scopeKey: string }): Promise<{ ok: boolean }>;
}

function stripUndefined<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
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
  } = deps;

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
        await bb.sdk.threads.get({ threadId: saved });
        companionRepo.cacheCompanionId(scopeKey, saved);
        return { companionThreadId: saved };
      } catch {
        bb.log.debug(
          `[companion.lifecycle] Cleared stale companion binding ${saved} for scope=${scopeKey}`,
        );
        await companionRepo.deleteCompanionId(scopeKey);
      }
    }

    if (mainThreadId) {
      const parentCtx = await mainThreadReader.resolveMainThreadContext(mainThreadId);
      const children = await companionRepo.listSubthreadCompanions({
        mainThreadId,
        projectId: parentCtx.projectId,
      });
      if (children.length > 0) {
        const latest = children[0].id;
        await companionRepo.setCompanionId(scopeKey, latest);
        bb.log.debug(
          `[companion.lifecycle] Discovered existing companion ${latest} for scope=${scopeKey}`,
        );
        return { companionThreadId: latest };
      }
    }

    companionRepo.cacheCompanionId(scopeKey, null);
    return { companionThreadId: null };
  };

  const listCompanions: CompanionLifecycleService["listCompanions"] = async ({
    scopeKey,
    mainThreadId,
    projectId,
  }) => {
    const activeId = await companionRepo.getCompanionId(scopeKey);

    const [stored, live] = await Promise.all([
      companionRepo.readHistoryEntries(scopeKey),
      companionRepo.listSubthreadCompanions({
        mainThreadId: mainThreadId ?? null,
        projectId: projectId ?? null,
      }),
    ]);

    const merged = new Map<string, StoredHistoryEntry>();
    for (const item of live) merged.set(item.id, item);
    for (const item of stored) {
      if (!merged.has(item.id)) merged.set(item.id, item);
    }

    const items: CompanionSummary[] = [...merged.values()]
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, MAX_HISTORY_ENTRIES)
      .map((e) => ({
        id: e.id,
        title: e.title,
        createdAt: e.createdAt,
        isActive: e.id === activeId,
      }));

    return { items };
  };

  const selectCompanion: CompanionLifecycleService["selectCompanion"] = async ({
    scopeKey,
    companionThreadId,
  }) => {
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
      bb.log.warn(`[FIX:verify-companion-worker-discovery] [companion.lifecycle] rejected worker thread=${companionThreadId}`);
      throw new Error("A service thread cannot be selected as a companion.");
    }
    const boundMainId =
      typeof metaObj.mainThreadId === "string"
        ? metaObj.mainThreadId
        : typeof threadObj.parentThreadId === "string"
          ? threadObj.parentThreadId
          : typeof threadObj.lifecycleOwnerThreadId === "string"
            ? threadObj.lifecycleOwnerThreadId
            : null;

    if (scopeKey.startsWith("thread:")) {
      const expectedMainId = scopeKey.slice("thread:".length);
      if (boundMainId && boundMainId !== expectedMainId) {
        bb.log.warn(
          `[companion.lifecycle] Ownership rejected: companion ${companionThreadId} belongs to ${boundMainId}, expected ${expectedMainId}`,
        );
        throw new Error(
          `Companion thread ${companionThreadId} belongs to another main thread (${boundMainId}).`,
        );
      }
      if (metaObj.mainThreadId !== expectedMainId) {
        await bb.sdk.threads.updatePluginMetadata({
          pluginId: bb.pluginId,
          threadId: companionThreadId,
          set: { mainThreadId: expectedMainId, scopeKey },
        });
      }
    } else if (scopeKey.startsWith("new-thread:")) {
      if (boundMainId) {
        bb.log.warn(
          `[companion.lifecycle] Ownership rejected: companion ${companionThreadId} belongs to ${boundMainId} and cannot be opened on ${scopeKey}`,
        );
        throw new Error(
          `Companion thread ${companionThreadId} belongs to thread ${boundMainId} and cannot be opened on New Thread screen.`,
        );
      }
    }

    await companionRepo.setCompanionId(scopeKey, companionThreadId);
    bb.rpc.experimental_invalidate([`companion:${scopeKey}`, `history:${scopeKey}`]);
    bb.realtime.publish(COMPANION_CHANGED_EVENT, { scopeKey, companionThreadId });
    bb.log.info(
      `[FIX:verify-companion-worker-discovery] [companion.lifecycle] Selected companion ${companionThreadId} for scope=${scopeKey}`,
    );
    return { companionThreadId };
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

    const existingId = forceFresh ? null : await companionRepo.getCompanionId(scopeKey);
    if (existingId) {
      try {
        await bb.sdk.threads.get({ threadId: existingId });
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

    const savedScopePersona = await readPersona(scopeKey, null);
    const pluginMetadata = stripUndefined({
      role: "profi-companion",
      mainThreadId: mainThreadId ?? null,
      lastMainDraft: mainDraftText ?? "",
      lastMainDraftAt: Date.now(),
      scopeKey,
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
          ...(mainThreadId ? { lifecycleOwnerThreadId: mainThreadId } : {}),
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
          ...(mainThreadId ? { lifecycleOwnerThreadId: mainThreadId } : {}),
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
    await Promise.all([
      companionRepo.setCompanionId(scopeKey, newId),
      companionRepo.recordHistoryEntry(scopeKey, { id: newId, title, createdAt: Date.now() }),
    ]);
    bb.rpc.experimental_invalidate([`companion:${scopeKey}`, `history:${scopeKey}`]);
    bb.realtime.publish(COMPANION_CHANGED_EVENT, { scopeKey, companionThreadId: newId });
    bb.log.info(
      `[companion.lifecycle] Created companion ${newId} for scope=${scopeKey}`,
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

  const resetCompanion: CompanionLifecycleService["resetCompanion"] = async ({ scopeKey }) => {
    await companionRepo.deleteCompanionId(scopeKey, { cacheNull: true });
    bb.rpc.experimental_invalidate([`companion:${scopeKey}`, `history:${scopeKey}`]);
    bb.realtime.publish(COMPANION_CHANGED_EVENT, { scopeKey, companionThreadId: null });
    bb.log.info(`[companion.lifecycle] Reset companion for scope=${scopeKey}`);
    return { ok: true };
  };

  return {
    getCompanion,
    listCompanions,
    selectCompanion,
    startCompanion,
    resetCompanion,
  };
}
