import { useCallback, useEffect, useRef, useState } from "react";
import {
  experimental_useAppPanel,
  experimental_useRpcQuery,
  useBbNavigate,
  useComposer,
  useRealtime,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import { PROFI_DRAFT_KEY_PREFIX } from "../../../cards";
import { clientReadContract } from "../../../client-contract";
import type { rpcContract } from "../../../contract";
import { COPILOT_CHANGED_EVENT } from "../../../events";
import {
  composerBridge,
  openNativeProfiSidebar,
  resolveComposerTarget,
} from "../../composer-bridge/index";
import type { I18nKey, Locale } from "../../i18n/index";
import { useProfiLocale } from "../../i18n/ui/use-locale";
import {
  appendSuggestionToComposer,
  matchesCheckedDraft,
  resolveDraftBoundValue,
  runOptimisticDismiss,
  visibleWatchHint,
  type DraftBoundValue,
} from "../models/mode-state";
import type { CopilotHint, CopilotHintKind } from "../models/types";

const HINT_KIND_KEY: Record<CopilotHintKind, I18nKey> = {
  risk: "copilot.hint.kind.risk",
  correction: "copilot.hint.kind.correction",
  tip: "copilot.hint.kind.tip",
};

function buildDiscussHintPrompt(
  hint: CopilotHint,
  kindLabel: string,
  locale: Locale,
): string {
  const suggestion = hint.suggestedPrompt?.trim();
  if (locale === "ru") {
    return [
      `Обсудим подсказку режима «Слежу» (${kindLabel}):`,
      `«${hint.message}»`,
      suggestion ? `\nПредложенная вставка:\n${suggestion}` : "",
      "\nПомоги оценить, насколько это важно, и сформулировать следующий шаг для основного чата слева.",
    ]
      .filter(Boolean)
      .join("\n");
  }
  return [
    `Let's discuss this Watch-mode hint (${kindLabel}):`,
    `"${hint.message}"`,
    suggestion ? `\nSuggested insert:\n${suggestion}` : "",
    "\nHelp me assess how important this is and phrase the next step for the main chat on the left.",
  ]
    .filter(Boolean)
    .join("\n");
}

export function WatchComposerBanner() {
  const composer = useComposer();
  const panel = experimental_useAppPanel();
  const navigate = useBbNavigate();
  const rpc = useRpc<typeof rpcContract>();
  const { locale, tr } = useProfiLocale();

  const isOwnProfiComposer =
    composer.key.startsWith(PROFI_DRAFT_KEY_PREFIX) ||
    composer.key.includes(PROFI_DRAFT_KEY_PREFIX);
  const threadId =
    !isOwnProfiComposer && composer.scope.kind === "thread"
      ? (composer.scope.threadId ?? null)
      : null;
  const scopeKey = threadId ? `thread:${threadId}` : "";

  const stateQuery = experimental_useRpcQuery({
    contract: clientReadContract,
    method: "getCopilotState",
    input: { scopeKey },
    enabled: Boolean(scopeKey),
  });

  const [checkingLocal, setCheckingLocal] = useState(false);
  const [dismissing, setDismissing] = useState(false);
  const [optimisticDismissedId, setOptimisticDismissedId] = useState<string | null>(null);
  const [statusResult, setStatusResult] = useState<DraftBoundValue<string> | null>(null);
  const [draftErrorResult, setDraftErrorResult] = useState<DraftBoundValue<string> | null>(null);
  const [dismissErrorMsg, setDismissErrorMsg] = useState<string | null>(null);
  const [checkedHintBinding, setCheckedHintBinding] = useState<DraftBoundValue<string> | null>(
    null,
  );

  const scopeKeyRef = useRef(scopeKey);
  scopeKeyRef.current = scopeKey;
  const checkSeqRef = useRef(0);

  // Pure local read used only to hide stale draft-check feedback when the draft changes (zero model calls).
  const currentDraftText = composer.text.trim();

  useEffect(() => {
    checkSeqRef.current += 1;
    setOptimisticDismissedId(null);
    setStatusResult(null);
    setDraftErrorResult(null);
    setDismissErrorMsg(null);
    setCheckedHintBinding(null);
  }, [scopeKey]);

  useEffect(() => {
    if (statusResult && !matchesCheckedDraft(statusResult.draftText, currentDraftText)) {
      setStatusResult(null);
    }
    if (draftErrorResult && !matchesCheckedDraft(draftErrorResult.draftText, currentDraftText)) {
      setDraftErrorResult(null);
    }
  }, [currentDraftText, draftErrorResult, statusResult]);

  useRealtime(COPILOT_CHANGED_EVENT, (payload) => {
    const rec =
      payload && typeof payload === "object"
        ? (payload as { scopeKey?: unknown })
        : null;
    if (scopeKey && rec?.scopeKey === scopeKey) {
      void stateQuery.refetch();
    }
  });

  const state = stateQuery.data;
  const rawActiveHint = state?.activeHint ?? null;
  useEffect(() => {
    if (optimisticDismissedId && rawActiveHint?.id !== optimisticDismissedId) {
      setOptimisticDismissedId(null);
    }
  }, [optimisticDismissedId, rawActiveHint?.id]);
  const activeHint = visibleWatchHint(
    rawActiveHint,
    checkedHintBinding,
    currentDraftText,
    optimisticDismissedId,
  );
  const statusMsg = resolveDraftBoundValue(statusResult, currentDraftText);
  const errorMsg = resolveDraftBoundValue(draftErrorResult, currentDraftText);
  const isChecking = checkingLocal || Boolean(state?.checking);

  const handleInsert = useCallback(() => {
    const suggested = visibleWatchHint(
      activeHint,
      checkedHintBinding,
      composer.text,
      optimisticDismissedId,
    )?.suggestedPrompt;
    if (!suggested?.trim()) return;
    appendSuggestionToComposer(composer, suggested);
  }, [activeHint, checkedHintBinding, composer, optimisticDismissedId]);

  const handleDiscuss = useCallback(() => {
    if (!activeHint || !scopeKey) return;
    const kindLabel = tr(HINT_KIND_KEY[activeHint.kind]);
    const target = resolveComposerTarget(composer, PROFI_DRAFT_KEY_PREFIX);
    composerBridge.queuePromptHandoff({
      scopeKey,
      text: buildDiscussHintPrompt(activeHint, kindLabel, locale),
    });
    openNativeProfiSidebar(panel, navigate, target, composerBridge);
  }, [activeHint, composer, locale, navigate, panel, scopeKey, tr]);

  const handleDismiss = useCallback(async () => {
    if (!activeHint || !scopeKey || dismissing) return;
    const hintId = activeHint.id;
    setDismissing(true);
    setDismissErrorMsg(null);
    try {
      await runOptimisticDismiss({
        hintId,
        onOptimisticHide: (id) => setOptimisticDismissedId(id),
        onRestore: (id) => setOptimisticDismissedId((prev) => (prev === id ? null : prev)),
        callDismiss: () => rpc.call("dismissCopilotHint", { scopeKey, hintId }),
        onRefetch: () => {
          void stateQuery.refetch().catch(() => undefined);
        },
        onError: (msg) => setDismissErrorMsg(msg),
      });
    } finally {
      setDismissing(false);
    }
  }, [activeHint, dismissing, rpc, scopeKey, stateQuery]);

  // Model check is triggered STRICTLY inside this click handler (never on keystrokes).
  const handleCheckDraft = useCallback(async () => {
    if (!threadId || !scopeKey || checkingLocal) return;
    const seq = ++checkSeqRef.current;
    setCheckedHintBinding(null);
    setStatusResult(null);
    setDraftErrorResult(null);
    setDismissErrorMsg(null);

    const draftText = composer.text.trim();
    if (!draftText) {
      setDraftErrorResult({ draftText: "", value: tr("copilot.watch.emptyDraft") });
      return;
    }

    setCheckingLocal(true);
    try {
      const res = await rpc.call("checkCopilotDraft", {
        scopeKey,
        mainThreadId: threadId,
        draftText,
        locale,
      });
      // Discard stale check results if the user switched threads or edited the draft in-flight.
      if (
        seq !== checkSeqRef.current ||
        scopeKeyRef.current !== scopeKey ||
        !matchesCheckedDraft(draftText, composer.text)
      ) {
        return;
      }
      if (
        res.ok &&
        res.outcome === "hint" &&
        res.state.activeHint?.source === "draft-check"
      ) {
        setCheckedHintBinding({ draftText, value: res.state.activeHint.id });
      }
      if (!res.ok || res.outcome === "error") {
        if (res.error === "no-fast-model") {
          setDraftErrorResult({ draftText, value: tr("copilot.watch.noFastModel") });
        } else if (
          res.error === "empty_output" ||
          res.error === "malformed_json" ||
          res.error === "invalid_payload" ||
          res.error === "unknown_action" ||
          res.error === "invalid_kind" ||
          res.error === "empty_message"
        ) {
          setDraftErrorResult({ draftText, value: tr("copilot.watch.invalidOutput") });
        } else {
          setDraftErrorResult({
            draftText,
            value: tr("copilot.watch.error", { error: res.error ?? "unknown" }),
          });
        }
        return;
      }
      if (res.outcome === "duplicate") {
        setStatusResult({ draftText, value: tr("copilot.watch.duplicateWarning") });
        return;
      }
      if (res.outcome === "clean") {
        setStatusResult({ draftText, value: tr("copilot.watch.noIssues") });
      }
    } catch (err) {
      if (
        seq !== checkSeqRef.current ||
        scopeKeyRef.current !== scopeKey ||
        !matchesCheckedDraft(draftText, composer.text)
      ) {
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      setDraftErrorResult({
        draftText,
        value: tr("copilot.watch.error", { error: msg }),
      });
    } finally {
      setCheckingLocal(false);
    }
  }, [checkingLocal, composer, locale, rpc, scopeKey, threadId, tr]);

  if (!threadId || !state || state.mode !== "watch") {
    return null;
  }

  if (activeHint) {
    const kindLabel = tr(HINT_KIND_KEY[activeHint.kind]);
    const hasSuggestedPrompt = Boolean(activeHint.suggestedPrompt?.trim());
    return (
      <div
        className={`pe-watch-banner pe-watch-banner-hint kind-${activeHint.kind}`}
        role="status"
      >
        <div className="pe-watch-hint-body">
          <span className={`pe-watch-kind-pill kind-${activeHint.kind}`}>{kindLabel}</span>
          <span className="pe-watch-msg">{activeHint.message}</span>
        </div>
        <div className="pe-watch-actions">
          {hasSuggestedPrompt && (
            <button
              type="button"
              className="pe-watch-btn pe-watch-btn-primary"
              onClick={handleInsert}
            >
              {tr("copilot.watch.insert")}
            </button>
          )}
          <button
            type="button"
            className="pe-watch-btn"
            onClick={handleDiscuss}
          >
            {tr("copilot.watch.discuss")}
          </button>
          <button
            type="button"
            className="pe-watch-btn pe-watch-btn-ghost"
            disabled={dismissing}
            onClick={() => void handleDismiss()}
          >
            {tr("copilot.watch.dismiss")}
          </button>
        </div>
        {dismissErrorMsg && (
          <div className="pe-watch-error" role="alert">
            {dismissErrorMsg}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="pe-watch-banner pe-watch-banner-idle">
      <button
        type="button"
        className="pe-watch-btn pe-watch-check-btn"
        disabled={isChecking}
        onClick={() => void handleCheckDraft()}
      >
        {isChecking ? tr("copilot.watch.checking") : tr("copilot.watch.checkBeforeSend")}
      </button>
      {errorMsg ? (
        <span className="pe-watch-error" role="alert">
          {errorMsg}
        </span>
      ) : statusMsg ? (
        <span className="pe-watch-status" role="status">
          {statusMsg}
        </span>
      ) : null}
    </div>
  );
}
