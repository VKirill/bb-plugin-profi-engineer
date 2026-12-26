import { useCallback, useEffect, useState } from "react";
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
import { appendSuggestionToComposer } from "../models/mode-state";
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
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    setStatusMsg(null);
    setErrorMsg(null);
  }, [scopeKey]);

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
  const activeHint = state?.activeHint ?? null;
  const isChecking = checkingLocal || Boolean(state?.checking);

  const handleInsert = useCallback(() => {
    const suggested = activeHint?.suggestedPrompt;
    if (!suggested?.trim()) return;
    appendSuggestionToComposer(composer, suggested);
  }, [activeHint, composer]);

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
    setDismissing(true);
    setErrorMsg(null);
    try {
      await rpc.call("dismissCopilotHint", { scopeKey, hintId: activeHint.id });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setDismissing(false);
    }
  }, [activeHint, dismissing, rpc, scopeKey]);

  // CRITICAL: composer.text is read STRICTLY inside this click handler (no keystroke watchers).
  const handleCheckDraft = useCallback(async () => {
    if (!threadId || !scopeKey || checkingLocal) return;
    setStatusMsg(null);
    setErrorMsg(null);

    const draftText = composer.text.trim();
    if (!draftText) {
      setErrorMsg(tr("copilot.watch.emptyDraft"));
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
      if (!res.ok) {
        if (res.error === "no-fast-model") {
          setErrorMsg(tr("copilot.watch.noFastModel"));
        } else {
          setErrorMsg(tr("copilot.watch.error", { error: res.error ?? "unknown" }));
        }
        return;
      }
      if (!res.state.activeHint) {
        setStatusMsg(tr("copilot.watch.noIssues"));
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setErrorMsg(tr("copilot.watch.error", { error: msg }));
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
        {errorMsg && (
          <div className="pe-watch-error" role="alert">
            {errorMsg}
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
