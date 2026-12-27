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
    bb.rpc.experimental_invalidate(["prompts"]);
    bb.realtime.publish(PROMPTS_CHANGED_EVENT, { pending: activeTokens.size });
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

  const triggerAutofill: PromptAutofillService["triggerAutofill"] = async (id, opts) => {
    if (disposed) {
      return { ok: false, started: false, reason: "not-found" };
    }
    const mode = opts?.mode ?? "manual";
    const item = await promptsRepo.getById(id);
    if (!item) {
      return { ok: false, started: false, reason: "not-found" };
    }

    const needsTitle = item.titleIsTemporary === true;
    const needsCategory =
      item.categoryIsDefault === true ||
      (mode === "manual" && isDefaultPromptCategory(item.category));
    const needsNote = !item.note?.trim();

    if (!needsTitle && !needsCategory && !needsNote) {
      return { ok: true, started: false, reason: "nothing-to-fill", item: decorateItem(item) };
    }

    const prefs = await getPrefs();
    // Reuse the exact fast model setting used by Role Scout & glossary (no separate setting).
    if (!prefs.glossaryProviderId || !prefs.glossaryModel) {
      bb.log.debug(`[prompts.autofill] skip-no-fast-model id=${id}`);
      return { ok: false, started: false, reason: "no-fast-model", item: decorateItem(item) };
    }

    let resolvedProjectId = "";
    try {
      resolvedProjectId = await mainThreadReader.resolveFallbackProjectId(
        opts?.projectId?.trim() || null,
      );
    } catch {
      resolvedProjectId = "";
    }
    if (!resolvedProjectId) {
      bb.log.warn(`[prompts.autofill] skip-no-project id=${id}`);
      await promptsRepo.setAutofillFailed(id, item.prompt);
      const latest = (await promptsRepo.getById(id)) ?? item;
      return { ok: false, started: false, reason: "no-project", item: decorateItem(latest) };
    }

    const allPrompts = await promptsRepo.list();
    const existingCategories = collectExistingCategories(allPrompts, id);
    const workerPrompt = buildPromptAutofillWorkerPrompt({
      prompt: item.prompt,
      existingCategories,
    });

    const expectedPrompt = item.prompt;
    const expectedTempTitle = item.titleIsTemporary ? item.title : null;
    const expectedCategory = item.category;
    const allowDefaultCategory = mode === "manual";
    const token = ++nextToken;
    activeTokens.set(id, token);
    notifyPromptsChanged();

    bb.log.debug(
      `[prompts.autofill] spawn id=${id} mode=${mode} fields=${[
        needsTitle ? "title" : "",
        needsCategory ? "category" : "",
        needsNote ? "note" : "",
      ]
        .filter(Boolean)
        .join(",")} categories=${existingCategories.length}`,
    );

    try {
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
          if (disposed || activeTokens.get(id) !== token) return;
          const parsed = parsePromptAutofillOutput(lastAssistantText, existingCategories);
          const hasApplicableField =
            Boolean(parsed) &&
            ((needsTitle && Boolean(parsed?.title)) ||
              (needsCategory && Boolean(parsed?.category)) ||
              (needsNote && Boolean(parsed?.note)));
          if (!parsed || !hasApplicableField) {
            bb.log.warn(`[prompts.autofill] malformed-output id=${id}`);
            await promptsRepo.setAutofillFailed(id, expectedPrompt);
            return;
          }
          const applied = await promptsRepo.applyAutofill(id, {
            expectedPrompt,
            expectedTempTitle,
            expectedCategory,
            allowDefaultCategory,
            ...(needsTitle && parsed.title ? { title: parsed.title } : {}),
            ...(needsCategory && parsed.category ? { category: parsed.category } : {}),
            ...(needsNote && parsed.note ? { note: parsed.note } : {}),
          });
          bb.log.debug(
            `[prompts.autofill] applied id=${id} updated=${Boolean(applied)}`,
          );
        },
        onError: async (reason) => {
          if (disposed || activeTokens.get(id) !== token) return;
          bb.log.warn(`[prompts.autofill] failed id=${id} reason=${reason}`);
          await promptsRepo.setAutofillFailed(id, expectedPrompt);
        },
        onFinally: () => {
          if (activeTokens.get(id) === token) {
            activeTokens.delete(id);
            if (!disposed) {
              notifyPromptsChanged();
            }
          }
        },
      });
    } catch (err) {
      if (activeTokens.get(id) === token) {
        activeTokens.delete(id);
      }
      bb.log.warn(
        `[prompts.autofill] spawn-failed id=${id} error=${err instanceof Error ? err.message : String(err)}`,
      );
      await promptsRepo.setAutofillFailed(id, expectedPrompt);
      if (!disposed) {
        notifyPromptsChanged();
      }
      const latest = (await promptsRepo.getById(id)) ?? item;
      return { ok: false, started: false, item: decorateItem(latest) };
    }

    const latest = (await promptsRepo.getById(id)) ?? item;
    return { ok: true, started: true, item: decorateItem(latest) };
  };

  return {
    isPending: (id) => activeTokens.has(id),
    decorateItem,
    decorateList,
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
