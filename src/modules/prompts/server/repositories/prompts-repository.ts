import crypto from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { PROMPTS_CHANGED_EVENT } from "../../../../events.ts";
import {
  MAX_CATEGORY_LEN,
  MAX_NOTE_LEN,
  MAX_TITLE_LEN,
  PROMPTS_KEY,
  clampText,
  isDefaultPromptCategory,
  normalizePromptsList,
  sortPrompts,
  upsertPromptInList,
} from "../../models/normalize.ts";
import type { SavePromptInput, StoredPromptItem } from "../../models/types.ts";

export interface ApplyPromptAutofillInput {
  expectedPrompt: string;
  expectedTempTitle?: string | null;
  expectedCategory?: string | null;
  allowDefaultCategory?: boolean;
  title?: string;
  category?: string;
  note?: string;
}

export interface PromptsRepository {
  list(): Promise<StoredPromptItem[]>;
  getById(id: string): Promise<StoredPromptItem | null>;
  save(input: SavePromptInput): Promise<{ item: StoredPromptItem; created: boolean; prev: StoredPromptItem | null }>;
  remove(id: string): Promise<boolean>;
  togglePinned(id: string, pinned: boolean): Promise<boolean>;
  recordUse(id: string): Promise<boolean>;
  applyAutofill(id: string, patch: ApplyPromptAutofillInput): Promise<StoredPromptItem | null>;
  setAutofillFailed(id: string, expectedPrompt: string): Promise<boolean>;
}

export function createPromptsRepository(bb: BbPluginApi): PromptsRepository {
  let cache: StoredPromptItem[] | null = null;
  let queue: Promise<unknown> = Promise.resolve();

  function enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = queue.then(fn, fn);
    queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async function readAll(): Promise<StoredPromptItem[]> {
    if (cache) return cache;
    const raw = await bb.storage.kv.get<unknown>(PROMPTS_KEY);
    cache = normalizePromptsList(raw);
    return cache;
  }

  async function writeAll(items: StoredPromptItem[]): Promise<void> {
    const normalized = sortPrompts(items);
    cache = normalized;
    await bb.storage.kv.set(PROMPTS_KEY, normalized);
    bb.rpc.experimental_invalidate(["prompts"]);
    bb.realtime.publish(PROMPTS_CHANGED_EVENT, { count: normalized.length });
  }

  return {
    list: () => readAll(),

    getById: async (id) => {
      const current = await readAll();
      return current.find((it) => it.id === id) ?? null;
    },

    save: (input) =>
      enqueue(async () => {
        const current = await readAll();
        const targetId = input.id?.trim();
        const prev = targetId ? current.find((it) => it.id === targetId) ?? null : null;
        const { items, saved, created } = upsertPromptInList(current, input, {
          now: Date.now(),
          createId: () => `prm_${crypto.randomBytes(6).toString("hex")}`,
        });
        await writeAll(items);
        return { item: saved, created, prev };
      }),

    remove: (id) =>
      enqueue(async () => {
        const current = await readAll();
        const next = current.filter((it) => it.id !== id);
        if (next.length === current.length) return false;
        await writeAll(next);
        return true;
      }),

    togglePinned: (id, pinned) =>
      enqueue(async () => {
        const current = await readAll();
        let changed = false;
        const next = current.map((it) => {
          if (it.id !== id) return it;
          changed = true;
          return { ...it, pinned, updatedAt: Date.now() };
        });
        if (!changed) return false;
        await writeAll(next);
        return true;
      }),

    recordUse: (id) =>
      enqueue(async () => {
        const current = await readAll();
        let changed = false;
        const next = current.map((it) => {
          if (it.id !== id) return it;
          changed = true;
          return { ...it, usedCount: (it.usedCount || 0) + 1 };
        });
        if (!changed) return false;
        await writeAll(next);
        return true;
      }),

    applyAutofill: (id, patch) =>
      enqueue(async () => {
        const current = await readAll();
        const idx = current.findIndex((it) => it.id === id);
        // Never resurrect a deleted prompt.
        if (idx < 0) return null;
        const prev = current[idx]!;
        // Discard stale metadata if the prompt text itself changed while the worker ran.
        if (prev.prompt !== patch.expectedPrompt) return null;

        const cleanTitle = clampText(patch.title, MAX_TITLE_LEN);
        const cleanCategory = clampText(patch.category, MAX_CATEGORY_LEN);
        const cleanNote = clampText(patch.note, MAX_NOTE_LEN);

        const canApplyTitle =
          Boolean(cleanTitle) &&
          prev.titleIsTemporary === true &&
          (patch.expectedTempTitle == null || prev.title === patch.expectedTempTitle);

        const canApplyCategory =
          Boolean(cleanCategory) &&
          (prev.categoryIsDefault === true ||
            (patch.allowDefaultCategory === true &&
              isDefaultPromptCategory(prev.category) &&
              (patch.expectedCategory == null || prev.category === patch.expectedCategory)));

        const canApplyNote = Boolean(cleanNote) && !prev.note?.trim();

        const nextTitle = canApplyTitle ? cleanTitle : prev.title;
        const nextTitleIsTemporary = canApplyTitle ? false : prev.titleIsTemporary === true;
        const nextCategory = canApplyCategory ? cleanCategory : prev.category;
        const nextCategoryIsDefault = canApplyCategory ? false : prev.categoryIsDefault === true;
        const nextNote = canApplyNote ? cleanNote : prev.note ?? "";

        const updated: StoredPromptItem = {
          id: prev.id,
          title: nextTitle,
          prompt: prev.prompt,
          category: nextCategory,
          ...(nextNote ? { note: nextNote } : {}),
          pinned: prev.pinned,
          source: prev.source,
          usedCount: prev.usedCount,
          ...(nextTitleIsTemporary ? { titleIsTemporary: true } : {}),
          ...(nextCategoryIsDefault ? { categoryIsDefault: true } : {}),
          createdAt: prev.createdAt,
          updatedAt: Date.now(),
        };

        const next = [...current];
        next[idx] = updated;
        await writeAll(next);
        return updated;
      }),

    setAutofillFailed: (id, expectedPrompt) =>
      enqueue(async () => {
        const current = await readAll();
        const idx = current.findIndex((it) => it.id === id);
        if (idx < 0) return false;
        const prev = current[idx]!;
        if (prev.prompt !== expectedPrompt) return false;
        if (prev.autofillStatus === "failed") return true;
        const updated: StoredPromptItem = {
          ...prev,
          autofillStatus: "failed",
        };
        const next = [...current];
        next[idx] = updated;
        await writeAll(next);
        return true;
      }),
  };
}
