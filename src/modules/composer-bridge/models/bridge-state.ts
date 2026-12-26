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

export interface OverlayDrawerState {
  open: boolean;
  mainThreadId: string | null;
  projectId: string | null;
  sectionId: string | null;
  environmentId: string | null;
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
  toggleTab?(input: ProfiOpenTabInput): boolean;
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

const CLOSED_OVERLAY: OverlayDrawerState = {
  open: false,
  mainThreadId: null,
  projectId: null,
  sectionId: null,
  environmentId: null,
};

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
  openOverlay(target: ProfiSurfaceTarget): void;
  closeOverlay(): void;
  getOverlayState(): OverlayDrawerState;
  subscribeOverlay(listener: () => void): () => void;
}

export function createComposerBridgeStore(): ComposerBridgeStore {
  let nextId = 1;
  let pendingHandoff: PendingPromptHandoff | null = null;
  let overlayState: OverlayDrawerState = CLOSED_OVERLAY;
  const handoffListeners = new Set<() => void>();
  const overlayListeners = new Set<() => void>();

  const emitHandoff = () => {
    for (const fn of handoffListeners) fn();
  };
  const emitOverlay = () => {
    for (const fn of overlayListeners) fn();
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

    openOverlay(target) {
      overlayState = {
        open: true,
        mainThreadId: target.mainThreadId,
        projectId: target.projectId,
        sectionId: target.sectionId,
        environmentId: target.environmentId,
      };
      emitOverlay();
    },

    closeOverlay() {
      if (!overlayState.open) return;
      overlayState = CLOSED_OVERLAY;
      emitOverlay();
    },

    getOverlayState() {
      return overlayState;
    },

    subscribeOverlay(listener) {
      overlayListeners.add(listener);
      return () => {
        overlayListeners.delete(listener);
      };
    },
  };
}

export function openProfiSurface(
  panel: PanelControllerLike | null | undefined,
  target: ProfiSurfaceTarget,
  store: ComposerBridgeStore,
): "native-panel" | "overlay-drawer" {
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
    store.closeOverlay();
    return "native-panel";
  }
  store.openOverlay(target);
  return "overlay-drawer";
}

export function toggleProfiSurface(
  panel: PanelControllerLike | null | undefined,
  target: ProfiSurfaceTarget,
  store: ComposerBridgeStore,
): "native-panel" | "overlay-drawer" | "closed-overlay" {
  if (store.getOverlayState().open) {
    store.closeOverlay();
    return "closed-overlay";
  }
  const tab = buildProfiTabRef(target.mainThreadId);
  let toggledNative = false;
  try {
    toggledNative = Boolean(
      panel?.toggleTab
        ? tab.availability === "fixed"
          ? panel.toggleTab({ tab })
          : panel.toggleTab({ tab })
        : tab.availability === "fixed"
          ? panel?.openTab({ tab })
          : panel?.openTab({ tab }),
    );
  } catch {
    toggledNative = false;
  }
  if (toggledNative) {
    store.closeOverlay();
    return "native-panel";
  }
  store.openOverlay(target);
  return "overlay-drawer";
}

export const composerBridge = createComposerBridgeStore();
