import crypto from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { PROMPTS_CHANGED_EVENT } from "../../../../events.ts";
import {
  PROMPTS_KEY,
  normalizePromptsList,
  sortPrompts,
  upsertPromptInList,
} from "../../models/normalize.ts";
import type { SavePromptInput, StoredPromptItem } from "../../models/types.ts";

export interface PromptsRepository {
  list(): Promise<StoredPromptItem[]>;
  save(input: SavePromptInput): Promise<{ item: StoredPromptItem; created: boolean }>;
  remove(id: string): Promise<boolean>;
  togglePinned(id: string, pinned: boolean): Promise<boolean>;
  recordUse(id: string): Promise<boolean>;
}

export function createPromptsRepository(bb: BbPluginApi): PromptsRepository {
  let cache: StoredPromptItem[] | null = null;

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

    save: async (input) => {
      const current = await readAll();
      const { items, saved, created } = upsertPromptInList(current, input, {
        now: Date.now(),
        createId: () => `prm_${crypto.randomBytes(6).toString("hex")}`,
      });
      await writeAll(items);
      return { item: saved, created };
    },

    remove: async (id) => {
      const current = await readAll();
      const next = current.filter((it) => it.id !== id);
      if (next.length === current.length) return false;
      await writeAll(next);
      return true;
    },

    togglePinned: async (id, pinned) => {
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
    },

    recordUse: async (id) => {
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
    },
  };
}
