import "./app.css";
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ThreadChat,
  definePluginApp,
  experimental_NewThreadComposer as NewThreadComposer,
  experimental_lazy,
  experimental_useAppPanel,
  experimental_useRpcQuery,
  experimental_useThread,
  useBbContext,
  useComposer,
  useComposers,
  useRealtime,
  useRpc,
  type ExperimentalThreadTabProps,
  type NewThreadRequest,
  type PluginNewThreadPanelProps,
} from "@get-bb/plugin-sdk/app";
import {
  PROFI_DRAFT_KEY_PREFIX,
  ProfiCardDirective,
  findMainComposer,
  replaceComposerText,
} from "./src/cards";
import { clientReadContract, type LeadBlockingRunSummary } from "./src/client-contract";
import type { rpcContract } from "./src/contract";
import { COMPANION_CHANGED_EVENT, CONTINUE_OFFER_CHANGED_EVENT } from "./src/events";
import { ProfiGlossaryTab } from "./src/glossary";
import { ContinueProfiBanner } from "./src/modules/companion/ui/ContinueProfiBanner";
import { LeadConflictBanner } from "./src/modules/companion/ui/LeadConflictBanner";
import {
  clearStarterDraftIfUnchanged,
  runNativeComposerStart,
  runPullLatestStart,
  type PendingLeadConflictState,
} from "./src/modules/companion/ui/lead-conflict-flow";
import { SidebarHeaderBar, type SidebarTabId } from "./src/modules/companion/ui/SidebarHeaderBar";
import {
  clearCompanionTarget,
  consumePendingCardOffer,
  peekPendingCardOffer,
  setCompanionTarget,
} from "./src/modules/companion/ui/companion-target-store";
import { CopilotModeSwitcher } from "./src/modules/copilot/ui/CopilotModeSwitcher";
import { LeadProgressBar } from "./src/modules/copilot/ui/LeadProgressBar";
import { WatchMandateBar } from "./src/modules/copilot/ui/WatchMandateBar";
import { PromptsLibraryTab } from "./src/modules/prompts/ui/PromptsLibraryTab";
import {
  composerBridge,
  computeProfiScopeKey,
  openNativeProfiSidebar,
  resolveComposerTarget,
} from "./src/modules/composer-bridge/index";
import { PersonaPassportPopover } from "./src/modules/session-brief/ui/PersonaPassportPopover";
import { RolesCatalogTab } from "./src/modules/session-brief/ui/RolesCatalogTab";
import {
  readCachedLocalePref,
  resolveLocale,
  t,
  writeCachedLocalePref,
  type I18nKey,
} from "./src/modules/i18n/index";
import type { GeminiLiveCall, LiveCallStatus, LiveVisualNote } from "./src/live-call";
import {
  applyAiDraftToComposer,
  createInitialLiveDraftState,
  reconcileDraftStateWithComposer,
  restoreOriginalUserDraft,
  submitLivePrompt,
  type LiveActionResult,
  type LiveComposerLike,
  type LiveDraftState,
} from "./src/live-draft";
import {
  buildDraftCritiquePrompt,
  buildSmartPullAction,
  formatDraftPreview,
} from "./src/smart-actions";

const TAB_ID = "profi-engineer";
const ICON_NAME = "profi-engineer";
const COMPANION_STORAGE_PREFIX = "profi-engineer:companion:";

const LazySlotSettings = experimental_lazy(() => import("./src/settings"));
const LazyModalSettings = lazy(() => import("./src/settings"));

function readCachedCompanion(scopeKey: string): string | null {
  try {
    return window.sessionStorage.getItem(`${COMPANION_STORAGE_PREFIX}${scopeKey}`) || null;
  } catch {
    return null;
  }
}

function writeCachedCompanion(scopeKey: string, threadId: string | null): void {
  try {
    const k = `${COMPANION_STORAGE_PREFIX}${scopeKey}`;
    if (threadId) window.sessionStorage.setItem(k, threadId);
    else window.sessionStorage.removeItem(k);
  } catch {
    // ignore storage restrictions
  }
}

function ProfiEngineerIcon({ className = "size-4" }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      className={className}
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M12.3 2.2C12.3 2.2 17.6 6.2 18.6 11.1C19.2 14.2 17.8 17.7 15.1 19.6C14.1 20.3 13.1 20.8 12 20.8C8.4 20.8 5.4 17.9 5.4 14.1C5.4 11.4 6.9 9.1 8.1 7.8C8.1 7.8 7.8 10 9.1 10.7C9.1 10.7 8.4 6.2 12.3 2.2Z"
        fill="#F97316"
      />
      <path
        d="M12.2 11.2C12.2 11.2 14.8 13.1 14.9 15.8C15 17.8 13.7 19.3 12 19.3C10.3 19.3 9.1 17.9 9.1 16.1C9.1 14.7 10 13.4 10.6 12.8C10.6 12.8 10.5 14 11.2 14.3C11.2 14.3 11 12.5 12.2 11.2Z"
        fill="#FDE047"
      />
    </svg>
  );
}

function ProfiEngineerSidebar(props: {
  mainThreadId: string | null;
  projectId: string | null;
  sectionId: string | null;
  environmentId: string | null;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const composers = useComposers();

  const scopeKey = computeProfiScopeKey(props.mainThreadId, props.projectId);

  // Native BB query cache: instant on reopen, shared across mounts, auto-invalidated by server tags.
  const companionQuery = experimental_useRpcQuery({
    contract: clientReadContract,
    method: "getCompanion",
    input: { scopeKey, mainThreadId: props.mainThreadId },
  });
  const historyQuery = experimental_useRpcQuery({
    contract: clientReadContract,
    method: "listCompanions",
    input: {
      scopeKey,
      mainThreadId: props.mainThreadId,
      projectId: props.projectId,
      sectionId: props.sectionId,
    },
  });
  const continueOfferQuery = experimental_useRpcQuery({
    contract: clientReadContract,
    method: "getContinueOffer",
    input: { scopeKey },
    enabled: Boolean(props.mainThreadId),
  });
  const prefsQuery = experimental_useRpcQuery({
    contract: clientReadContract,
    method: "getPrefs",
    input: {},
  });

  // Optimistic local override + synchronous sessionStorage fallback for 0ms first frame (zero spinner).
  const [localOverride, setLocalOverride] = useState<{ scopeKey: string; threadId: string | null } | null>(null);
  const [activeTab, setActiveTab] = useState<SidebarTabId>("chat");
  const [personaOpen, setPersonaOpen] = useState(false);
  const [starting, setStarting] = useState(false);
  const startingRef = useRef(false);
  startingRef.current = starting;
  const [pulling, setPulling] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [pendingLeadConflict, setPendingLeadConflict] =
    useState<PendingLeadConflictState<NewThreadRequest> | null>(null);
  const [conflictBusy, setConflictBusy] = useState(false);
  const conflictBusyRef = useRef(false);
  const [rebindBusyToast, setRebindBusyToast] = useState(false);
  const [offerBusy, setOfferBusy] = useState(false);

  const historyItems = historyQuery.data?.items ?? [];
  const continueOffer = continueOfferQuery.data?.offer ?? null;

  const companionId = useMemo(() => {
    if (localOverride && localOverride.scopeKey === scopeKey) {
      return localOverride.threadId;
    }
    if (companionQuery.data !== undefined) {
      return companionQuery.data.companionThreadId;
    }
    return readCachedCompanion(scopeKey);
  }, [companionQuery.data, localOverride, scopeKey]);

  const activeCompanionTitle = useMemo(() => {
    if (!companionId) return null;
    const matched = historyItems.find((item) => item.id === companionId);
    return matched?.title ?? null;
  }, [companionId, historyItems]);

  useEffect(() => {
    setPendingLeadConflict(null);
    setRebindBusyToast(false);
  }, [scopeKey]);

  useEffect(() => {
    if (!rebindBusyToast) return;
    const timer = window.setTimeout(() => setRebindBusyToast(false), 6000);
    return () => window.clearTimeout(timer);
  }, [rebindBusyToast]);

  // Keep live companion target synced so cards inside this companion always target the current left chat.
  useEffect(() => {
    if (!companionId) return;
    setCompanionTarget(companionId, {
      scopeKey,
      mainThreadId: props.mainThreadId,
      projectId: props.projectId ?? null,
      companionTitle: activeCompanionTitle,
    });
    return () => {
      clearCompanionTarget(companionId, scopeKey);
    };
  }, [activeCompanionTitle, companionId, props.mainThreadId, props.projectId, scopeKey]);

  // Register a pending card-send / card-insert Continue offer on a fresh left chat (never auto-rebinds).
  useEffect(() => {
    if (!props.mainThreadId || companionId || companionQuery.data === undefined) return;
    const pending = peekPendingCardOffer({
      projectId: props.projectId ?? null,
      requireSubmitted: true,
    });
    if (!pending) return;
    if (pending.sourceScopeKey === scopeKey) return;
    let cancelled = false;
    void rpc
      .call("registerContinueOffer", {
        scopeKey,
        companionThreadId: pending.companionThreadId,
        companionTitle: pending.companionTitle,
        sourceScopeKey: pending.sourceScopeKey,
        cardId: pending.cardId,
        submittedAt: pending.submittedAt ?? pending.createdAt,
        promptPreview: pending.promptPreview,
      })
      .then((res) => {
        if (cancelled) return;
        const registered = res as { offer?: unknown } | null | undefined;
        if (registered?.offer) {
          consumePendingCardOffer({
            projectId: props.projectId ?? null,
            requireSubmitted: true,
          });
          void continueOfferQuery.refetch();
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [companionId, companionQuery.data, continueOfferQuery, props.mainThreadId, props.projectId, rpc, scopeKey]);

  useRealtime(COMPANION_CHANGED_EVENT, (payload) => {
    const rec =
      payload && typeof payload === "object"
        ? (payload as { scopeKey?: unknown; companionThreadId?: unknown })
        : null;
    if (!rec || rec.scopeKey === scopeKey || (companionId && rec.companionThreadId === companionId)) {
      void companionQuery.refetch();
    }
    void historyQuery.refetch();
  });

  useRealtime(CONTINUE_OFFER_CHANGED_EVENT, (payload) => {
    const rec =
      payload && typeof payload === "object"
        ? (payload as { scopeKey?: unknown })
        : null;
    if (!rec || rec.scopeKey === scopeKey) {
      void continueOfferQuery.refetch();
    }
  });

  const personaQuery = experimental_useRpcQuery({
    contract: clientReadContract,
    method: "getPersona",
    input: { scopeKey, companionThreadId: companionId },
  });
  const activePersona = personaQuery.data?.persona ?? null;

  const prefs = prefsQuery.data ?? null;
  useEffect(() => {
    if (prefs?.uiLocale) writeCachedLocalePref(prefs.uiLocale);
  }, [prefs?.uiLocale]);
  const effectiveLocalePref = prefs?.uiLocale ?? readCachedLocalePref() ?? "auto";
  const locale = useMemo(() => resolveLocale(effectiveLocalePref), [effectiveLocalePref]);
  const localeRef = useRef(locale);
  localeRef.current = locale;
  const tr = useCallback(
    (key: I18nKey, vars?: Record<string, string | number>) => t(key, vars, locale),
    [locale],
  );

  useEffect(() => {
    if (companionQuery.data !== undefined) {
      writeCachedCompanion(scopeKey, companionQuery.data.companionThreadId);
      setLocalOverride((prev) => (prev && prev.scopeKey === scopeKey ? null : prev));
    }
  }, [companionQuery.data, scopeKey]);

  // Live Call state (loaded dynamically on first click of "Позвонить")
  const callRef = useRef<GeminiLiveCall | null>(null);
  const [callStatus, setCallStatus] = useState<LiveCallStatus>("idle");
  const [callMessage, setCallMessage] = useState<string>("");
  const [audioLevel, setAudioLevel] = useState(0);
  const [muted, setMuted] = useState(false);
  const [screenOn, setScreenOn] = useState(false);
  const [transcript, setTranscript] = useState<Array<{ role: "user" | "agent"; text: string }>>([]);
  const [liveNotes, setLiveNotes] = useState<LiveVisualNote[]>([]);
  const [liveDraftState, setLiveDraftState] = useState<LiveDraftState>(createInitialLiveDraftState);
  const liveDraftStateRef = useRef<LiveDraftState>(liveDraftState);
  liveDraftStateRef.current = liveDraftState;
  const [sendingNoteId, setSendingNoteId] = useState<string | null>(null);

  useEffect(() => {
    setPendingLeadConflict(null);
  }, [scopeKey]);

  const composersRef = useRef(composers);
  composersRef.current = composers;

  const mainComposer = useMemo(
    () => findMainComposer(composers, companionId, props.mainThreadId),
    [composers, companionId, props.mainThreadId],
  );
  const mainComposerRef = useRef(mainComposer);
  mainComposerRef.current = mainComposer;

  // Reconcile active voice draft when user manually submits or clears the left composer via BB.
  const mainDraftText = mainComposer?.text ?? "";
  const smartAction = useMemo(
    () => buildSmartPullAction({ mainThreadId: props.mainThreadId, mainDraftText, locale }),
    [locale, props.mainThreadId, mainDraftText],
  );

  // Silent background Pre-Flight Scout warm-up on sidebar open (0ms latency when user clicks Send)
  const warmedScopesRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!props.mainThreadId || !prefs?.glossaryProviderId || !prefs?.glossaryModel) return;
    if (warmedScopesRef.current.has(scopeKey)) return;
    warmedScopesRef.current.add(scopeKey);
    void rpc
      .call("prepareSessionBrief", {
        scopeKey,
        mainThreadId: props.mainThreadId,
        projectId: props.projectId,
        companionThreadId: companionId,
        mainDraftText: mainComposerRef.current?.text ?? "",
      })
      .catch(() => undefined);
  }, [companionId, prefs?.glossaryModel, prefs?.glossaryProviderId, props.mainThreadId, props.projectId, rpc, scopeKey]);
  useEffect(() => {
    const reconciled = reconcileDraftStateWithComposer(liveDraftStateRef.current, mainDraftText);
    if (reconciled !== liveDraftStateRef.current) {
      liveDraftStateRef.current = reconciled;
      setLiveDraftState(reconciled);
    }
  }, [mainDraftText]);

  // Debounced live sync of left composer draft into companion metadata (marks synced only after res.ok, with 1 retry).
  const lastSyncedDraftRef = useRef<string | null>(null);
  useEffect(() => {
    if (!companionId || !mainComposer) {
      lastSyncedDraftRef.current = null;
      return;
    }
    const key = `${scopeKey}:${companionId}:${mainDraftText}`;
    if (lastSyncedDraftRef.current === key) return;
    let cancelled = false;
    let retryTimer: number | null = null;
    const syncOnce = async (allowRetry: boolean) => {
      try {
        const res = await rpc.call("syncMainDraft", {
          companionThreadId: companionId,
          mainDraftText,
          scopeKey,
        });
        if (!cancelled && res.ok) {
          lastSyncedDraftRef.current = key;
          return;
        }
      } catch {
        // retry once below
      }
      if (!cancelled && allowRetry) {
        retryTimer = window.setTimeout(() => void syncOnce(false), 3000);
      }
    };
    const timer = window.setTimeout(() => void syncOnce(true), 1200);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      if (retryTimer !== null) window.clearTimeout(retryTimer);
    };
  }, [companionId, mainComposer, mainDraftText, rpc, scopeKey]);

  useEffect(() => {
    return () => {
      callRef.current?.stop();
      callRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!settingsOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setSettingsOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [settingsOpen]);

  const launchCompanionFromChip = useCallback(
    async (
      text: string,
      opts?: { fresh?: boolean; leadConflictAction?: "stop-tracking" },
    ): Promise<boolean> => {
      const clean = text.trim();
      if (!clean || startingRef.current) return false;
      startingRef.current = true;
      setStarting(true);
      setStartError(null);
      try {
        const draftText = mainComposerRef.current?.text ?? "";
        const res = await rpc.call("startCompanion", {
          scopeKey,
          mainThreadId: props.mainThreadId,
          projectId: props.projectId,
          sectionId: props.sectionId,
          prompt: clean,
          mainDraftText: draftText,
          ...(opts?.fresh ? { forceFresh: true } : {}),
          ...(opts?.leadConflictAction ? { leadConflictAction: opts.leadConflictAction } : {}),
        });
        if (res.status === "blocked_by_lead" || !res.companionThreadId) {
          setPendingLeadConflict({
            action: "reset",
            runs: res.blockingRuns ?? [],
            retry: { kind: "chip", prompt: clean, fresh: Boolean(opts?.fresh) },
          });
          setActiveTab("chat");
          return false;
        }
        setPendingLeadConflict(null);
        writeCachedCompanion(scopeKey, res.companionThreadId);
        setLocalOverride({ scopeKey, threadId: res.companionThreadId });
        setActiveTab("chat");
        return true;
      } catch (err) {
        setStartError(err instanceof Error ? err.message : String(err));
        return false;
      } finally {
        startingRef.current = false;
        setStarting(false);
      }
    },
    [props.mainThreadId, props.projectId, props.sectionId, rpc, scopeKey],
  );

  // Consume prompts sent via the left composer's Send dropdown ("Инженеру") as soon as this panel mounts or updates.
  useEffect(() => {
    const drain = () => {
      if (startingRef.current) return;
      const handoff = composerBridge.consumePromptHandoff(scopeKey);
      if (!handoff) return;
      setActiveTab("chat");
      void launchCompanionFromChip(handoff.text).then((ok) => {
        if (ok) handoff.clearSource?.();
      });
    };
    drain();
    return composerBridge.subscribeHandoff(drain);
  }, [launchCompanionFromChip, scopeKey]);

  const submitNativeComposerRequest = useCallback(
    async (
      request: NewThreadRequest,
      draftText: string,
      opts?: { leadConflictAction?: "stop-tracking"; clearStarterDraftOnSuccess?: boolean },
    ) => {
      setStarting(true);
      setStartError(null);
      try {
        await runNativeComposerStart(
          {
            request,
            mainDraftText: draftText,
            callStart: (leadConflictAction) =>
              rpc.call("startCompanion", {
                scopeKey,
                mainThreadId: props.mainThreadId,
                projectId: props.projectId ?? request.projectId,
                sectionId: props.sectionId,
                composerRequest: request as unknown as {
                  projectId: string;
                  providerId: string;
                  model: string;
                  reasoningLevel: string;
                  permissionMode: string;
                  environment: unknown;
                  input: unknown[];
                  serviceTier?: string;
                  sessionOptions?: Record<string, unknown>;
                  executionInputSources?: Record<string, unknown>;
                  sendAt?: number;
                  pluginSubmission?: { pluginId: string; data: unknown };
                },
                mainDraftText: draftText,
                ...(leadConflictAction ? { leadConflictAction } : {}),
              }),
            onSuccess: (newCompanionId) => {
              setPendingLeadConflict(null);
              if (opts?.clearStarterDraftOnSuccess) {
                const starterDraftKey = `${PROFI_DRAFT_KEY_PREFIX}${scopeKey}`;
                const starterComposer =
                  composersRef.current.find(
                    (c) =>
                      c !== mainComposerRef.current &&
                      c.scope?.kind === "new-thread" &&
                      c.key.includes(starterDraftKey),
                  ) ??
                  composersRef.current.find(
                    (c) => c !== mainComposerRef.current && c.scope?.kind === "new-thread",
                  );
                if (starterComposer) {
                  clearStarterDraftIfUnchanged(starterComposer, request.input);
                }
              }
              writeCachedCompanion(scopeKey, newCompanionId);
              setLocalOverride({ scopeKey, threadId: newCompanionId });
            },
            onBlocked: (conflict) => {
              setPendingLeadConflict(conflict);
              setActiveTab("chat");
            },
            onError: (msg) => {
              setStartError(msg);
            },
          },
          opts,
        );
      } finally {
        setStarting(false);
      }
    },
    [props.mainThreadId, props.projectId, props.sectionId, rpc, scopeKey],
  );

  const handleNativeComposerSubmit = useCallback(
    async (request: NewThreadRequest) => {
      const draftText = mainComposerRef.current?.text ?? "";
      await submitNativeComposerRequest(request, draftText);
    },
    [submitNativeComposerRequest],
  );

  const submitPullLatestRequest = useCallback(
    async (
      prompt: string,
      draftText: string,
      opts?: { leadConflictAction?: "stop-tracking" },
    ) => {
      setPulling(true);
      setStartError(null);
      try {
        await runPullLatestStart(
          {
            prompt,
            mainDraftText: draftText,
            callStart: (leadConflictAction) =>
              rpc.call("startCompanion", {
                scopeKey,
                mainThreadId: props.mainThreadId,
                projectId: props.projectId,
                sectionId: props.sectionId,
                prompt,
                mainDraftText: draftText,
                ...(leadConflictAction ? { leadConflictAction } : {}),
              }),
            onSuccess: (newCompanionId) => {
              setPendingLeadConflict(null);
              writeCachedCompanion(scopeKey, newCompanionId);
              setLocalOverride({ scopeKey, threadId: newCompanionId });
            },
            onBlocked: (conflict) => {
              setPendingLeadConflict(conflict);
              setActiveTab("chat");
            },
            onError: (msg) => {
              setStartError(msg);
            },
          },
          opts,
        );
      } finally {
        setPulling(false);
      }
    },
    [props.mainThreadId, props.projectId, props.sectionId, rpc, scopeKey],
  );

  const handlePullLatest = useCallback(async () => {
    const draftText = mainComposerRef.current?.text ?? "";
    const action = buildSmartPullAction({
      mainThreadId: props.mainThreadId,
      mainDraftText: draftText,
      locale: localeRef.current,
    });
    if ((!props.mainThreadId && !action.hasDraft) || pulling || starting) return;
    await submitPullLatestRequest(action.prompt, draftText);
  }, [props.mainThreadId, pulling, starting, submitPullLatestRequest]);

  const handleReset = useCallback(
    async (opts?: { leadConflictAction?: "stop-tracking" }) => {
      setHistoryOpen(false);
      setStartError(null);
      try {
        const res = await rpc.call("resetCompanion", {
          scopeKey,
          ...(opts?.leadConflictAction ? { leadConflictAction: opts.leadConflictAction } : {}),
        });
        if (res.status === "blocked_by_lead") {
          setPendingLeadConflict({
            action: "reset",
            runs: res.blockingRuns ?? [],
          });
          return;
        }
        setPendingLeadConflict(null);
        writeCachedCompanion(scopeKey, null);
        setLocalOverride({ scopeKey, threadId: null });
        setLiveNotes([]);
        setTranscript([]);
        void companionQuery.refetch();
        void historyQuery.refetch();
      } catch (err) {
        setStartError(err instanceof Error ? err.message : String(err));
      }
    },
    [companionQuery, historyQuery, rpc, scopeKey],
  );

  const handleSelectCompanion = useCallback(
    async (threadId: string, opts?: { leadConflictAction?: "stop-tracking" }) => {
      setHistoryOpen(false);
      setStartError(null);
      try {
        const res = await rpc.call("selectCompanion", {
          scopeKey,
          companionThreadId: threadId,
          projectId: props.projectId ?? null,
          sectionId: props.sectionId ?? null,
          ...(opts?.leadConflictAction ? { leadConflictAction: opts.leadConflictAction } : {}),
        });
        if (res.status === "blocked_by_lead") {
          setPendingLeadConflict({
            action: "select",
            targetThreadId: threadId,
            runs: res.blockingRuns ?? [],
          });
          return;
        }
        const selectedId = res.companionThreadId ?? threadId;
        setPendingLeadConflict(null);
        writeCachedCompanion(scopeKey, selectedId);
        setLocalOverride({ scopeKey, threadId: selectedId });
        if (res.companionBusy) {
          setRebindBusyToast(true);
        }
        void companionQuery.refetch();
        void historyQuery.refetch();
        void continueOfferQuery.refetch();
      } catch (err) {
        setStartError(err instanceof Error ? err.message : String(err));
      }
    },
    [companionQuery, continueOfferQuery, historyQuery, props.projectId, props.sectionId, rpc, scopeKey],
  );

  const handleArchiveCompanion = useCallback(
    async (threadId: string, opts?: { leadConflictAction?: "stop-tracking" }) => {
      setStartError(null);
      try {
        const res = await rpc.call("archiveCompanion", {
          companionThreadId: threadId,
          ...(opts?.leadConflictAction ? { leadConflictAction: opts.leadConflictAction } : {}),
        });
        if (res.status === "blocked_by_lead") {
          setHistoryOpen(false);
          setPendingLeadConflict({
            action: "archive",
            targetThreadId: threadId,
            runs: res.blockingRuns ?? [],
          });
          return;
        }
        setPendingLeadConflict(null);
        if (threadId === companionId) {
          writeCachedCompanion(scopeKey, null);
          setLocalOverride({ scopeKey, threadId: null });
        }
        void historyQuery.refetch();
        void companionQuery.refetch();
      } catch (err) {
        setStartError(err instanceof Error ? err.message : String(err));
      }
    },
    [companionId, companionQuery, historyQuery, rpc, scopeKey],
  );

  const handleAcceptContinueOffer = useCallback(async () => {
    if (!continueOffer || offerBusy) return;
    setOfferBusy(true);
    try {
      await handleSelectCompanion(continueOffer.companionThreadId);
    } finally {
      setOfferBusy(false);
    }
  }, [continueOffer, handleSelectCompanion, offerBusy]);

  const handleDismissContinueOffer = useCallback(async () => {
    if (offerBusy) return;
    setOfferBusy(true);
    try {
      await rpc.call("dismissContinueOffer", { scopeKey });
      void continueOfferQuery.refetch();
    } catch (err) {
      setStartError(err instanceof Error ? err.message : String(err));
    } finally {
      setOfferBusy(false);
    }
  }, [continueOfferQuery, offerBusy, rpc, scopeKey]);

  const handleStopAndProceedConflict = useCallback(async () => {
    if (!pendingLeadConflict || conflictBusyRef.current) return;
    conflictBusyRef.current = true;
    setConflictBusy(true);
    try {
      if (pendingLeadConflict.action === "reset") {
        const retry = pendingLeadConflict.retry;
        if (retry?.kind === "chip") {
          await launchCompanionFromChip(retry.prompt, {
            fresh: retry.fresh,
            leadConflictAction: "stop-tracking",
          });
        } else if (retry?.kind === "native-composer") {
          await submitNativeComposerRequest(retry.request, retry.mainDraftText, {
            leadConflictAction: "stop-tracking",
            clearStarterDraftOnSuccess: true,
          }).catch(() => undefined);
        } else if (retry?.kind === "pull-latest") {
          await submitPullLatestRequest(retry.prompt, retry.mainDraftText, {
            leadConflictAction: "stop-tracking",
          });
        } else {
          await handleReset({ leadConflictAction: "stop-tracking" });
        }
      } else if (pendingLeadConflict.action === "archive") {
        await handleArchiveCompanion(pendingLeadConflict.targetThreadId, {
          leadConflictAction: "stop-tracking",
        });
      } else {
        await handleSelectCompanion(pendingLeadConflict.targetThreadId, {
          leadConflictAction: "stop-tracking",
        });
      }
    } finally {
      conflictBusyRef.current = false;
      setConflictBusy(false);
    }
  }, [
    handleArchiveCompanion,
    handleReset,
    handleSelectCompanion,
    launchCompanionFromChip,
    pendingLeadConflict,
    submitNativeComposerRequest,
    submitPullLatestRequest,
  ]);

  const toLiveComposer = useCallback((): LiveComposerLike | null => {
    const c = mainComposerRef.current;
    if (!c) return null;
    return {
      get text() {
        return mainComposerRef.current?.text ?? "";
      },
      replace: (text: string) => {
        replaceComposerText(mainComposerRef.current ?? c, text);
      },
      submit: async () => {
        await (mainComposerRef.current ?? c).submit();
      },
    };
  }, []);

  const draftPromptToMain = useCallback(async (prompt: string, noteId?: string): Promise<LiveActionResult> => {
    const { nextState, result } = applyAiDraftToComposer(
      liveDraftStateRef.current,
      toLiveComposer(),
      prompt,
      noteId,
    );
    liveDraftStateRef.current = nextState;
    setLiveDraftState(nextState);
    return result;
  }, [toLiveComposer]);

  const sendPromptToMain = useCallback(
    async (prompt: string, preserveComposerEdits: boolean, noteId?: string): Promise<LiveActionResult> => {
      const { nextState, result } = await submitLivePrompt(
        liveDraftStateRef.current,
        toLiveComposer(),
        prompt,
        { preserveComposerEdits, noteId },
      );
      liveDraftStateRef.current = nextState;
      setLiveDraftState(nextState);
      return result;
    },
    [toLiveComposer],
  );

  const handleSendLiveNote = useCallback(
    async (note: LiveVisualNote) => {
      if (!note.prompt || note.sent || sendingNoteId || liveDraftStateRef.current.activeNoteId !== note.id) return;
      setSendingNoteId(note.id);
      try {
        const res = await sendPromptToMain(note.prompt, true, note.id);
        if (res.ok) {
          setLiveNotes((prev) =>
            prev.map((item) =>
              item.id === note.id
                ? {
                    ...item,
                    sent: true,
                    prompt: res.submittedText ?? item.prompt,
                    title: item.title.replace(/^(Черновик|Не отправлено):/, "Отправлено:"),
                  }
                : item,
            ),
          );
        } else {
          setCallMessage(res.message);
        }
      } finally {
        setSendingNoteId(null);
      }
    },
    [sendPromptToMain, sendingNoteId],
  );

  const handleLoadOldNote = useCallback(
    async (note: LiveVisualNote) => {
      if (!note.prompt) return;
      const res = await draftPromptToMain(note.prompt, note.id);
      if (!res.ok) setCallMessage(res.message);
    },
    [draftPromptToMain],
  );

  const undoLiveDraft = useCallback(() => {
    const { nextState } = restoreOriginalUserDraft(liveDraftStateRef.current, toLiveComposer());
    liveDraftStateRef.current = nextState;
    setLiveDraftState(nextState);
  }, [toLiveComposer]);

  const toggleCall = useCallback(async () => {
    if (callStatus === "connected" || callStatus === "connecting") {
      callRef.current?.stop();
      callRef.current = null;
      setScreenOn(false);
      setMuted(false);
      return;
    }

    setCallStatus("connecting");
    setCallMessage("Подключаю голосовой канал Gemini Live…");
    setTranscript([]);
    setLiveNotes([]);
    const freshDraftState = createInitialLiveDraftState();
    liveDraftStateRef.current = freshDraftState;
    setLiveDraftState(freshDraftState);

    const draftText = mainComposerRef.current?.text ?? "";
    const [session, { GeminiLiveCall: LiveCallCtor }] = await Promise.all([
      rpc.call("createLiveSession", {
        mainThreadId: props.mainThreadId,
        projectId: props.projectId,
        mainDraftText: draftText,
      }),
      import("./src/live-call"),
    ]);

    if (!session.ok || !session.token || !session.model || !session.voiceName || !session.systemInstruction) {
      setCallStatus("error");
      setCallMessage(session.error ?? "Не удалось запустить голосовой звонок.");
      return;
    }

    const effectiveSendMode = session.defaultSendMode === "send" ? "send" : "draft";

    const controller = new LiveCallCtor({
      onStatus: (st, msg) => {
        setCallStatus(st);
        if (msg !== undefined) setCallMessage(msg);
        if (st === "idle") {
          setScreenOn(false);
          setMuted(false);
        }
      },
      onAudioLevel: (lvl) => setAudioLevel(lvl),
      onTranscript: (role, text) => {
        setTranscript((prev) => {
          const last = prev[prev.length - 1];
          if (last && last.role === role && last.text.length < 240) {
            return [...prev.slice(0, -1), { role, text: `${last.text} ${text}` }];
          }
          return [...prev, { role, text }];
        });
      },
      onDraftToMain: (prompt, _summary, _terms, noteId) => draftPromptToMain(prompt, noteId),
      onSendToMain: async (prompt, _summary, noteId) => {
        if (effectiveSendMode !== "send") {
          const res = await draftPromptToMain(prompt, noteId);
          return {
            ok: false,
            message: `${res.message} Draft-only safety mode is enabled: tell the user to click 'Отправить слева' to submit.`,
          };
        }
        return sendPromptToMain(prompt, false, noteId);
      },
      onVisualNote: (note) => setLiveNotes((prev) => [note, ...prev]),
    });

    callRef.current = controller;
    await controller.start({
      token: session.token,
      model: session.model,
      voiceName: session.voiceName,
      systemInstruction: session.systemInstruction,
      defaultSendMode: effectiveSendMode,
    });
  }, [callStatus, draftPromptToMain, props.mainThreadId, props.projectId, rpc, sendPromptToMain]);

  const toggleMute = useCallback(() => {
    const next = !muted;
    setMuted(next);
    callRef.current?.setMuted(next);
  }, [muted]);

  const toggleScreen = useCallback(async () => {
    if (!callRef.current) return;
    if (screenOn) {
      callRef.current.stopScreenShare();
      setScreenOn(false);
    } else {
      const ok = await callRef.current.startScreenShare();
      setScreenOn(ok);
    }
  }, [screenOn]);

  const isCallOpen = callStatus !== "idle";

  return (
    <div className="pe-shell">
      <SidebarHeaderBar
        icon={<ProfiEngineerIcon className="pe-topbar-icon" />}
        activeTab={activeTab}
        onSelectTab={setActiveTab}
        isCallOpen={isCallOpen}
        onToggleCall={() => void toggleCall()}
        historyOpen={historyOpen}
        onToggleHistory={() => setHistoryOpen((v) => !v)}
        historyItems={historyItems}
        hasMainThread={Boolean(props.mainThreadId)}
        activeCompanionId={companionId}
        onSelectCompanion={(id) => void handleSelectCompanion(id)}
        onArchiveCompanion={(id) => handleArchiveCompanion(id)}
        onReset={() => void handleReset()}
        settingsOpen={settingsOpen}
        onOpenSettings={() => setSettingsOpen(true)}
        locale={locale}
        currentScopeKey={scopeKey}
        currentMainThreadId={props.mainThreadId}
        tr={tr}
        modeSwitcherSlot={
          props.mainThreadId ? (
            <CopilotModeSwitcher
              scopeKey={`thread:${props.mainThreadId}`}
              mainThreadId={props.mainThreadId}
              hasCompanion={Boolean(companionId)}
            />
          ) : undefined
        }
        progressSlot={
          props.mainThreadId ? (
            <>
              <WatchMandateBar scopeKey={`thread:${props.mainThreadId}`} tr={tr} />
              <LeadProgressBar scopeKey={`thread:${props.mainThreadId}`} />
            </>
          ) : undefined
        }
      />

      {pendingLeadConflict && (
        <LeadConflictBanner
          action={pendingLeadConflict.action}
          runs={pendingLeadConflict.runs}
          busy={conflictBusy}
          onWait={() => setPendingLeadConflict(null)}
          onStopAndProceed={() => void handleStopAndProceedConflict()}
          tr={tr}
        />
      )}

      {rebindBusyToast && (
        <div className="pe-rebind-busy-toast" role="status">
          {tr("companionMovedWhileBusyToast")}
        </div>
      )}

      {continueOffer && continueOffer.companionThreadId !== companionId && (
        <ContinueProfiBanner
          offer={continueOffer}
          busy={offerBusy}
          onAccept={() => void handleAcceptContinueOffer()}
          onDismiss={() => void handleDismissContinueOffer()}
          tr={tr}
        />
      )}

      {isCallOpen && (
        <div className="pe-live-panel">
          <div className="pe-live-head">
            <div className="pe-live-status">
              <span className={`pe-live-dot ${callStatus === "error" ? "err" : ""}`} />
              <span>{callMessage || (callStatus === "connected" ? tr("liveConnected") : tr("liveConnecting"))}</span>
            </div>
            {callStatus === "connected" && (
              <div className="pe-live-controls">
                <button type="button" className="pe-icon-btn" onClick={toggleMute}>
                  {muted ? tr("liveMuted") : tr("liveMic")}
                </button>
                <button type="button" className="pe-icon-btn" onClick={() => void toggleScreen()}>
                  {screenOn ? tr("liveStopScreen") : tr("liveShareScreen")}
                </button>
              </div>
            )}
          </div>

          {callStatus === "connected" && (
            <div className="pe-level-rail">
              <div className="pe-level-fill" style={{ width: `${Math.round(audioLevel * 100)}%` }} />
            </div>
          )}

          {transcript.length > 0 && (
            <div className="pe-live-transcript">
              {transcript.map((line, i) => (
                <div key={i} className="pe-tr-line">
                  <span className="pe-tr-role">{line.role === "user" ? tr("liveYou") : tr("liveEngineer")}</span>
                  <span>{line.text}</span>
                </div>
              ))}
            </div>
          )}

          {liveNotes.length > 0 && (
            <div className="pe-live-notes">
              {liveNotes.map((n) => {
                const isActiveDraft = !n.sent && Boolean(n.prompt) && liveDraftState.activeNoteId === n.id;
                return (
                  <div key={n.id} className="pe-live-note">
                    <strong>{n.title}</strong>
                    {n.terms.length > 0 && (
                      <div className="pe-live-terms">
                        {n.terms.map((t, i) => (
                          <span key={i} className="pe-term-chip">{t}</span>
                        ))}
                      </div>
                    )}
                    {n.before && <div style={{ opacity: 0.7, textDecoration: "line-through" }}>{n.before}</div>}
                    {n.after && <div style={{ color: "#34d399" }}>{n.after}</div>}
                    {isActiveDraft && (
                      <div style={{ display: "flex", gap: "8px", marginTop: "6px" }}>
                        <button
                          type="button"
                          className="pe-link-btn"
                          disabled={sendingNoteId !== null}
                          onClick={() => void handleSendLiveNote(n)}
                        >
                          {sendingNoteId === n.id ? tr("liveSending") : tr("liveSendLeft")}
                        </button>
                        {liveDraftState.originalUserDraft !== null && (
                          <button type="button" className="pe-link-btn" onClick={undoLiveDraft}>
                            {tr("liveRestoreDraft")}
                          </button>
                        )}
                      </div>
                    )}
                    {!isActiveDraft && !n.sent && n.prompt && (
                      <div style={{ display: "flex", gap: "8px", marginTop: "6px" }}>
                        <button
                          type="button"
                          className="pe-link-btn"
                          onClick={() => void handleLoadOldNote(n)}
                        >
                          {tr("liveLoadVariant")}
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {!isCallOpen && liveDraftState.originalUserDraft !== null && (
        <div className="pe-status-row" style={{ padding: "6px 12px" }}>
          <span>{tr("liveDraftInLeft")}</span>
          <button type="button" className="pe-link-btn" onClick={undoLiveDraft}>
            {tr("liveRestoreDraft")}
          </button>
        </div>
      )}

      {startError && (
        <div className="pe-starter-error" style={{ margin: "6px 12px 0" }}>
          {startError}
        </div>
      )}

      {activeTab === "prompts" ? (
        <div className="pe-chat-body">
          <PromptsLibraryTab
            mainComposer={mainComposer}
            projectId={props.projectId}
            hasActiveCompanion={Boolean(companionId)}
            onSendToProfi={async (promptText, opts) => {
              await launchCompanionFromChip(promptText, opts);
            }}
            onError={(msg) => setStartError(msg)}
          />
        </div>
      ) : activeTab === "glossary" ? (
        <div className="pe-chat-body">
          <ProfiGlossaryTab mainComposer={mainComposer} />
        </div>
      ) : activeTab === "roles" ? (
        <div className="pe-chat-body">
          <RolesCatalogTab
            scopeKey={scopeKey}
            companionId={companionId}
            activeRoleName={activePersona?.role ?? null}
            onPickedRole={() => setActiveTab("chat")}
            onError={(msg) => setStartError(msg)}
          />
        </div>
      ) : (
        <div className="pe-chat-body">
          {companionId ? (
            <ThreadChat
              key={companionId}
              threadId={companionId}
              variant="compact"
              layout="contained"
              permissionPolicy="editable"
              className="pe-thread-chat"
            />
          ) : (
            <div className="pe-starter">
              <div className="pe-starter-hero">
                {smartAction.hasDraft ? (
                  <div className="pe-draft-spotlight">
                    <div className="pe-draft-head">
                      <span className="pe-draft-label">
                        <span className="pe-draft-dot" />
                        {tr("draftSpotlightLabel")}
                      </span>
                      <span className="pe-draft-len">
                        {tr("draftChars", { count: mainDraftText.trim().length })}
                      </span>
                    </div>
                    <div className="pe-draft-preview">«{formatDraftPreview(mainDraftText, 160)}»</div>
                    <button
                      type="button"
                      className="pe-draft-cta"
                      disabled={starting || pulling}
                      onClick={() => void handlePullLatest()}
                    >
                      {starting || pulling ? smartAction.quickBusyLabel : smartAction.starterCtaLabel}
                    </button>
                  </div>
                ) : (
                  <>
                    <div className="pe-starter-h">{tr("starterHeading")}</div>
                    <p className="pe-starter-p">{tr("starterSubtitle")}</p>
                  </>
                )}

                <div className="pe-starter-chips">
                  {!smartAction.hasDraft && props.mainThreadId && (
                    <button
                      type="button"
                      className="pe-starter-chip pe-starter-chip-primary"
                      disabled={starting || pulling}
                      onClick={() => void handlePullLatest()}
                    >
                      {starting || pulling ? smartAction.quickBusyLabel : smartAction.starterCtaLabel}
                    </button>
                  )}

                  {smartAction.hasDraft && props.mainThreadId && (
                    <button
                      type="button"
                      className="pe-starter-chip"
                      disabled={starting || pulling}
                      onClick={() =>
                        void launchCompanionFromChip(
                          locale === "en"
                            ? "Call profi_read_main_thread, read the latest messages on the left, and explain in plain words (matching the main thread's language) what the agent did and what I should reply next."
                            : "Вызови profi_read_main_thread, прочитай последние сообщения основного треда слева и объясни простыми словами, что агент сделал и что лучше ответить дальше.",
                        )
                      }
                    >
                      {tr("starterExplainLeft")}
                    </button>
                  )}

                  {!smartAction.hasDraft && props.mainThreadId && (
                    <button
                      type="button"
                      className="pe-starter-chip"
                      disabled={starting || pulling}
                      onClick={() =>
                        void launchCompanionFromChip(
                          locale === "en"
                            ? "Call profi_read_main_thread, read the latest reply on the left, and help me draft my next reply with 3–4 exact craft terms and a ready-to-send prompt card."
                            : "Вызови profi_read_main_thread, прочитай последний ответ слева и помоги сформулировать следующий ответ с нужными профессиональными терминами (3–4 термина + готовый промпт карточкой).",
                        )
                      }
                    >
                      {tr("starterPickTerms")}
                    </button>
                  )}

                  {!smartAction.hasDraft && !props.mainThreadId && (
                    <>
                      <button
                        type="button"
                        className="pe-starter-chip pe-starter-chip-primary"
                        disabled={starting || pulling}
                        onClick={() => void launchCompanionFromChip(smartAction.prompt)}
                      >
                        {smartAction.starterCtaLabel}
                      </button>
                      <button
                        type="button"
                        className="pe-starter-chip"
                        disabled={starting || pulling}
                        onClick={() =>
                          void launchCompanionFromChip(
                            locale === "en"
                              ? "Help me pick a visual style for my goal: clarify the topic and propose 3–4 visual style options in a card."
                              : "Помоги выбрать визуальный стиль для моей задачи: уточни тему и предложи 3–4 наглядных варианта карточкой.",
                          )
                        }
                      >
                        {tr("starterVisualStyle")}
                      </button>
                    </>
                  )}

                  <button
                    type="button"
                    className="pe-starter-chip"
                    disabled={starting || pulling}
                    onClick={() =>
                      void launchCompanionFromChip(
                        buildDraftCritiquePrompt({
                          mainThreadId: props.mainThreadId,
                          mainDraftText: mainComposerRef.current?.text ?? "",
                          locale,
                        }),
                      )
                    }
                  >
                    {smartAction.hasDraft ? tr("starterCritiqueDraft") : tr("starterCritiqueTask")}
                  </button>
                </div>
              </div>

              <div className="pe-starter-native-wrap">
                <NewThreadComposer
                  key={`${scopeKey}:${props.projectId ?? ""}:${props.environmentId ?? ""}`}
                  defaultProjectId={props.projectId ?? undefined}
                  defaultEnvironment={
                    props.environmentId
                      ? { type: "reuse", environmentId: props.environmentId }
                      : undefined
                  }
                  defaultProviderId={prefs?.providerId || undefined}
                  defaultModel={prefs?.model || undefined}
                  defaultReasoningLevel={(prefs?.reasoningLevel || undefined) as never}
                  draftKey={`${PROFI_DRAFT_KEY_PREFIX}${scopeKey}`}
                  placeholder={tr("starterComposerPlaceholder")}
                  layout="contained"
                  className="pe-native-composer"
                  onSubmit={handleNativeComposerSubmit}
                />
              </div>
            </div>
          )}

          {/* Quick action bar right at the bottom of the chat (near user's eyes & composer) */}
          <div className="pe-quick-bar">
            {(props.mainThreadId || smartAction.hasDraft) && (
              <button
                type="button"
                className={`pe-q-btn ${smartAction.hasDraft ? "pe-q-draft" : "pe-q-primary"}`}
                disabled={pulling || starting}
                title={smartAction.quickTooltip}
                onClick={() => void handlePullLatest()}
              >
                {pulling || starting ? smartAction.quickBusyLabel : smartAction.quickLabel}
              </button>
            )}
            <div className="pe-persona-anchor">
              <button
                type="button"
                className={`pe-q-btn ${activePersona?.mode === "manual" ? "pe-q-pinned" : ""}`}
                title={tr("personaBtnTitle")}
                onClick={() => setPersonaOpen((v) => !v)}
              >
                🎭{" "}
                {activePersona
                  ? `${activePersona.mode === "manual" ? tr("personaPinnedPrefix") : tr("personaAutoPrefix")}${activePersona.role}`
                  : tr("personaAutoLabel")}
                {activePersona?.status === "loading" ? " ✨" : ""} ▾
              </button>
              {personaOpen && (
                <PersonaPassportPopover
                  scopeKey={scopeKey}
                  mainThreadId={props.mainThreadId}
                  projectId={props.projectId}
                  companionId={companionId}
                  activePersona={activePersona}
                  userProfile={prefs?.userProfile ?? ""}
                  mainDraftText={mainDraftText}
                  fastModelLabel={
                    prefs?.glossaryProviderId && prefs?.glossaryModel ? prefs.glossaryModel : null
                  }
                  onClose={() => setPersonaOpen(false)}
                  onOpenSettings={() => setSettingsOpen(true)}
                  onOpenRolesCatalog={() => setActiveTab("roles")}
                  onError={(msg) => setStartError(msg)}
                />
              )}
            </div>
          </div>
        </div>
      )}

      {settingsOpen &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            className="pe-modal-backdrop"
            role="dialog"
            aria-modal="true"
            aria-label={tr("settingsAria")}
            onClick={() => setSettingsOpen(false)}
          >
            <div className="pe-modal-card" onClick={(e) => e.stopPropagation()}>
              <div className="pe-modal-head">
                <div className="pe-topbar-left">
                  <ProfiEngineerIcon className="pe-topbar-icon" />
                  <span className="pe-modal-title">{tr("settingsTitle")}</span>
                </div>
                <button
                  type="button"
                  className="pe-icon-btn"
                  aria-label={tr("settingsCloseAria")}
                  onClick={() => setSettingsOpen(false)}
                >
                  ✕
                </button>
              </div>
              <div className="pe-modal-body">
                <Suspense fallback={<div className="pe-settings-loading">{tr("settingsLoading")}</div>}>
                  <LazyModalSettings />
                </Suspense>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}

function ThreadProfiPanel(props: ExperimentalThreadTabProps) {
  const page = useBbContext();
  const threadState = experimental_useThread(props.threadId);
  const t = threadState.status === "ready" ? threadState.thread : null;
  const projectId = t?.projectId ?? page.projectId ?? null;
  const sectionId = t?.sectionId ?? null;
  const environmentId = t?.environmentId ?? null;
  return (
    <ProfiEngineerSidebar
      mainThreadId={props.threadId}
      projectId={projectId}
      sectionId={sectionId}
      environmentId={environmentId}
    />
  );
}

function NewThreadProfiPanel(props: PluginNewThreadPanelProps) {
  const page = useBbContext();
  const composers = useComposers();
  const newComp = composers.find(
    (c) => c.scope.kind === "new-thread" && !c.key.includes(PROFI_DRAFT_KEY_PREFIX),
  );
  const projectId =
    newComp?.selection?.projectId ??
    (newComp?.scope.kind === "new-thread" ? newComp.scope.projectId : null) ??
    props.projectId ??
    page.projectId ??
    null;
  return (
    <ProfiEngineerSidebar
      mainThreadId={null}
      projectId={projectId}
      sectionId={null}
      environmentId={null}
    />
  );
}

/** Silent watcher that opens Profi Engineer in BB's native right sidebar on New Thread (via preference or Send→"Инженеру" redirect). */
function ProfiAutoOpenWatcher() {
  const panel = experimental_useAppPanel();
  const composer = useComposer();
  const autoOpenedRef = useRef(false);
  const isOwnProfiComposer = composer.key.includes(PROFI_DRAFT_KEY_PREFIX);
  const shouldCheck = !isOwnProfiComposer && composer.scope.kind === "new-thread";

  const prefsQuery = experimental_useRpcQuery({
    contract: clientReadContract,
    method: "getPrefs",
    input: {},
    enabled: shouldCheck,
  });

  useEffect(() => {
    if (!shouldCheck) return;
    let timer: number | null = null;
    const attemptOpen = (): boolean => {
      if (!composerBridge.hasPendingNativeComposeOpen()) return true;
      const opened = panel.openTab({
        tab: { id: TAB_ID, context: { kind: "thread" }, availability: "action" },
      });
      if (opened) {
        composerBridge.clearNativeComposeOpen();
        return true;
      }
      return false;
    };
    const schedule = () => {
      if (attemptOpen()) return;
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        attemptOpen();
      }, 160);
    };
    schedule();
    const unsub = composerBridge.subscribeNativeOpen(schedule);
    return () => {
      unsub();
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [panel, shouldCheck]);

  useEffect(() => {
    if (!shouldCheck || autoOpenedRef.current || !prefsQuery.data?.autoOpenOnNewThread) {
      return;
    }
    autoOpenedRef.current = true;
    panel.openTab({
      tab: { id: TAB_ID, context: { kind: "thread" }, availability: "action" },
    });
  }, [panel, prefsQuery.data?.autoOpenOnNewThread, shouldCheck]);

  return null;
}

export default definePluginApp((app) => {
  const bootLocale = resolveLocale(readCachedLocalePref() ?? "auto");

  app.experimental_icons.register({
    name: ICON_NAME,
    component: ProfiEngineerIcon,
  });

  app.slots.experimental_tab({
    id: TAB_ID,
    context: { kind: "thread" },
    availability: "fixed",
    title: "Профи Инженер",
    icon: ICON_NAME,
    layout: "flush",
    component: ThreadProfiPanel,
  });

  app.slots.experimental_newThreadPanelAction({
    id: TAB_ID,
    title: "Профи Инженер",
    icon: ICON_NAME,
    layout: "flush",
    component: NewThreadProfiPanel,
  });

  app.slots.experimental_threadAction({
    id: "open-profi-engineer",
    title: "Профи Инженер",
    icon: ICON_NAME,
    group: "0_profi",
    placement: "header",
    item: ({ panel }) => ({
      label: "Профи Инженер",
      icon: ICON_NAME,
      detail: "Личный инженер-переводчик и голосовой звонок",
      run: () => {
        panel.toggleTab({ tab: { id: TAB_ID, context: { kind: "thread" }, availability: "fixed" } });
      },
    }),
  });

  app.composer.customize({
    id: "profi-engineer-auto-open",
    scopes: ["new-thread", "thread"],
    banners: [{ id: "auto-open-new-thread", chrome: "bare", component: ProfiAutoOpenWatcher }],
    plusMenu: [
      {
        id: "open-profi-engineer",
        label: t("plusMenuOpenEngineerLabel", {}, bootLocale),
        icon: ICON_NAME,
        description: t("plusMenuOpenEngineerDesc", {}, bootLocale),
        disabled: (composer) => composer.key.includes(PROFI_DRAFT_KEY_PREFIX),
        run: ({ composer, panel, navigate }) => {
          if (composer.key.includes(PROFI_DRAFT_KEY_PREFIX)) return;
          const target = resolveComposerTarget(composer, PROFI_DRAFT_KEY_PREFIX);
          openNativeProfiSidebar(panel, navigate, target, composerBridge);
        },
      },
    ],
    sendMenu: [
      {
        id: "send-to-profi-engineer",
        label: t("sendMenuToEngineerLabel", {}, bootLocale),
        icon: ICON_NAME,
        description: t("sendMenuToEngineerDesc", {}, bootLocale),
        disabled: (composer) =>
          composer.isEmpty || composer.key.includes(PROFI_DRAFT_KEY_PREFIX),
        run: ({ composer, panel, navigate }) => {
          const text = composer.text.trim();
          if (!text || composer.key.includes(PROFI_DRAFT_KEY_PREFIX)) return;
          const target = resolveComposerTarget(composer, PROFI_DRAFT_KEY_PREFIX);
          const clearDraft = () => {
            try {
              if (composer.text.trim() === text) {
                composer.replace({ text: "", mentions: [] });
              }
            } catch {
              // composer unmounted or unavailable
            }
          };
          composerBridge.queuePromptHandoff({
            scopeKey: target.scopeKey,
            text,
            clearSource: clearDraft,
          });
          const outcome = openNativeProfiSidebar(panel, navigate, target, composerBridge);
          if (outcome === "navigated-to-compose") {
            clearDraft();
          }
        },
      },
    ],
  });

  app.slots.messageDirective({
    id: "profi-card",
    component: ProfiCardDirective,
  });

  app.slots.settingsSection({
    id: "profi-engineer-settings",
    title: "Профи Инженер",
    description: "Модель старта правого помощника, живой голосовой звонок Gemini Live и контекст треда.",
    component: LazySlotSettings,
  });
});
