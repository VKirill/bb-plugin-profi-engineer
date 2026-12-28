import { useSyncExternalStore } from "react";

export interface CompanionActiveTarget {
  scopeKey: string;
  mainThreadId: string | null;
  projectId: string | null;
  companionTitle?: string | null;
}

export interface PendingCardContinueOffer {
  companionThreadId: string;
  companionTitle: string;
  projectId: string | null;
  sourceScopeKey: string | null;
  cardId: string | null;
  promptPreview: string;
  submitted: boolean;
  submittedAt: number | null;
  createdAt: number;
  expiresAt: number;
}

export const PENDING_CARD_OFFER_TTL_MS = 5 * 60 * 1000;
const PENDING_CARD_OFFER_STORAGE_KEY = "profi-engineer:pending-continue-offer:v1";
const DEFAULT_COMPANION_TITLE = "🔥 Профи Инженер";

const activeTargets = new Map<string, CompanionActiveTarget>();
const listeners = new Set<() => void>();

function emitTargetChange(): void {
  for (const listener of listeners) {
    listener();
  }
}

export function setCompanionTarget(
  companionThreadId: string,
  target: CompanionActiveTarget,
): void {
  if (!companionThreadId) return;
  const prev = activeTargets.get(companionThreadId);
  if (
    prev &&
    prev.scopeKey === target.scopeKey &&
    prev.mainThreadId === target.mainThreadId &&
    prev.projectId === target.projectId &&
    (prev.companionTitle ?? null) === (target.companionTitle ?? null)
  ) {
    return;
  }
  activeTargets.set(companionThreadId, {
    scopeKey: target.scopeKey,
    mainThreadId: target.mainThreadId,
    projectId: target.projectId,
    companionTitle: target.companionTitle ?? null,
  });
  emitTargetChange();
}

export function clearCompanionTarget(
  companionThreadId: string,
  expectedScopeKey?: string,
): void {
  if (!companionThreadId) return;
  const prev = activeTargets.get(companionThreadId);
  if (!prev) return;
  if (expectedScopeKey !== undefined && prev.scopeKey !== expectedScopeKey) {
    return;
  }
  activeTargets.delete(companionThreadId);
  emitTargetChange();
}

export function getCompanionTarget(
  companionThreadId: string | null | undefined,
): CompanionActiveTarget | null {
  if (!companionThreadId) return null;
  return activeTargets.get(companionThreadId) ?? null;
}

export function subscribeCompanionTarget(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useCompanionTarget(
  companionThreadId: string | null | undefined,
): CompanionActiveTarget | null {
  return useSyncExternalStore(
    subscribeCompanionTarget,
    () => getCompanionTarget(companionThreadId),
    () => null,
  );
}

// ── Pending card-insert / card-send Continue offer tracker ───────────────────

let memoryPendingOffer: PendingCardContinueOffer | null = null;

function canUseSessionStorage(): boolean {
  return typeof window !== "undefined" && typeof sessionStorage !== "undefined";
}

function readStoredOffer(): PendingCardContinueOffer | null {
  if (canUseSessionStorage()) {
    try {
      const raw = sessionStorage.getItem(PENDING_CARD_OFFER_STORAGE_KEY);
      if (!raw) {
        memoryPendingOffer = null;
        return null;
      }
      const parsed = JSON.parse(raw) as Partial<PendingCardContinueOffer> | null;
      if (
        parsed &&
        typeof parsed === "object" &&
        typeof parsed.companionThreadId === "string" &&
        typeof parsed.expiresAt === "number"
      ) {
        const offer: PendingCardContinueOffer = {
          companionThreadId: parsed.companionThreadId,
          companionTitle:
            typeof parsed.companionTitle === "string" && parsed.companionTitle.trim()
              ? parsed.companionTitle
              : DEFAULT_COMPANION_TITLE,
          projectId: typeof parsed.projectId === "string" ? parsed.projectId : null,
          sourceScopeKey: typeof parsed.sourceScopeKey === "string" ? parsed.sourceScopeKey : null,
          cardId: typeof parsed.cardId === "string" ? parsed.cardId : null,
          promptPreview: typeof parsed.promptPreview === "string" ? parsed.promptPreview : "",
          submitted: Boolean(parsed.submitted),
          submittedAt:
            typeof parsed.submittedAt === "number"
              ? parsed.submittedAt
              : parsed.submitted && typeof parsed.createdAt === "number"
                ? parsed.createdAt
                : null,
          createdAt: typeof parsed.createdAt === "number" ? parsed.createdAt : 0,
          expiresAt: parsed.expiresAt,
        };
        memoryPendingOffer = offer;
        return offer;
      }
      memoryPendingOffer = null;
      return null;
    } catch {
      return memoryPendingOffer;
    }
  }
  return memoryPendingOffer;
}

function writeStoredOffer(offer: PendingCardContinueOffer | null): void {
  memoryPendingOffer = offer;
  if (canUseSessionStorage()) {
    try {
      if (offer) {
        sessionStorage.setItem(PENDING_CARD_OFFER_STORAGE_KEY, JSON.stringify(offer));
      } else {
        sessionStorage.removeItem(PENDING_CARD_OFFER_STORAGE_KEY);
      }
    } catch {
      // Ignore storage quota / privacy mode errors; in-memory fallback remains active.
    }
  }
}

function buildPromptPreview(promptText: string): string {
  const compact = promptText.trim().replace(/\s+/g, " ");
  if (compact.length <= 160) return compact;
  return `${compact.slice(0, 159)}…`;
}

export function recordPendingCardOffer(input: {
  companionThreadId: string;
  companionTitle?: string | null;
  projectId?: string | null;
  sourceScopeKey?: string | null;
  cardId?: string | null;
  promptText: string;
  submitted: boolean;
  now?: number;
}): PendingCardContinueOffer {
  const now = input.now ?? Date.now();
  const offer: PendingCardContinueOffer = {
    companionThreadId: input.companionThreadId,
    companionTitle: (input.companionTitle ?? "").trim() || DEFAULT_COMPANION_TITLE,
    projectId: input.projectId ?? null,
    sourceScopeKey: input.sourceScopeKey ?? null,
    cardId: input.cardId ?? null,
    promptPreview: buildPromptPreview(input.promptText),
    submitted: input.submitted,
    submittedAt: input.submitted ? now : null,
    createdAt: now,
    expiresAt: now + PENDING_CARD_OFFER_TTL_MS,
  };
  writeStoredOffer(offer);
  return offer;
}

export function markPendingCardOfferSubmitted(
  companionThreadId: string,
  cardId?: string | null,
): void {
  const current = readStoredOffer();
  if (!current) return;
  const now = Date.now();
  if (current.expiresAt <= now) {
    writeStoredOffer(null);
    return;
  }
  if (current.companionThreadId !== companionThreadId) return;
  if (cardId != null && current.cardId != null && current.cardId !== cardId) {
    return;
  }
  if (current.submitted && current.submittedAt) return;
  writeStoredOffer({ ...current, submitted: true, submittedAt: now });
}

export function peekPendingCardOffer(
  opts: { projectId?: string | null; now?: number; requireSubmitted?: boolean } = {},
): PendingCardContinueOffer | null {
  const current = readStoredOffer();
  if (!current) return null;
  const now = opts.now ?? Date.now();
  if (current.expiresAt <= now) {
    writeStoredOffer(null);
    return null;
  }
  const requireSubmitted = opts.requireSubmitted ?? true;
  if (requireSubmitted && (!current.submitted || !current.submittedAt)) {
    return null;
  }
  if (opts.projectId && current.projectId && opts.projectId !== current.projectId) {
    return null;
  }
  return current;
}

export function consumePendingCardOffer(
  opts: { projectId?: string | null; now?: number; requireSubmitted?: boolean } = {},
): PendingCardContinueOffer | null {
  const match = peekPendingCardOffer(opts);
  if (!match) return null;
  writeStoredOffer(null);
  return match;
}

export function clearPendingCardOffer(): void {
  writeStoredOffer(null);
}
