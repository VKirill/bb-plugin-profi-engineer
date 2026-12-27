import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { PROMPTS_CHANGED_EVENT } from "../../../../events.ts";
import type { ProfiPrefs } from "../../../../types.ts";
import type { BackgroundWorkerRunner } from "../../../background-workers/index.ts";
import type { MainThreadReader } from "../../../companion/index.ts";
import {
  PROMPT_AUTOFILL_ROLE,
  PROMPT_AUTOFILL_TITLE_PREFIX,
  buildPromptAutofillWorkerPrompt,
  parsePromptAutofillOutput,
} from "../../models/autofill-prompts.ts";
import { isDefaultPromptCategory } from "../../models/normalize.ts";
import type { PromptAutofillTriggerResult, StoredPromptItem } from "../../models/types.ts";
import type { PromptsRepository } from "../repositories/prompts-repository.ts";

const PROMPT_AUTOFILL_TIMEOUT_MS = 25_000;
const JOB_KEY_PREFIX = "prompt-autofill:";

export interface PromptAutofillServiceDeps {
  bb: BbPluginApi;
  promptsRepo: PromptsRepository;
  workerRunner: BackgroundWorkerRunner;
  mainThreadReader: MainThreadReader;
  getPrefs: () => Promise<ProfiPrefs>;
  timeoutMs?: number;
}

export interface PromptAutofillService {
  isPending(id: string): boolean;
  decorateItem(item: StoredPromptItem): StoredPromptItem;
  decorateList(items: readonly StoredPromptItem[]): StoredPromptItem[];
  scheduleAutofill(
    item: StoredPromptItem,
    opts?: { mode?: "create" | "manual"; projectId?: string | null },
  ): StoredPromptItem;
  triggerAutofill(
    id: string,
    opts?: { mode?: "create" | "manual"; projectId?: string | null },
  ): Promise<PromptAutofillTriggerResult>;
  cancel(id: string, reason?: string): void;
  dispose(): void;
}

function collectExistingCategories(items: readonly StoredPromptItem[], excludeId: string): string[] {
  const counts = new Map<string, number>();
  for (const it of items) {
    if (it.id === excludeId) continue;
    const cat = it.category.trim();
    if (!cat || isDefaultPromptCategory(cat)) continue;
    counts.set(cat, (counts.get(cat) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([cat]) => cat)
    .slice(0, 40);
}

function getNeededFields(
  item: StoredPromptItem,
  mode: "create" | "manual",
): { needsTitle: boolean; needsCategory: boolean; needsNote: boolean } {
  const needsTitle = item.titleIsTemporary === true;
  const needsCategory =
    item.categoryIsDefault === true ||
    (mode === "manual" && isDefaultPromptCategory(item.category));
  const needsNote = !item.note?.trim();
  return { needsTitle, needsCategory, needsNote };
}

export function createPromptAutofillService(
  deps: PromptAutofillServiceDeps,
): PromptAutofillService {
  const { bb, promptsRepo, workerRunner, mainThreadReader, getPrefs } = deps;
  const timeoutMs = deps.timeoutMs ?? PROMPT_AUTOFILL_TIMEOUT_MS;

  // Strictly in-memory pending map (promptId -> token) so plugin reload NEVER leaves stuck "Filling…" state.
  const activeTokens = new Map<string, number>();
  let nextToken = 0;
  let disposed = false;

  const notifyPromptsChanged = () => {
    try {
      bb.rpc.experimental_invalidate(["prompts"]);
      bb.realtime.publish(PROMPTS_CHANGED_EVENT, { pending: activeTokens.size });
    } catch {
      bb.log.warn("[prompts.autofill] notify-failed");
    }
  };

  const releaseToken = (id: string, token: number, notify = true) => {
    if (activeTokens.get(id) === token) {
      activeTokens.delete(id);
      if (notify && !disposed) {
        notifyPromptsChanged();
      }
    }
  };

  const decorateItem = (item: StoredPromptItem): StoredPromptItem => {
    if (activeTokens.has(item.id)) {
      return { ...item, autofillStatus: "pending" };
    }
    if (item.autofillStatus === "pending") {
      const { autofillStatus: _drop, ...rest } = item;
      return rest;
    }
    return item;
  };

  const decorateList = (items: readonly StoredPromptItem[]): StoredPromptItem[] =>
    items.map(decorateItem);

  const cancel = (id: string, reason = "cancelled") => {
    const hadActive = activeTokens.delete(id);
    workerRunner.cancelByKey(`${JOB_KEY_PREFIX}${id}`, reason);
    if (hadActive && !disposed) {
      bb.log.debug(`[prompts.autofill] cancelled id=${id} reason=${reason}`);
      notifyPromptsChanged();
    }
  };

  const runBackgroundAutofill = async (
    initialItem: StoredPromptItem,
    token: number,
    opts: { mode: "create" | "manual"; projectId?: string | null; prefetchedPrefs?: ProfiPrefs },
  ): Promise<void> => {
    const id = initialItem.id;
    const expectedPrompt = initialItem.prompt;
    const mode = opts.mode;
    const isStale = () => disposed || activeTokens.get(id) !== token;

    const markFailedSafe = async () => {
      await promptsRepo.setAutofillFailed(id, expectedPrompt).catch(() => {
        bb.log.warn(`[prompts.autofill] mark-failed-error id=${id}`);
      });
    };

    try {
      if (isStale()) return;

      let prefs: ProfiPrefs;
      if (opts.prefetchedPrefs) {
        prefs = opts.prefetchedPrefs;
      } else {
        try {
          prefs = await getPrefs();
        } catch (err) {
          bb.log.warn(
            `[prompts.autofill] prefs-read-failed id=${id} error=${err instanceof Error ? err.message : String(err)}`,
          );
          if (!isStale()) {
            await markFailedSafe();
            releaseToken(id, token);
          }
          return;
        }
      }

      if (isStale()) return;
      // Reuse the exact fast model setting used by Role Scout & glossary (no separate setting).
      if (!prefs.glossaryProviderId || !prefs.glossaryModel) {
        bb.log.debug(`[prompts.autofill] skip-no-fast-model id=${id}`);
        releaseToken(id, token);
        return;
      }

      // Re-verify the prompt wasn't deleted, edited, or manually filled before worker creation.
      const beforeProject = await promptsRepo.getById(id).catch(() => null);
      if (isStale() || !beforeProject || beforeProject.prompt !== expectedPrompt) {
        releaseToken(id, token);
        return;
      }
      const beforeNeeds = getNeededFields(beforeProject, mode);
      if (!beforeNeeds.needsTitle && !beforeNeeds.needsCategory && !beforeNeeds.needsNote) {
        releaseToken(id, token);
        return;
      }

      let resolvedProjectId = "";
      try {
        resolvedProjectId = await mainThreadReader.resolveFallbackProjectId(
          opts.projectId?.trim() || null,
        );
      } catch {
        resolvedProjectId = "";
      }
      if (isStale()) return;
      if (!resolvedProjectId) {
        bb.log.warn(`[prompts.autofill] skip-no-project id=${id}`);
        await markFailedSafe();
        releaseToken(id, token);
        return;
      }

      const allPrompts = await promptsRepo.list().catch(() => []);
      if (isStale()) return;
      const latestItem = allPrompts.find((it) => it.id === id) ?? null;
      if (!latestItem || latestItem.prompt !== expectedPrompt) {
        releaseToken(id, token);
        return;
      }
      const { needsTitle, needsCategory, needsNote } = getNeededFields(latestItem, mode);
      if (!needsTitle && !needsCategory && !needsNote) {
        releaseToken(id, token);
        return;
      }

      const existingCategories = collectExistingCategories(allPrompts, id);
      const workerPrompt = buildPromptAutofillWorkerPrompt({
        prompt: latestItem.prompt,
        existingCategories,
      });

      const expectedTempTitle = latestItem.titleIsTemporary ? latestItem.title : null;
      const expectedCategory = latestItem.category;
      const allowDefaultCategory = mode === "manual";

      bb.log.debug(
        `[prompts.autofill] spawn id=${id} mode=${mode} fields=${[
          needsTitle ? "title" : "",
          needsCategory ? "category" : "",
          needsNote ? "note" : "",
        ]
          .filter(Boolean)
          .join(",")} categories=${existingCategories.length}`,
      );

      await workerRunner.spawn({
        jobKey: `${JOB_KEY_PREFIX}${id}`,
        projectId: resolvedProjectId,
        environment: { type: "project-default" },
        providerId: prefs.glossaryProviderId,
        model: prefs.glossaryModel,
        reasoningLevel: prefs.glossaryReasoningLevel || "low",
        title: `${PROMPT_AUTOFILL_TITLE_PREFIX}${id.slice(-10)}`,
        pluginMetadata: {
          role: PROMPT_AUTOFILL_ROLE,
          promptId: id,
        },
        prompt: workerPrompt,
        timeoutMs,
        replaceExisting: true,
        onSuccess: async (lastAssistantText) => {
          if (isStale()) return;
          const parsed = parsePromptAutofillOutput(lastAssistantText, existingCategories);
          const hasApplicableField =
            Boolean(parsed) &&
            ((needsTitle && Boolean(parsed?.title)) ||
              (needsCategory && Boolean(parsed?.category)) ||
              (needsNote && Boolean(parsed?.note)));
          if (!parsed || !hasApplicableField) {
            bb.log.warn(`[prompts.autofill] malformed-output id=${id}`);
            await markFailedSafe();
            return;
          }
          const applied = await promptsRepo
            .applyAutofill(id, {
              expectedPrompt,
              expectedTempTitle,
              expectedCategory,
              allowDefaultCategory,
              ...(needsTitle && parsed.title ? { title: parsed.title } : {}),
              ...(needsCategory && parsed.category ? { category: parsed.category } : {}),
              ...(needsNote && parsed.note ? { note: parsed.note } : {}),
            })
            .catch(() => null);
          bb.log.debug(`[prompts.autofill] applied id=${id} updated=${Boolean(applied)}`);
        },
        onError: async (reason) => {
          if (isStale()) return;
          bb.log.warn(`[prompts.autofill] failed id=${id} reason=${reason}`);
          await markFailedSafe();
        },
        onFinally: () => {
          releaseToken(id, token);
        },
      });

      if (isStale()) {
        workerRunner.cancelByKey(`${JOB_KEY_PREFIX}${id}`, "stale-after-spawn");
      }
    } catch (err) {
      bb.log.warn(
        `[prompts.autofill] spawn-failed id=${id} error=${err instanceof Error ? err.message : String(err)}`,
      );
      if (!isStale()) {
        await markFailedSafe();
        releaseToken(id, token);
      }
    }
  };

  const scheduleAutofill: PromptAutofillService["scheduleAutofill"] = (item, opts) => {
    if (disposed) return item;
    const mode = opts?.mode ?? "create";
    const { needsTitle, needsCategory, needsNote } = getNeededFields(item, mode);
    if (!needsTitle && !needsCategory && !needsNote) {
      return decorateItem(item);
    }
    if (activeTokens.has(item.id)) {
      return decorateItem(item);
    }
    const token = ++nextToken;
    activeTokens.set(item.id, token);
    notifyPromptsChanged();
    void runBackgroundAutofill(item, token, { mode, projectId: opts?.projectId });
    return decorateItem(item);
  };

  const triggerAutofill: PromptAutofillService["triggerAutofill"] = async (id, opts) => {
    if (disposed) {
      return { ok: false, started: false, reason: "not-found" };
    }
    // Synchronous double-click / concurrent trigger guard BEFORE any await.
    if (activeTokens.has(id)) {
      const current = await promptsRepo.getById(id).catch(() => null);
      return {
        ok: true,
        started: false,
        reason: "already-pending",
        ...(current ? { item: decorateItem(current) } : {}),
      };
    }

    const token = ++nextToken;
    activeTokens.set(id, token);
    const mode = opts?.mode ?? "manual";

    let item: StoredPromptItem | null;
    try {
      item = await promptsRepo.getById(id);
    } catch {
      releaseToken(id, token, false);
      return { ok: false, started: false, reason: "not-found" };
    }
    if (disposed || activeTokens.get(id) !== token) {
      return { ok: false, started: false };
    }
    if (!item) {
      releaseToken(id, token, false);
      return { ok: false, started: false, reason: "not-found" };
    }

    const { needsTitle, needsCategory, needsNote } = getNeededFields(item, mode);
    if (!needsTitle && !needsCategory && !needsNote) {
      releaseToken(id, token, false);
      return { ok: true, started: false, reason: "nothing-to-fill", item: decorateItem(item) };
    }

    let prefs: ProfiPrefs;
    try {
      prefs = await getPrefs();
    } catch {
      releaseToken(id, token, false);
      await promptsRepo.setAutofillFailed(id, item.prompt).catch(() => undefined);
      const latest = (await promptsRepo.getById(id).catch(() => null)) ?? item;
      return { ok: false, started: false, item: decorateItem(latest) };
    }
    if (disposed || activeTokens.get(id) !== token) {
      return { ok: false, started: false };
    }

    if (!prefs.glossaryProviderId || !prefs.glossaryModel) {
      bb.log.debug(`[prompts.autofill] skip-no-fast-model id=${id}`);
      releaseToken(id, token, false);
      return { ok: false, started: false, reason: "no-fast-model", item: decorateItem(item) };
    }

    notifyPromptsChanged();
    void runBackgroundAutofill(item, token, {
      mode,
      projectId: opts?.projectId,
      prefetchedPrefs: prefs,
    });
    return { ok: true, started: true, item: decorateItem(item) };
  };

  return {
    isPending: (id) => activeTokens.has(id),
    decorateItem,
    decorateList,
    scheduleAutofill,
    triggerAutofill,
    cancel,
    dispose: () => {
      disposed = true;
      for (const id of [...activeTokens.keys()]) {
        workerRunner.cancelByKey(`${JOB_KEY_PREFIX}${id}`, "disposed");
      }
      activeTokens.clear();
    },
  };
}
