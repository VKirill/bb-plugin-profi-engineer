import type { PromptDraftFormState, PromptSource, SavePromptInput, StoredPromptItem } from "./types.ts";

export const PROMPTS_KEY = "prompts:v1";
export const MAX_PROMPTS_ITEMS = 300;
export const DEFAULT_PROMPT_CATEGORY = "Общее";

export const MAX_TITLE_LEN = 120;
export const MAX_CATEGORY_LEN = 48;
export const MAX_NOTE_LEN = 240;
export const MAX_PROMPT_LEN = 16_000;

const TEMP_TITLE_MAX_WORDS = 6;
const TEMP_TITLE_MAX_LEN = 56;
const DEFAULT_CATEGORY_KEYS = new Set(["общее", "general"]);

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

export function isDefaultPromptCategory(category: string | undefined | null): boolean {
  const key = normalizePromptKey(category ?? "");
  return !key || DEFAULT_CATEGORY_KEYS.has(key);
}

/**
 * Derives a short readable temporary title from the first words of the prompt text.
 */
export function deriveTemporaryPromptTitle(prompt: string): string {
  const cleaned = prompt
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/^[#>*\-\s]+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "Промпт";

  const words = cleaned.split(" ").filter(Boolean);
  let candidate = "";
  let truncated = false;
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i]!;
    if (i >= TEMP_TITLE_MAX_WORDS) {
      truncated = true;
      break;
    }
    const next = candidate ? `${candidate} ${word}` : word;
    if (next.length > TEMP_TITLE_MAX_LEN) {
      if (!candidate) {
        candidate = word.slice(0, TEMP_TITLE_MAX_LEN).trimEnd();
      }
      truncated = true;
      break;
    }
    candidate = next;
  }

  candidate = candidate.replace(/[,:;.\-–—!?]+$/, "").trim() || cleaned.slice(0, TEMP_TITLE_MAX_LEN).trim();
  const withEllipsis = truncated ? `${candidate}…` : candidate;
  return clampText(withEllipsis, MAX_TITLE_LEN) || "Промпт";
}

export function canAutofillPrompt(
  item: Pick<StoredPromptItem, "titleIsTemporary" | "categoryIsDefault" | "category" | "note">,
): boolean {
  return Boolean(
    item.titleIsTemporary ||
      item.categoryIsDefault ||
      isDefaultPromptCategory(item.category) ||
      !item.note?.trim(),
  );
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
  const titleIsTemporary = obj.titleIsTemporary === true;
  const categoryIsDefault = obj.categoryIsDefault === true && isDefaultPromptCategory(category);
  // Never restore stale "pending" from disk so plugin reload cannot leave permanent "Filling…" spinners.
  const autofillStatus = obj.autofillStatus === "failed" ? "failed" : undefined;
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
    ...(titleIsTemporary ? { titleIsTemporary: true } : {}),
    ...(categoryIsDefault ? { categoryIsDefault: true } : {}),
    ...(autofillStatus ? { autofillStatus } : {}),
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
  const prompt = clampText(input.prompt, MAX_PROMPT_LEN);
  if (!prompt) throw new Error("Prompt text is required.");

  const rawTitle = clampText(input.title, MAX_TITLE_LEN);
  const rawCategory = clampText(input.category, MAX_CATEGORY_LEN);
  const note = clampText(input.note, MAX_NOTE_LEN);
  const list = [...existing];

  const targetId = input.id?.trim();
  let idx = targetId ? list.findIndex((it) => it.id === targetId) : -1;

  // When agent saves without explicit ID, update existing prompt with the exact same normalized title
  // so repeated agent suggestions stay deduplicated.
  if (idx < 0 && !targetId && input.source === "agent" && rawTitle) {
    const key = normalizePromptKey(rawTitle);
    idx = list.findIndex((it) => normalizePromptKey(it.title) === key);
  }

  if (idx >= 0) {
    const prev = list[idx]!;
    let nextTitle: string;
    let nextTitleIsTemporary: boolean;
    if (input.title === undefined) {
      nextTitle = prev.title;
      nextTitleIsTemporary = Boolean(prev.titleIsTemporary);
    } else if (!rawTitle) {
      nextTitle = deriveTemporaryPromptTitle(prompt);
      nextTitleIsTemporary = true;
    } else if (prev.titleIsTemporary && rawTitle === prev.title) {
      nextTitle = rawTitle;
      nextTitleIsTemporary = true;
    } else {
      nextTitle = rawTitle;
      nextTitleIsTemporary = false;
    }

    let nextCategory: string;
    let nextCategoryIsDefault: boolean;
    if (input.category === undefined) {
      nextCategory = prev.category;
      nextCategoryIsDefault = Boolean(prev.categoryIsDefault);
    } else if (!rawCategory) {
      nextCategory = DEFAULT_PROMPT_CATEGORY;
      nextCategoryIsDefault = true;
    } else if (prev.categoryIsDefault && rawCategory === prev.category && isDefaultPromptCategory(rawCategory)) {
      nextCategory = rawCategory;
      nextCategoryIsDefault = true;
    } else {
      nextCategory = rawCategory;
      nextCategoryIsDefault = false;
    }

    const nextNote = input.note !== undefined ? note : prev.note ?? "";
    const updated: StoredPromptItem = {
      id: prev.id,
      title: nextTitle,
      prompt,
      category: nextCategory,
      ...(nextNote ? { note: nextNote } : {}),
      pinned: input.pinned !== undefined ? input.pinned : prev.pinned,
      source: input.source ?? prev.source,
      usedCount: prev.usedCount,
      ...(nextTitleIsTemporary ? { titleIsTemporary: true } : {}),
      ...(nextCategoryIsDefault ? { categoryIsDefault: true } : {}),
      createdAt: prev.createdAt,
      updatedAt: opts.now,
    };
    list[idx] = updated;
    return {
      items: sortPrompts(list).slice(0, MAX_PROMPTS_ITEMS),
      saved: updated,
      created: false,
    };
  }

  const titleIsTemporary = !rawTitle;
  const title = rawTitle || deriveTemporaryPromptTitle(prompt);
  const categoryIsDefault = !rawCategory;
  const category = rawCategory || DEFAULT_PROMPT_CATEGORY;

  const createdItem: StoredPromptItem = {
    id: targetId || opts.createId(),
    title,
    prompt,
    category,
    ...(note ? { note } : {}),
    pinned: input.pinned === true,
    source: normalizePromptSource(input.source),
    usedCount: 0,
    ...(titleIsTemporary ? { titleIsTemporary: true } : {}),
    ...(categoryIsDefault ? { categoryIsDefault: true } : {}),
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

export function getPromptDisplayCategory(
  item: Pick<StoredPromptItem, "category" | "categoryIsDefault">,
  defaultCategory = DEFAULT_PROMPT_CATEGORY,
): string {
  const trimmed = item.category.trim();
  if (!trimmed || item.categoryIsDefault) {
    return defaultCategory.trim() || DEFAULT_PROMPT_CATEGORY;
  }
  return trimmed;
}

/**
 * Builds the `savePrompt` RPC payload from UI form state.
 * In edit mode, includes optional fields ONLY when the user actually changed them
 * relative to the form's initial values so background autofill results completed
 * while the edit form was open are never overwritten by stale form snapshots.
 */
export function buildPromptSavePayload(
  form: PromptDraftFormState,
  opts?: { projectId?: string | null; autoFill?: boolean },
): SavePromptInput {
  const prompt = form.prompt.trim();
  const title = form.title.trim();
  const category = form.category.trim();
  const note = form.note.trim();

  const payload: SavePromptInput = {
    ...(form.id ? { id: form.id } : {}),
    prompt,
    source: "user",
    ...(opts?.projectId ? { projectId: opts.projectId } : {}),
    ...(opts?.autoFill !== undefined ? { autoFill: opts.autoFill } : {}),
  };

  if (form.id) {
    const initialTitle = (form.initialTitle ?? "").trim();
    const initialCategory = (form.initialCategory ?? "").trim();
    const initialNote = (form.initialNote ?? "").trim();

    if (title !== initialTitle) {
      payload.title = title;
    }
    if (category !== initialCategory) {
      payload.category = category;
    }
    if (note !== initialNote) {
      payload.note = note;
    }
    if (form.initialPinned === undefined || form.pinned !== form.initialPinned) {
      payload.pinned = form.pinned;
    }
  } else {
    payload.pinned = form.pinned;
    if (title) payload.title = title;
    if (category) payload.category = category;
    if (note) payload.note = note;
  }

  return payload;
}

export function filterPrompts(
  items: readonly StoredPromptItem[],
  opts: { query?: string; category?: string; defaultCategory?: string },
): StoredPromptItem[] {
  const q = (opts.query ?? "").trim().toLowerCase();
  const cat = (opts.category ?? "all").trim();
  const fallbackCat = opts.defaultCategory || DEFAULT_PROMPT_CATEGORY;
  return items.filter((it) => {
    const itemCat = getPromptDisplayCategory(it, fallbackCat);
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
