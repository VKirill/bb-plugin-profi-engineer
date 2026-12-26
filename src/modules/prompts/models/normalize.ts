import type { PromptSource, SavePromptInput, StoredPromptItem } from "./types.ts";

export const PROMPTS_KEY = "prompts:v1";
export const MAX_PROMPTS_ITEMS = 300;
export const DEFAULT_PROMPT_CATEGORY = "Общее";

const MAX_TITLE_LEN = 120;
const MAX_CATEGORY_LEN = 48;
const MAX_NOTE_LEN = 240;
const MAX_PROMPT_LEN = 16_000;

export function normalizePromptKey(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

export function clampText(value: string | undefined | null, maxLen: number): string {
  const clean = (value ?? "").trim();
  return clean.length > maxLen ? clean.slice(0, maxLen).trim() : clean;
}

export function normalizePromptSource(raw: unknown): PromptSource {
  return raw === "agent" ? "agent" : "user";
}

export function normalizeStoredPrompt(raw: unknown): StoredPromptItem | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === "string" ? obj.id.trim() : "";
  const title = clampText(typeof obj.title === "string" ? obj.title : "", MAX_TITLE_LEN);
  const prompt = clampText(typeof obj.prompt === "string" ? obj.prompt : "", MAX_PROMPT_LEN);
  if (!id || !title || !prompt) return null;

  const category =
    clampText(typeof obj.category === "string" ? obj.category : "", MAX_CATEGORY_LEN) ||
    DEFAULT_PROMPT_CATEGORY;
  const note = clampText(typeof obj.note === "string" ? obj.note : "", MAX_NOTE_LEN);
  const pinned = obj.pinned === true;
  const source = normalizePromptSource(obj.source);
  const usedCount =
    typeof obj.usedCount === "number" && Number.isFinite(obj.usedCount) && obj.usedCount >= 0
      ? Math.floor(obj.usedCount)
      : 0;
  const now = Date.now();
  const createdAt =
    typeof obj.createdAt === "number" && Number.isFinite(obj.createdAt) ? obj.createdAt : now;
  const updatedAt =
    typeof obj.updatedAt === "number" && Number.isFinite(obj.updatedAt) ? obj.updatedAt : createdAt;

  return {
    id,
    title,
    prompt,
    category,
    ...(note ? { note } : {}),
    pinned,
    source,
    usedCount,
    createdAt,
    updatedAt,
  };
}

export function sortPrompts(items: readonly StoredPromptItem[]): StoredPromptItem[] {
  return [...items].sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
    return b.usedCount - a.usedCount;
  });
}

export function normalizePromptsList(raw: unknown): StoredPromptItem[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const valid: StoredPromptItem[] = [];
  for (const item of raw) {
    const norm = normalizeStoredPrompt(item);
    if (!norm || seen.has(norm.id)) continue;
    seen.add(norm.id);
    valid.push(norm);
  }
  return sortPrompts(valid).slice(0, MAX_PROMPTS_ITEMS);
}

export function upsertPromptInList(
  existing: readonly StoredPromptItem[],
  input: SavePromptInput,
  opts: { now: number; createId: () => string },
): { items: StoredPromptItem[]; saved: StoredPromptItem; created: boolean } {
  const title = clampText(input.title, MAX_TITLE_LEN);
  const prompt = clampText(input.prompt, MAX_PROMPT_LEN);
  if (!title) throw new Error("Prompt title is required.");
  if (!prompt) throw new Error("Prompt text is required.");

  const category = clampText(input.category, MAX_CATEGORY_LEN) || DEFAULT_PROMPT_CATEGORY;
  const note = clampText(input.note, MAX_NOTE_LEN);
  const list = [...existing];

  const targetId = input.id?.trim();
  let idx = targetId ? list.findIndex((it) => it.id === targetId) : -1;

  // When agent saves without explicit ID, update existing prompt with the exact same normalized title
  // so repeated agent suggestions stay deduplicated.
  if (idx < 0 && !targetId && input.source === "agent") {
    const key = normalizePromptKey(title);
    idx = list.findIndex((it) => normalizePromptKey(it.title) === key);
  }

  if (idx >= 0) {
    const prev = list[idx];
    const updated: StoredPromptItem = {
      ...prev,
      title,
      prompt,
      category: input.category !== undefined ? category : prev.category,
      ...(input.note !== undefined ? (note ? { note } : {}) : prev.note ? { note: prev.note } : {}),
      pinned: input.pinned !== undefined ? input.pinned : prev.pinned,
      source: input.source ?? prev.source,
      updatedAt: opts.now,
    };
    if (input.note !== undefined && !note) {
      delete updated.note;
    }
    list[idx] = updated;
    return {
      items: sortPrompts(list).slice(0, MAX_PROMPTS_ITEMS),
      saved: updated,
      created: false,
    };
  }

  const createdItem: StoredPromptItem = {
    id: targetId || opts.createId(),
    title,
    prompt,
    category,
    ...(note ? { note } : {}),
    pinned: input.pinned === true,
    source: normalizePromptSource(input.source),
    usedCount: 0,
    createdAt: opts.now,
    updatedAt: opts.now,
  };
  list.unshift(createdItem);
  return {
    items: sortPrompts(list).slice(0, MAX_PROMPTS_ITEMS),
    saved: createdItem,
    created: true,
  };
}

export function filterPrompts(
  items: readonly StoredPromptItem[],
  opts: { query?: string; category?: string; defaultCategory?: string },
): StoredPromptItem[] {
  const q = (opts.query ?? "").trim().toLowerCase();
  const cat = (opts.category ?? "all").trim();
  const fallbackCat = opts.defaultCategory || DEFAULT_PROMPT_CATEGORY;
  return items.filter((it) => {
    const itemCat = it.category.trim() || fallbackCat;
    if (cat !== "all" && itemCat !== cat) return false;
    if (!q) return true;
    return (
      it.title.toLowerCase().includes(q) ||
      it.prompt.toLowerCase().includes(q) ||
      (it.note?.toLowerCase().includes(q) ?? false) ||
      itemCat.toLowerCase().includes(q)
    );
  });
}
