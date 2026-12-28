/**
 * Pure state helpers for exact main-composer targeting, Live Call draft preservation,
 * manual-edit safety, and idempotent note submission — shared by `app.tsx`, `cards.tsx`, and tests.
 */

export const PROFI_DRAFT_KEY_PREFIX = "profi-engineer:";

export interface ComposerSlotLike {
  key: string;
  scope: { kind: "thread"; threadId: string } | { kind: string; threadId?: string };
}

/**
 * Finds the left/main composer pinned strictly to `mainThreadId` when specified
 * (never falls back to an unrelated thread when the target composer is absent).
 * Legacy cards without `mainThreadId` (`undefined`) fall back only when there is
 * a single unambiguous non-companion composer.
 */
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
    return candidates.find((c) => c.scope.kind === "thread" && c.scope.threadId === mainThreadId) ?? null;
  }

  if (mainThreadId === null) {
    return candidates.find((c) => c.scope.kind === "new-thread") ?? null;
  }

  // Legacy cards without mainThreadId (undefined): allow fallback only when unambiguous.
  if (candidates.length === 1) {
    return candidates[0] ?? null;
  }
  const threadCandidates = candidates.filter((c) => c.scope.kind === "thread");
  if (threadCandidates.length === 1) {
    return threadCandidates[0] ?? null;
  }
  const newThreadCandidates = candidates.filter((c) => c.scope.kind === "new-thread");
  if (newThreadCandidates.length === 1 && threadCandidates.length === 0) {
    return newThreadCandidates[0] ?? null;
  }
  return null;
}

/**
 * Wraps agent-generated mockupHtml in a clean edge-to-edge HTML reset document
 * (zero 8px browser body margin, zero scrollbars, stripped <script> tags).
 */
export function wrapMockupHtml(raw: string): string {
  const clean = raw.replace(/<script\b[\s\S]*?<\/script>/gi, "").trim();
  const resetCss =
    "<style>html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;}*,*::before,*::after{box-sizing:border-box;}</style>";
  if (/^<!doctype\s+html/i.test(clean) || /^<html[\s>]/i.test(clean)) {
    if (/<head[\s>]/i.test(clean)) {
      return clean.replace(/<head([^>]*)>/i, `<head$1>${resetCss}`);
    }
    return clean.replace(/<body([^>]*)>/i, `<head>${resetCss}</head><body$1>`);
  }
  return `<!doctype html><html><head><meta charset="utf-8">${resetCss}</head><body>${clean}</body></html>`;
}

export interface LiveComposerLike {
  text?: string | null;
  replace: (text: string) => void;
  submit: () => Promise<void>;
}

const EMPTY_SUBMIT_RACE_RE = /type a message|empty|пуст/i;

function defaultWaitFrame(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => setTimeout(resolve, 16));
    } else {
      setTimeout(resolve, 16);
    }
  });
}

/**
 * Waits for BB's host composer React state to commit after `replace()` before calling `submit()`.
 * Calling `submit()` on the exact same tick as `replace()` reads the pre-commit empty/stale draft
 * snapshot and rejects with `"Type a message first."` (or submits the stale previous draft).
 */
export async function submitComposerAfterReplace(
  getComposer: () => Pick<LiveComposerLike, "text" | "submit"> | null,
  expectedText: string,
  opts?: {
    maxWaitMs?: number;
    waitStep?: () => Promise<void>;
    experimentalData?: Record<string, unknown>;
  },
): Promise<void> {
  const target = expectedText.trim();
  const maxWaitMs = opts?.maxWaitMs ?? 500;
  const waitStep = opts?.waitStep ?? defaultWaitFrame;
  const deadline = Date.now() + maxWaitMs;

  const invokeSubmit = (composer: Pick<LiveComposerLike, "text" | "submit">): Promise<void> => {
    if (opts?.experimentalData !== undefined) {
      return (
        composer.submit as (options?: { experimental_data?: Record<string, unknown> }) => Promise<void>
      )({ experimental_data: opts.experimentalData });
    }
    return composer.submit();
  };

  let current = getComposer();
  if (!current) {
    throw new Error("Main chat composer is not mounted.");
  }

  let waited = false;
  while (target.length > 0 && (current.text ?? "").trim() !== target && Date.now() < deadline) {
    waited = true;
    await waitStep();
    current = getComposer();
    if (!current) {
      throw new Error("Main chat composer unmounted before submit.");
    }
  }

  // If the text just flipped after waiting, give BB's composer one extra frame to sync its send closure.
  if (waited) {
    await waitStep();
    current = getComposer();
    if (!current) {
      throw new Error("Main chat composer unmounted before submit.");
    }
  }

  try {
    await invokeSubmit(current);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!EMPTY_SUBMIT_RACE_RE.test(msg)) {
      throw err;
    }
    await waitStep();
    await waitStep();
    const fresh = getComposer();
    if (!fresh) throw err;
    await invokeSubmit(fresh);
  }
}

export interface LiveDraftState {
  /** User's original composer text captured before the current AI drafting sequence. */
  originalUserDraft: string | null;
  /** Last prompt inserted by the AI into the composer. */
  lastInsertedPrompt: string | null;
  /** ID of the single currently active unsent voice draft note whose text is live in the composer. */
  activeNoteId: string | null;
}

export interface LiveActionResult {
  ok: boolean;
  message: string;
  submittedText?: string;
}

export function createInitialLiveDraftState(): LiveDraftState {
  return { originalUserDraft: null, lastInsertedPrompt: null, activeNoteId: null };
}

/**
 * Reconciles draft state with the live composer text: if the composer became empty
 * after an AI insertion (e.g. user clicked BB's native Send button or cleared it),
 * treat the active AI draft as completed and clear activeNoteId/undo state.
 */
export function reconcileDraftStateWithComposer(
  state: LiveDraftState,
  composerText: string,
): LiveDraftState {
  if (state.lastInsertedPrompt !== null && composerText.trim().length === 0) {
    return createInitialLiveDraftState();
  }
  return state;
}

/**
 * Inserts a non-empty AI-generated draft into the composer while preserving the user's
 * original pre-AI text across consecutive AI updates. If the user manually changed or
 * cleared the composer since `lastInsertedPrompt`, the current text becomes the new
 * undo point so manual user text is never lost.
 */
export function applyAiDraftToComposer(
  state: LiveDraftState,
  composer: LiveComposerLike | null,
  prompt: string,
  noteId?: string,
): { nextState: LiveDraftState; result: LiveActionResult } {
  const cleanPrompt = prompt.trim();
  if (!cleanPrompt) {
    return {
      nextState: state,
      result: {
        ok: false,
        message: "Error: empty prompt rejected; existing composer text was NOT modified.",
      },
    };
  }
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
  // Preserve originalUserDraft across consecutive AI revisions (when composer still holds
  // lastInsertedPrompt). If no previous AI draft is active or the user replaced it with
  // fresh text after submitting/clearing, capture the current text as the new undo point.
  const isConsecutiveAiUpdate =
    state.originalUserDraft !== null &&
    state.lastInsertedPrompt !== null &&
    currentText === state.lastInsertedPrompt;

  const originalUserDraft = isConsecutiveAiUpdate ? state.originalUserDraft : currentText;

  composer.replace(cleanPrompt);
  return {
    nextState: {
      originalUserDraft,
      lastInsertedPrompt: cleanPrompt,
      activeNoteId: noteId ?? state.activeNoteId,
    },
    result: {
      ok: true,
      message: "Prompt inserted into the left composer for review (user draft preserved for undo).",
    },
  };
}

/**
 * Submits the active voice draft (preserving manual edits made in the left composer)
 * or a direct voice `send_to_main_chat` prompt. Refuses to submit if `preserveComposerEdits`
 * is true and the composer is empty (user already sent or cleared it) or if the note
 * is no longer the active note.
 */
export async function submitLivePrompt(
  state: LiveDraftState,
  composer: LiveComposerLike | null,
  prompt: string,
  opts: { preserveComposerEdits: boolean; noteId?: string },
): Promise<{ nextState: LiveDraftState; result: LiveActionResult }> {
  const cleanPrompt = prompt.trim();
  if (!opts.preserveComposerEdits && !cleanPrompt) {
    return {
      nextState: state,
      result: {
        ok: false,
        message: "Error: empty prompt rejected; nothing was sent.",
      },
    };
  }
  if (!composer) {
    return {
      nextState: state,
      result: {
        ok: false,
        message: "Error: main chat composer is not mounted on screen; prompt was NOT sent.",
      },
    };
  }

  if (opts.preserveComposerEdits && opts.noteId && state.activeNoteId !== opts.noteId) {
    return {
      nextState: state,
      result: {
        ok: false,
        message: "Этот черновик уже не активен в поле ввода — сначала подставьте его обратно.",
      },
    };
  }

  const currentText = (composer.text ?? "").trim();
  if (opts.preserveComposerEdits && currentText.length === 0) {
    return {
      nextState: createInitialLiveDraftState(),
      result: {
        ok: false,
        message: "Поле ввода слева уже пустое (возможно, сообщение уже отправлено).",
      },
    };
  }

  const textToSend = opts.preserveComposerEdits ? (composer.text ?? "") : cleanPrompt;
  const originalUserDraft =
    state.originalUserDraft === null ? (composer.text ?? "") : state.originalUserDraft;

  if (!opts.preserveComposerEdits) {
    composer.replace(textToSend);
  }

  try {
    if (!opts.preserveComposerEdits) {
      await submitComposerAfterReplace(() => composer, textToSend);
    } else {
      await composer.submit();
    }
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
        activeNoteId: opts.noteId ?? state.activeNoteId,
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
