export const PROFI_TAB_ID = "profi-engineer";
export const HANDOFF_TTL_MS = 15_000;

export interface ComposerScopeLike {
  kind: "thread" | "new-thread" | "queued-message" | "threads";
  threadId?: string;
  projectId?: string | null;
  environmentId?: string | null;
}

export interface ComposerLike {
  key: string;
  scope: ComposerScopeLike;
  selection?: {
    projectId?: string | null;
  } | null;
}

export interface ProfiSurfaceTarget {
  scopeKey: string;
  mainThreadId: string | null;
  projectId: string | null;
  sectionId: string | null;
  environmentId: string | null;
  isOwnProfiComposer: boolean;
}

export interface PendingPromptHandoff {
  id: number;
  scopeKey: string;
  text: string;
  createdAt: number;
  clearSource?: () => void;
}

export type ProfiFixedTabRef = {
  id: string;
  context: { kind: "thread" };
  availability: "fixed";
};

export type ProfiActionTabRef = {
  id: string;
  context: { kind: "thread" };
  availability: "action";
};

export type ProfiTabRef = ProfiFixedTabRef | ProfiActionTabRef;

export type ProfiOpenTabInput = { tab: ProfiFixedTabRef } | { tab: ProfiActionTabRef };

export interface PanelControllerLike {
  openTab(input: ProfiOpenTabInput): boolean;
}

export interface NavigateToComposeLike {
  toCompose(options?: { projectId?: string }): void;
}

export function computeProfiScopeKey(mainThreadId: string | null, projectId: string | null): string {
  return mainThreadId ? `thread:${mainThreadId}` : `new-thread:${projectId ?? "personal"}`;
}

export function resolveComposerTarget(
  composer: ComposerLike,
  profiDraftKeyPrefix: string,
): ProfiSurfaceTarget {
  const isOwnProfiComposer = composer.key.includes(profiDraftKeyPrefix);
  const mainThreadId = composer.scope.kind === "thread" ? (composer.scope.threadId ?? null) : null;
  const projectId =
    composer.selection?.projectId ??
    (typeof composer.scope.projectId === "string" ? composer.scope.projectId : null);
  const environmentId =
    composer.scope.kind === "thread" ? (composer.scope.environmentId ?? null) : null;

  return {
    scopeKey: computeProfiScopeKey(mainThreadId, projectId),
    mainThreadId,
    projectId,
    sectionId: null,
    environmentId,
    isOwnProfiComposer,
  };
}

export function buildProfiTabRef(mainThreadId: string | null): ProfiTabRef {
  return mainThreadId
    ? { id: PROFI_TAB_ID, context: { kind: "thread" }, availability: "fixed" }
    : { id: PROFI_TAB_ID, context: { kind: "thread" }, availability: "action" };
}

export interface ComposerBridgeStore {
  queuePromptHandoff(input: {
    scopeKey: string;
    text: string;
    clearSource?: () => void;
    now?: number;
  }): PendingPromptHandoff | null;
  consumePromptHandoff(scopeKey: string, now?: number): PendingPromptHandoff | null;
  peekPromptHandoff(): PendingPromptHandoff | null;
  subscribeHandoff(listener: () => void): () => void;
  requestNativeComposeOpen(now?: number): void;
  hasPendingNativeComposeOpen(now?: number): boolean;
  clearNativeComposeOpen(): void;
  consumeNativeComposeOpen(now?: number): boolean;
  subscribeNativeOpen(listener: () => void): () => void;
}

export function createComposerBridgeStore(): ComposerBridgeStore {
  let nextId = 1;
  let pendingHandoff: PendingPromptHandoff | null = null;
  let pendingNativeOpenAt: number | null = null;
  const handoffListeners = new Set<() => void>();
  const nativeOpenListeners = new Set<() => void>();

  const emitHandoff = () => {
    for (const fn of handoffListeners) fn();
  };
  const emitNativeOpen = () => {
    for (const fn of nativeOpenListeners) fn();
  };

  return {
    queuePromptHandoff({ scopeKey, text, clearSource, now = Date.now() }) {
      const clean = text.trim();
      if (!clean) return null;
      pendingHandoff = {
        id: nextId++,
        scopeKey,
        text: clean,
        createdAt: now,
        clearSource,
      };
      emitHandoff();
      return pendingHandoff;
    },

    consumePromptHandoff(scopeKey, now = Date.now()) {
      if (!pendingHandoff) return null;
      if (now - pendingHandoff.createdAt > HANDOFF_TTL_MS) {
        pendingHandoff = null;
        return null;
      }
      if (pendingHandoff.scopeKey !== scopeKey) return null;
      const item = pendingHandoff;
      pendingHandoff = null;
      return item;
    },

    peekPromptHandoff() {
      return pendingHandoff;
    },

    subscribeHandoff(listener) {
      handoffListeners.add(listener);
      return () => {
        handoffListeners.delete(listener);
      };
    },

    requestNativeComposeOpen(now = Date.now()) {
      pendingNativeOpenAt = now;
      emitNativeOpen();
    },

    hasPendingNativeComposeOpen(now = Date.now()) {
      if (pendingNativeOpenAt === null) return false;
      if (now - pendingNativeOpenAt > HANDOFF_TTL_MS) {
        pendingNativeOpenAt = null;
        return false;
      }
      return true;
    },

    clearNativeComposeOpen() {
      pendingNativeOpenAt = null;
    },

    consumeNativeComposeOpen(now = Date.now()) {
      if (pendingNativeOpenAt === null) return false;
      const fresh = now - pendingNativeOpenAt <= HANDOFF_TTL_MS;
      pendingNativeOpenAt = null;
      return fresh;
    },

    subscribeNativeOpen(listener) {
      nativeOpenListeners.add(listener);
      return () => {
        nativeOpenListeners.delete(listener);
      };
    },
  };
}

/**
 * Opens Profi Engineer inside BB's native right sidebar.
 * When invoked on a third-party plugin page (e.g. Проекты и разделы) where BB does not
 * mount foreign side-panel tabs, transitions cleanly to BB's native root Compose screen
 * with the same project selected so Profi Engineer opens inside BB's real right sidebar.
 */
export function openNativeProfiSidebar(
  panel: PanelControllerLike | null | undefined,
  navigate: NavigateToComposeLike | null | undefined,
  target: ProfiSurfaceTarget,
  store: ComposerBridgeStore,
): "native-panel" | "navigated-to-compose" | "unavailable" {
  const tab = buildProfiTabRef(target.mainThreadId);
  let openedNative = false;
  try {
    openedNative = Boolean(
      tab.availability === "fixed" ? panel?.openTab({ tab }) : panel?.openTab({ tab }),
    );
  } catch {
    openedNative = false;
  }
  if (openedNative) {
    return "native-panel";
  }
  if (!target.mainThreadId && navigate && typeof navigate.toCompose === "function") {
    store.requestNativeComposeOpen();
    navigate.toCompose(target.projectId ? { projectId: target.projectId } : undefined);
    return "navigated-to-compose";
  }
  return "unavailable";
}

export const composerBridge = createComposerBridgeStore();
