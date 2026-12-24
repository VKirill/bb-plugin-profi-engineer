/**
 * Pure state helpers for Live Call draft preservation, manual-edit safety,
 * and idempotent note submission — shared by `app.tsx` and unit tests.
 */

export const PROFI_DRAFT_KEY_PREFIX = "profi-engineer:";

export interface ComposerSlotLike {
  key: string;
  scope: { kind: "thread"; threadId: string } | { kind: string; threadId?: string };
}

/** Finds the left/main composer pinned to exact `mainThreadId` when available (never the companion's own composer). */
export function selectMainComposer<T extends ComposerSlotLike>(
  composers: readonly T[],
  companionThreadId?: string | null,
  mainThreadId?: string | null,
): T | null {
  const isOwnComposer = (c: T) =>
    c.key.includes(PROFI_DRAFT_KEY_PREFIX) ||
    (c.scope.kind === "thread" && Boolean(companionThreadId) && c.scope.threadId === companionThreadId);

  const candidates = composers.filter((c) => !isOwnComposer(c));
  if (typeof mainThreadId === "string" && mainThreadId) {
    const exact = candidates.find((c) => c.scope.kind === "thread" && c.scope.threadId === mainThreadId);
    if (exact) return exact;
  } else if (mainThreadId === null) {
    const newThread = candidates.find((c) => c.scope.kind === "new-thread");
    if (newThread) return newThread;
  }
  const mainThread = candidates.find((c) => c.scope.kind === "thread");
  if (mainThread) return mainThread;
  const newThread = candidates.find((c) => c.scope.kind === "new-thread");
  if (newThread) return newThread;
  return candidates[0] ?? null;
}

export interface LiveComposerLike {
  text?: string | null;
  replace: (text: string) => void;
  submit: () => Promise<void>;
}

export interface LiveDraftState {
  /** User's original composer text captured ONCE before the first AI insertion. */
  originalUserDraft: string | null;
  /** Last prompt inserted by the AI into the composer. */
  lastInsertedPrompt: string | null;
}

export interface LiveActionResult {
  ok: boolean;
  message: string;
  submittedText?: string;
}

export function createInitialLiveDraftState(): LiveDraftState {
  return { originalUserDraft: null, lastInsertedPrompt: null };
}

/**
 * Inserts an AI-generated draft into the composer while preserving the user's
 * original pre-call text across multiple consecutive AI draft updates.
 */
export function applyAiDraftToComposer(
  state: LiveDraftState,
  composer: LiveComposerLike | null,
  prompt: string,
): { nextState: LiveDraftState; result: LiveActionResult } {
  if (!composer) {
    return {
      nextState: state,
      result: {
        ok: false,
        message: "Error: main chat composer is not mounted on screen; prompt was NOT drafted.",
      },
    };
  }
  const currentText = composer.text ?? "";
  const originalUserDraft = state.originalUserDraft === null ? currentText : state.originalUserDraft;
  composer.replace(prompt);
  return {
    nextState: {
      originalUserDraft,
      lastInsertedPrompt: prompt,
    },
    result: {
      ok: true,
      message: "Prompt inserted into the left composer for review (original user draft preserved for undo).",
    },
  };
}

/**
 * Submits either the live composer text (preserving any manual edits the user
 * made after the AI drafted!) or falls back to `prompt` when the composer is empty
 * or when `preferProvidedPrompt` is true (direct voice `send_to_main_chat`).
 */
export async function submitLivePrompt(
  state: LiveDraftState,
  composer: LiveComposerLike | null,
  prompt: string,
  opts: { preserveComposerEdits: boolean },
): Promise<{ nextState: LiveDraftState; result: LiveActionResult }> {
  if (!composer) {
    return {
      nextState: state,
      result: {
        ok: false,
        message: "Error: main chat composer is not mounted on screen; prompt was NOT sent.",
      },
    };
  }

  const currentText = (composer.text ?? "").trim();
  const originalUserDraft = state.originalUserDraft === null ? (composer.text ?? "") : state.originalUserDraft;

  const textToSend =
    opts.preserveComposerEdits && currentText.length > 0 ? (composer.text ?? "") : prompt;

  if (!opts.preserveComposerEdits || currentText.length === 0) {
    composer.replace(textToSend);
  }

  try {
    await composer.submit();
    return {
      nextState: createInitialLiveDraftState(),
      result: {
        ok: true,
        message: "Prompt submitted to the main working agent on the left.",
        submittedText: textToSend,
      },
    };
  } catch (err) {
    return {
      nextState: {
        originalUserDraft,
        lastInsertedPrompt: textToSend,
      },
      result: {
        ok: false,
        message: `Error: auto-submit failed (${err instanceof Error ? err.message : String(err)}). Prompt was NOT sent.`,
      },
    };
  }
}

export function restoreOriginalUserDraft(
  state: LiveDraftState,
  composer: LiveComposerLike | null,
): { nextState: LiveDraftState; restored: boolean } {
  if (state.originalUserDraft === null || !composer) {
    return { nextState: state, restored: false };
  }
  composer.replace(state.originalUserDraft);
  return {
    nextState: createInitialLiveDraftState(),
    restored: true,
  };
}
